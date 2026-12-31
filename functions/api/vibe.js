import { TRAIT_NAMES } from '../_shared/vibe-traits.js';
import { EXCLUDED_FROM_TASTE } from '../_shared/excluded-members.js';
import { getSession } from '../_shared/auth.js';
import {
  LIST_WEIGHT, assignDistinct, centerFp, clubBaseline, computeFingerprint, cosineSim, pickCluster,
} from '../_shared/vibe-match.js';
import { showKeySql, keyWhere } from '../_shared/same-show.js';
import { linkForOthers, sharedLinkFrom } from '../_shared/watch-links.js';

// A fingerprint belongs to a show — a TMDB entry, or a title TMDB never
// matched — not to a title: three 2026 films are called "The Odyssey"
// (migration 081, title_traits). KEY is that show's key on a shows_v row.
const KEY = showKeySql('s');
const PLACEHOLDER_URL = /search|\/s\?/;


function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://showpicker.club', 'Content-Type': 'application/json' };
}

function disambiguatedNames(rows) {
  const counts = {};
  for (const m of rows) {
    const fn = m.first_name || (m.name ? m.name.split(' ')[0] : m.slug);
    counts[fn] = (counts[fn] || 0) + 1;
  }
  return rows.map(m => {
    const fn = m.first_name || (m.name ? m.name.split(' ')[0] : m.slug);
    const display = counts[fn] > 1 && m.last_initial ? `${fn} ${m.last_initial}` : fn;
    return { ...m, display };
  });
}

// Whose vibe you can look at: yourself, plus anyone you share a group with.
// The club roster used to be the answer, which meant the picker listed people
// a member had no relationship with — the same reason the roster came off the
// home screens. Group membership is the relationship the member actually
// chose, so it's the boundary here too.
//
// The taste exclusion (_shared/excluded-members.js) is NOT a visibility rule
// and does not appear in this query. It bounds what the club *computes* from a
// sprawling library — Trending, neighbour pools, the aligned-picks pool below.
// Applying it here made one member invisible in her own picker and unreadable
// to the group-mates she'd chosen, which is a one-way mirror nobody asked for:
// everyone in a group can already open everyone else's library. Group
// membership decides who reads a vibe. Nothing else does.
async function listEligibleMembers(env, viewerSlug) {
  const { results } = await env.DB.prepare(
    `SELECT m.slug, m.name, m.first_name, m.last_initial,
       (SELECT COUNT(*) FROM shows_v s WHERE s.member_slug = m.slug AND s.archived = 0) AS active_count
     FROM members m
     WHERE (m.slug = ?1 OR m.slug IN (
             SELECT gm.member_slug FROM group_members gm
              WHERE gm.group_id IN (SELECT group_id FROM group_members WHERE member_slug = ?1)
           ))
       AND EXISTS (
         SELECT 1 FROM shows_v s
         WHERE s.member_slug = m.slug
           AND (COALESCE(s.added_by, '') != 'seed' OR s.archived = 1 OR s.updated_at IS NOT NULL)
       )
     ORDER BY m.first_name COLLATE NOCASE`
  ).bind(viewerSlug).all();
  const named = disambiguatedNames(results);
  return named.map(m => ({ slug: m.slug, name: m.display, active_count: m.active_count }));
}

// One tally per member per UTC day (migration 092), so the reporting page can
// say whether anyone opens Vibe at all. Counts a profile read — the picker
// call with no `member` isn't one. Never allowed to break the read: a
// pre-migration database or a D1 hiccup just loses the tick.
async function recordVibeView(env, viewerSlug, viewedSlug) {
  try {
    await env.DB.prepare(
      `INSERT INTO vibe_views (member_slug, day, views, others)
       VALUES (?1, date('now'), 1, ?2)
       ON CONFLICT(member_slug, day) DO UPDATE SET views = views + 1, others = others + ?2`
    ).bind(viewerSlug, viewedSlug === viewerSlug ? 0 : 1).run();
  } catch (_) { /* usage tracking only */ }
}

function avg(...xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }

function displayTraits(fp) {
  return {
    Warmth: Math.round(avg(fp.warmth, fp.comfort_coziness, fp.emotional_repair) * 100),
    Empathy: Math.round(fp.empathy * 100),
    Complexity: Math.round(avg(fp.moral_ambiguity, fp.emotional_volatility, fp.prestige_energy) * 100),
    'Cynicism risk': Math.round(avg(fp.cynicism, fp.nihilism, fp.cruel_humor) * 100),
    'Power orientation': Math.round(avg(fp.power_orientation, fp.status_obsession, fp.manipulation) * 100),
    Curiosity: Math.round(fp.intellectual_curiosity * 100),
    'Healing & growth': Math.round(avg(fp.healing_redemption, fp.growth_orientation) * 100),
    'Chaos tolerance': Math.round(fp.chaos_intensity * 100),
    'Humor (warm vs cruel)': Math.round((fp.humor_warmth - fp.cruel_humor + 1) / 2 * 100),
    Optimism: Math.round(fp.optimism * 100),
  };
}

function balanceMetrics(fp) {
  const values = TRAIT_NAMES.map(t => fp[t]);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  const stddev = Math.sqrt(variance);
  // Empirically the trait stddev for engaged members lands around 0.15–0.25.
  // Scaling by 400 maps that to a 60–100 range, capped.
  const range = Math.min(100, Math.round(stddev * 400));

  const warmthAvg = avg(fp.warmth, fp.comfort_coziness, fp.community_belonging, fp.emotional_repair);
  const darkAvg = avg(fp.darkness, fp.cynicism, fp.nihilism, fp.cruel_humor);
  const max = Math.max(warmthAvg, darkAvg, 0.01);
  const balance_score = Math.round((1 - Math.abs(warmthAvg - darkAvg) / max) * 100);
  let label;
  if (warmthAvg > darkAvg + 0.15) label = 'Warmth-leaning';
  else if (darkAvg > warmthAvg + 0.15) label = 'Tilted dark';
  else label = 'Balanced';

  return { range, warmth_darkness_balance: balance_score, warmth_darkness_label: label };
}

function alignedPicks(memberFp, candidatesScored, memberKeys) {
  const ranked = [];
  for (const c of candidatesScored) {
    if (memberKeys.has(c.show_key)) continue;
    const fpC = {};
    for (const t of TRAIT_NAMES) fpC[t] = c[t];
    ranked.push({ row: c, sim: cosineSim(memberFp, fpC) });
  }
  ranked.sort((a, b) => b.sim - a.sim);
  return ranked.slice(0, 3).map(({ row }) => ({
    ...pickIdentity(row),
    network: row.network,
    network_url: row.network_url,
    rating: row.rating,
  }));
}

// Which show a pick is: the key the server looks it up by, and the TMDB entry
// a client adds it as, so adding a pick adds that show rather than whichever
// one a title search guesses. title_lower stays for older clients.
function pickIdentity(row) {
  const m = /^(tv|movie):(\d+)$/.exec(row.show_key || '');
  return {
    title: row.title,
    title_lower: (row.title || '').toLowerCase(),
    show_key: row.show_key,
    tmdb_id: m ? Number(m[2]) : null,
    tmdb_type: m ? m[1] : null,
  };
}

function outlierPicks(memberFp, scoredRows) {
  // Shows the member has whose trait vector points opposite to their fingerprint.
  // We use centered cosine sim so it reflects deviation from their average.
  const memberCentered = centerFp(memberFp);
  const ranked = [];
  for (const r of scoredRows) {
    if (!r.show_key) continue;
    const fpR = {};
    for (const t of TRAIT_NAMES) fpR[t] = r[t];
    const sim = cosineSim(memberCentered, centerFp(fpR));
    ranked.push({ row: r, sim });
  }
  ranked.sort((a, b) => a.sim - b.sim);
  return ranked.slice(0, 3).map(({ row }) => ({
    ...pickIdentity(row),
    list: row.list,
    network: row.network,
    network_url: row.network_url,
    rating: row.rating,
  }));
}

async function enrichPick(env, p) {
  // A representative live copy of this show. The web page renders picks with
  // the shared show card (public/show-renderer.js), which needs the artwork
  // and season data — and an id, so tapping a pick can open the same show
  // detail screen as everywhere else. Prefer a copy that actually has a
  // poster so the card isn't stuck on the placeholder.
  const which = keyWhere('s', p.show_key);
  const showRow = await env.DB.prepare(
    `SELECT id, poster_url, movie, seasons_released, full_series, next_season_date
     FROM shows_v s
     WHERE ${which.sql} AND archived = 0
     ORDER BY (poster_url IS NULL OR poster_url = ''), id
     LIMIT 1`
  ).bind(...which.binds).first();
  if (showRow) {
    p.id = showRow.id;
    p.poster_url = showRow.poster_url;
    p.movie = showRow.movie;
    p.seasons_released = showRow.seasons_released;
    p.full_series = showRow.full_series;
    p.next_season_date = showRow.next_season_date;
  }

  const genreRow = await env.DB.prepare(
    `SELECT genres FROM shows_v s
     WHERE ${which.sql} AND archived = 0 AND genres IS NOT NULL AND genres != ''
     ORDER BY id LIMIT 1`
  ).bind(...which.binds).first();
  p.genres = genreRow ? genreRow.genres : null;

  const { results: actors } = await env.DB.prepare(
    `SELECT a.name FROM actors_v a
     JOIN shows_v s ON s.id = a.show_id
     WHERE ${which.sql} AND s.archived = 0
     GROUP BY a.name
     ORDER BY MIN(a.id)
     LIMIT 5`
  ).bind(...which.binds).all();
  p.actors = actors.map(a => a.name);
}

// The aligned-picks pool: every scored show some unexcluded member holds,
// with a working watch link and a rating from any live copy. One pass over
// the live library, joined in memory — a subquery per fingerprint scanned
// the library once for each of several hundred shows.
async function candidatePool(env, traitCols) {
  const [{ results: traits }, { results: copies }] = await Promise.all([
    env.DB.prepare(
      `SELECT t.show_key, t.title, ${traitCols} FROM title_traits t
        WHERE (t.unknown_show = 0 OR t.unknown_show IS NULL)`
    ).all(),
    env.DB.prepare(
      `SELECT ${KEY} AS show_key, s.member_slug, s.network, s.network_url, s.rating
         FROM shows_v s WHERE s.archived = 0 ORDER BY s.id`
    ).all(),
  ]);
  const byKey = new Map();
  for (const c of copies) {
    let k = byKey.get(c.show_key);
    if (!k) byKey.set(c.show_key, k = { held: false, links: [], rating: null });
    // The one place the taste exclusion belongs in this file: a
    // recommendation is a club-level claim ("someone here rates this"), so a
    // show no unexcluded member holds isn't offered to anyone.
    if (!EXCLUDED_FROM_TASTE.includes(c.member_slug)) k.held = true;
    if (c.network && c.network_url && !PLACEHOLDER_URL.test(c.network_url)) k.links.push(c);
    if (k.rating == null && c.rating != null) k.rating = c.rating;
  }
  const pool = [];
  for (const t of traits) {
    const k = byKey.get(t.show_key);
    if (k && k.held) pool.push({ ...t, ...sharedLinkFrom(k.links), rating: k.rating });
  }
  return pool;
}

// Everyone's fingerprint and the club baseline, recomputed at most weekly.
// Reading them meant joining every member's library to title_traits on every
// vibe view, for numbers that barely move in a week (Patrick's call,
// 2026-10-04). A missing, stale or unreadable cache recomputes, and a cache
// that can't be written still answers, as with trending_cache.
const VIBE_CACHE_DAYS = 7;

async function clubVibe(env, traitCols) {
  const cached = await env.DB.prepare(
    `SELECT payload FROM vibe_cache WHERE key = 'club' AND computed_at >= datetime('now', ?)`
  ).bind(`-${VIBE_CACHE_DAYS} days`).first().catch(() => null);
  if (cached) {
    try {
      const c = JSON.parse(cached.payload);
      if (Array.isArray(c.fingerprints) && Array.isArray(c.scored)) return c;
    } catch { /* recompute below */ }
  }

  const { results: clubRows } = await env.DB.prepare(
    `SELECT s.member_slug, s.list, ${traitCols}
     FROM shows_v s
     JOIN title_traits t ON t.show_key = ${KEY} AND (t.unknown_show = 0 OR t.unknown_show IS NULL)
     WHERE s.archived = 0`
  ).all();
  const byMember = new Map();
  for (const r of clubRows) {
    if (!byMember.has(r.member_slug)) byMember.set(r.member_slug, []);
    byMember.get(r.member_slug).push(r);
  }
  const fingerprints = [];
  const scored = [];
  for (const [slug, rows] of byMember) {
    scored.push([slug, rows.length]);
    const f = computeFingerprint(rows);
    if (f) fingerprints.push([slug, f]);
  }
  const baseline = clubBaseline(
    fingerprints.filter(([slug]) => !EXCLUDED_FROM_TASTE.includes(slug)).map(([, f]) => f)
  );
  const club = { fingerprints, scored, baseline };
  await env.DB.prepare(
    `INSERT OR REPLACE INTO vibe_cache (key, payload, computed_at) VALUES ('club', ?, datetime('now'))`
  ).bind(JSON.stringify(club)).run().catch(() => {});
  return club;
}

export async function onRequestGet(context) {
  const { env, request } = context;
  // Vibe profiles surface taste fingerprints that feel personal — keep it
  // behind a login. Anyone in the club can look at anyone's vibe; logged-out
  // visitors get a 401 and the frontend prompts to log in.
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: corsHeaders(),
    });
  }
  const url = new URL(request.url);
  const memberSlug = url.searchParams.get('member');

  const members = await listEligibleMembers(env, session.member_slug);

  // The picker is scoped, so the endpoint is too — otherwise the list is a
  // suggestion and a hand-typed slug still returns a stranger's taste.
  if (memberSlug && memberSlug !== session.member_slug
      && !members.some(m => m.slug === memberSlug)) {
    return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: corsHeaders() });
  }

  if (!memberSlug) {
    return new Response(JSON.stringify({ members, member: null }), { headers: corsHeaders() });
  }

  const memberRow = await env.DB.prepare(
    'SELECT slug, name, first_name, last_initial FROM members WHERE slug = ?'
  ).bind(memberSlug).first();
  if (!memberRow) {
    return new Response(JSON.stringify({ members, member: null, error: 'not_found' }), { status: 404, headers: corsHeaders() });
  }
  await recordVibeView(env, session.member_slug, memberSlug);

  const engaged = await env.DB.prepare(
    `SELECT EXISTS(
       SELECT 1 FROM shows_v s
       WHERE s.member_slug = ? AND (COALESCE(s.added_by, '') != 'seed' OR s.archived = 1 OR s.updated_at IS NOT NULL)
     ) AS engaged`
  ).bind(memberSlug).first();

  const fnDisplay = (() => {
    const fn = memberRow.first_name || memberRow.name.split(' ')[0];
    const matches = members.filter(m => m.name.startsWith(fn));
    return matches.length > 1 && memberRow.last_initial ? `${fn} ${memberRow.last_initial}` : fn;
  })();

  if (!engaged.engaged) {
    return new Response(JSON.stringify({ members, member: { slug: memberSlug, is_seed_only: true, name: fnDisplay } }), { headers: corsHeaders() });
  }

  const traitCols = TRAIT_NAMES.map(t => `t.${t}`).join(', ');

  const { results: rows } = await env.DB.prepare(
    `SELECT s.list, s.title, s.network, s.network_url, s.rating, t.show_key, ${traitCols}
     FROM shows_v s
     LEFT JOIN title_traits t ON t.show_key = ${KEY} AND (t.unknown_show = 0 OR t.unknown_show IS NULL)
     WHERE s.member_slug = ? AND s.archived = 0`
  ).bind(memberSlug).all();

  // A member's own link is theirs to see; on someone else's profile it shows
  // only when it belongs to the service.
  if (memberSlug !== session.member_slug) {
    for (const r of rows) r.network_url = linkForOthers(r.network_url, r.network);
  }

  const scoredRows = rows.filter(r => r.show_key != null);
  const fp = computeFingerprint(scoredRows);

  if (!fp) {
    return new Response(JSON.stringify({
      members,
      member: { slug: memberSlug, name: fnDisplay, no_fingerprint: true, active_count: rows.length, scored_count: 0 },
    }), { headers: corsHeaders() });
  }

  const allScored = await candidatePool(env, traitCols);

  // Every member's fingerprint. Two things need them: the club baseline this
  // member is read against (without it the cluster is decided by what all
  // television has in common and nearly everybody comes back the same label),
  // and the group variety rule below. Everyone is fetched — the taste
  // exclusion applies to the baseline, which is club arithmetic, not to who
  // gets a persona. Cached weekly (clubVibe); this member's own is live.
  const club = await clubVibe(env, traitCols);
  const fingerprints = new Map(club.fingerprints);
  const scoredBy = new Map(club.scored);
  // Personas are handed out from the cached numbers for everybody, the
  // viewer included: the live fingerprint is summed in a different order and
  // differs in the last decimal, which is enough to flip a tie and give two
  // identical libraries the same persona depending on who is looking. Only a
  // member the cache hasn't met yet is placed by their live numbers.
  if (!fingerprints.has(memberSlug)) {
    fingerprints.set(memberSlug, fp);
    scoredBy.set(memberSlug, scoredRows.length);
  }
  const baseline = club.baseline;

  // Nobody in a group shares a persona while there are personas left — the
  // comparison is the fun, and it dies if half the group reads the same. The
  // assignment is computed over the member's largest group (ties to the oldest)
  // so it doesn't depend on who is looking: everyone sees the same label for
  // the same person.
  const { results: groupPeers } = await env.DB.prepare(
    `SELECT gm.member_slug
       FROM group_members gm
      WHERE gm.group_id = (
        SELECT g.group_id FROM group_members g
          WHERE g.member_slug = ?1
          ORDER BY (SELECT COUNT(*) FROM group_members c WHERE c.group_id = g.group_id) DESC,
                   g.group_id ASC
          LIMIT 1
      )`
  ).bind(memberSlug).all();
  const assignment = assignDistinct(
    groupPeers.map(p => ({
      slug: p.member_slug,
      fp: fingerprints.get(p.member_slug) || null,
      scoredTitles: scoredBy.get(p.member_slug) || 0,
    })),
    baseline
  );

  const memberKeys = new Set(scoredRows.map(r => r.show_key));
  const picks = alignedPicks(fp, allScored, memberKeys);
  const outliers = outlierPicks(fp, scoredRows);

  for (const p of [...picks, ...outliers]) {
    await enrichPick(env, p);
  }

  return new Response(JSON.stringify({
    members,
    member: {
      slug: memberSlug,
      name: fnDisplay,
      active_count: rows.length,
      scored_count: scoredRows.length,
      cluster: pickCluster(fp, baseline, {
        scoredTitles: scoredRows.length,
        preferId: assignment.get(memberSlug) || null,
      }),
      display_traits: displayTraits(fp),
      balance: balanceMetrics(fp),
      aligned_picks: picks,
      outlier_picks: outliers,
    },
  }), { headers: corsHeaders() });
}
