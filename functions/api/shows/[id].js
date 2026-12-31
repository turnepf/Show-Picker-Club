import { fetchEnrichment, fetchEnrichmentById, fallbackNetwork, emptyEnrichment } from '../../_shared/enrichment.js';
import { syncTitle, writeTitle, titleFieldsFromEnrichment } from '../../_shared/titles.js';
import { chargeSpend } from '../../_shared/spend-meter.js';
import { getSession, updatedAtFor } from '../../_shared/auth.js';
import { canonicalNetwork, networkFromUrl, validNetworkName } from '../../_shared/networks.js';
import { lookupWatchmodeUrl } from '../../_shared/watch-providers.js';
import { safeNetworkUrl } from '../../_shared/url-utils.js';
import { getRatingsSummary } from '../../_shared/ratings.js';
import { creatorsForShow } from '../../_shared/people.js';
import { syncWatchers, watchersForShow, unlinkShow, attachAddedByMembers } from '../../_shared/watchers.js';
import { sameShowWhere } from '../../_shared/same-show.js';
import { setWatchLink, linkForOthers } from '../../_shared/watch-links.js';
import { setWatchLink } from '../../_shared/watch-links.js';
import { LIST_KEYS } from '../../_shared/list-parse.js';
import { normalizeShowFields, storedFlag } from '../../_shared/show-fields.js';

function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://showpicker.club', 'Content-Type': 'application/json' };
}



// Fields safe to show a logged-out visitor (the Trending detail screen):
// catalog facts about the show itself. Everything personal — notes,
// recommended_by, watching_with, whose list it's on — needs a session.
const PUBLIC_SHOW_FIELDS = [
  'id', 'title', 'network', 'network_url', 'rating', 'movie', 'full_series',
  'genres', 'poster_url', 'network_logo_url', 'seasons_released',
  'next_season_date', 'season_end_date',
  // Catalog-level detail fields — facts about the show itself, safe for the
  // logged-out Trending detail screen.
  'overview', 'backdrop_url', 'tmdb_rating', 'content_rating', 'trailer_key',
  'director', 'director_imdb_id', 'runtime', 'release_year', 'watch_link',
  // Where it streams today. A catalog fact like the rest — it says nothing
  // about whose list the title is on, only what TMDB reports about the title.
  'streaming_on',
  // Migration 073: the title's IMDb id, TMDB's status, free services.
  'imdb_id', 'tmdb_status', 'free_on',
  // Which TMDB entry this is: a catalog fact like the IMDb id, and what lets
  // "add this to my list" from a group-mate's copy add the same show rather
  // than whatever a title search finds (three 2026 films are "The Odyssey").
  'tmdb_id', 'tmdb_type',
  // Migration 063's catalog fields. They were left off this list, so a card
  // opened on anyone else's copy (Trending, a group-mate's list) lost its
  // tagline, language row and episode count on every client.
  'tagline', 'original_language', 'episodes_released',
  // Migration 087: the season airing now and its premiere, catalog facts.
  'current_season', 'season_premiere_date',
];

// Other members of the viewer's groups who have this same title on their
// Watching, Awaiting or Loved list — people the viewer could talk to about
// it. Group-scoped by design: only people the viewer already shares a group
// with are named, and only ever their first name — nothing about a
// stranger's library leaks. Next Up is left out: wanting to watch something
// isn't having seen it.
//
// Two answers come out of the one read:
//   group_watchers — the "Also watching" row: Watching only, and without the
//     row's owner (their list is already on screen). Unchanged in shape so
//     installed apps keep reading it as they always have.
//   group_listed — the Watching With picker's "Also has it" line: all three
//     lists, `{ slug, name, list }`, the viewer the only one left out (the
//     owner of a group-mate's copy has it too, so they count).
// A member holding two copies is named once, under the list furthest along
// in the order Watching, Awaiting, Loved.
//
// Titles are matched the way the rest of the app matches copies across
// members (_shared/same-show.js): by TMDB entry when both rows have one, else
// case-insensitively by title. Both are [] for a logged-out visitor or a
// member in no groups.
const TALKABLE_LISTS = ['watching', 'waiting', 'recommending'];

async function groupWatchers(env, show, viewerSlug) {
  if (!viewerSlug) return { group_watchers: [], group_listed: [] };
  const match = sameShowWhere('s', show);
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT m.slug, m.first_name, m.name, s.list
       FROM shows_v s
       INNER JOIN members m ON m.slug = s.member_slug
      WHERE s.archived = 0
        AND s.list IN ('watching', 'waiting', 'recommending')
        AND s.member_slug != ?
        AND s.member_slug IN (
          SELECT gm.member_slug FROM group_members gm
           WHERE gm.group_id IN (SELECT group_id FROM group_members WHERE member_slug = ?)
        )
        AND ${match.sql}
      ORDER BY m.first_name, m.name`
  ).bind(viewerSlug, viewerSlug, ...match.binds).all();
  const bySlug = new Map();
  for (const m of results || []) {
    const name = m.first_name || (m.name || '').split(' ')[0] || m.slug;
    const prev = bySlug.get(m.slug);
    if (!prev) bySlug.set(m.slug, { slug: m.slug, name, lists: new Set([m.list]) });
    else prev.lists.add(m.list);
  }
  const people = [...bySlug.values()];
  return {
    group_watchers: people
      .filter((p) => p.lists.has('watching') && p.slug !== show.member_slug)
      .map(({ slug, name }) => ({ slug, name })),
    group_listed: people.map(({ slug, name, lists }) => ({
      slug, name, list: TALKABLE_LISTS.find((l) => lists.has(l)),
    })),
  };
}

export async function onRequestGet(context) {
  const { env, request, params } = context;
  const show = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(params.id).first();
  if (!show) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
  }
  const session = await getSession(request, env);
  // Average + count show on every card, logged in or not (a deliberate,
  // scoped exception to the tiny public surface — see docs/PRODUCT.md).
  // `mine` only populates for a logged-in viewer; `owner` only populates
  // when viewing a specific other member's copy (never your own — nothing
  // extra to say when owner === viewer).
  const ratings = await getRatingsSummary(env, {
    tmdbId: show.tmdb_id,
    tmdbType: show.tmdb_type,
    viewerSlug: session ? session.member_slug : null,
    // Whose list this is (and so their name and rating) needs a session; a
    // logged-out visitor gets club averages only (security audit run-2).
    ownerSlug: session ? show.member_slug : null,
  });
  // Name for the "<member>'s rating" line — only needed when there's an
  // owner rating to label. Same fallback chain as the Search-all-libraries
  // member tag (index.html): first_name override, else first word of name.
  if (ratings && ratings.owner !== null) {
    const owner = await env.DB.prepare(
      'SELECT first_name, name FROM members WHERE slug = ?'
    ).bind(show.member_slug).first();
    ratings.ownerName = (owner && (owner.first_name || (owner.name || '').split(' ')[0])) || show.member_slug;
  }

  // Who else in the viewer's groups is watching this — session only.
  const { group_watchers, group_listed } = await groupWatchers(env, show, session ? session.member_slug : null);

  // Full row (notes, watching_with, recommended_by, added_by) is for the
  // show's owner only. Other members get catalog fields plus enough context
  // to say "on Watching · <member>"; logged-out visitors get catalog only.
  // Creators as a linkable list: `director` is one comma-joined string with a
  // single id for the first credit, so a co-created show could never link
  // more than one name. The canonical people table resolves each name.
  const creators = await creatorsForShow(env, show);

  if (session && session.member_slug === show.member_slug) {
    // Whom this row names, as members. Owner-only, alongside the
    // watching_with text it was composed into — same rule as notes. And who
    // created the row when it wasn't the owner: the group-mate whose
    // Watching With tag put it here.
    show.watchers = await watchersForShow(env, show.id);
    await attachAddedByMembers(env, [show], session.member_slug);
    return new Response(JSON.stringify({ show, ratings, group_watchers, group_listed, creators }), { headers: corsHeaders() });
  }
  const redacted = {};
  for (const k of PUBLIC_SHOW_FIELDS) if (k in show) redacted[k] = show[k];
  redacted.network_url = linkForOthers(show.network_url, show.network);
  // `list` is whose-list-is-it information, so a logged-out visitor doesn't
  // get the real value — but the field has to be PRESENT. The Apple clients
  // decode a non-optional `list`, so omitting it failed the whole payload and
  // a logged-out show card rendered almost nothing: no poster, overview,
  // ratings, genres, runtime or year, all of which are public catalog facts
  // this endpoint had already put in the response.
  redacted.list = session ? show.list : '';
  if (session) {
    redacted.member_slug = show.member_slug;
  }
  return new Response(JSON.stringify({ show: redacted, ratings, group_watchers, group_listed, creators }), { headers: corsHeaders() });
}

// The member's own memos: owner-only text that no catalog lookup feeds or
// depends on. `watcher_slugs` rides with watching_with (the linked half).
const MEMO_KEYS = ['notes', 'watching_with', 'recommended_by', 'watcher_slugs'];

// Whether a PUT body changes nothing but memos. It must carry at least one
// memo, and every other field it carries must equal the row's current value
// (an absent field is unchanged). Compared the way the full path reads them:
// the title as the identity check does, the network after canonicalizing,
// the flags as truthiness — iOS sends 1/0 where the row may hold 1/0 or null.
function isMemoOnlySave(body, existing) {
  if (!MEMO_KEYS.some((k) => body[k] !== undefined)) return false;
  const same = (a, b) => (a ?? null) === (b ?? null);
  const flag = (v) => !!Number(v);
  for (const [k, v] of Object.entries(body)) {
    if (MEMO_KEYS.includes(k)) continue;
    switch (k) {
      case 'title':
        if (String(v || '').trim().toLowerCase() !== String(existing.title || '').trim().toLowerCase()) return false;
        break;
      case 'network':
        if (!same(canonicalNetwork(v) || null, canonicalNetwork(existing.network) || null)) return false;
        break;
      case 'network_url':
        if (!same(v || null, existing.network_url || null)) return false;
        break;
      case 'list':
        if (v !== existing.list) return false;
        break;
      case 'movie': case 'full_series': case 'archived':
        if (flag(v) !== flag(existing[k])) return false;
        break;
      case 'tmdb_id':
        if (v != null && Number(v) !== Number(existing.tmdb_id)) return false;
        break;
      case 'tmdb_type':
        if (v != null && v !== existing.tmdb_type) return false;
        break;
      default:
        // A key this handler doesn't read can't change the row either way.
        break;
    }
  }
  return true;
}

export async function onRequestPut(context) {
  const { request, env, params } = context;
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders() });
  }

  const existing = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ? AND member_slug = ?').bind(params.id, session.member_slug).first();
  if (!existing) {
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: corsHeaders() });
  }

  const body = await request.json();
  const invalidField = normalizeShowFields(body);
  if (invalidField) {
    return new Response(JSON.stringify({ error: `invalid ${invalidField}` }), { status: 400, headers: corsHeaders() });
  }
  // network_url is rendered into an href on the public site — only http(s).
  if (body.network_url !== undefined && body.network_url && !safeNetworkUrl(body.network_url)) {
    return new Response(JSON.stringify({ error: 'invalid network_url' }), { status: 400, headers: corsHeaders() });
  }
  // Same constraint as the add path — this is the second unguarded writer of
  // the network column, so validating only on insert leaves the field open.
  if (!validNetworkName(body.network)) {
    return new Response(JSON.stringify({ error: 'invalid network' }), { status: 400, headers: corsHeaders() });
  }
  const val = (key) => body[key] !== undefined ? body[key] : existing[key];
  const flagVal = (key) => body[key] !== undefined ? body[key] : storedFlag(existing[key]);
  const title = val('title');
  const network_url = body.network_url !== undefined ? body.network_url : existing.network_url;
  // A URL the member is pasting in THIS edit still trumps the dropdown — if
  // they hand us a netflix.com link, they mean Netflix whatever the picker
  // said. That is the case the rule was written for.
  //
  // A URL already on the row is not evidence of anything the member chose.
  // Since Watchmode these arrive from a machine — nobody pastes them — and
  // letting one outvote the dropdown meant a member could not move a show
  // off the service a machine had picked for it: choosing Hulu on a row
  // holding a tv.apple.com deep link silently saved Apple TV+ again, with no
  // error to explain why the change didn't take. A machine never overwrites
  // a member's answer (docs/INVARIANTS.md §20), and a link it fetched is
  // still the machine talking.
  const pastedUrl = body.network_url !== undefined ? body.network_url : null;
  const network = (pastedUrl ? networkFromUrl(pastedUrl) : null)
    || canonicalNetwork(val('network'))
    // Nothing chosen at all (a partial update that names neither): the row's
    // own URL is better than dropping the network on the floor.
    || networkFromUrl(network_url)
    || null;
  const recommended_by = val('recommended_by');
  const list = val('list');
  // Same allowlist as move.js — the two write paths that set `list` have to
  // agree, or an edit can park a row on a list no screen renders.
  if (!LIST_KEYS.includes(list)) {
    return new Response(JSON.stringify({ error: 'Invalid list' }), { status: 400, headers: corsHeaders() });
  }
  const notes = val('notes');
  const movie = flagVal('movie');
  const full_series = flagVal('full_series');
  const watching_with = val('watching_with');
  const archived = flagVal('archived');

  // Memo-only save: the card's Notes / Watching With fields save every time
  // the member leaves one, and nothing in them is TMDB's business. Every
  // other field the body carries (the iOS card sends the whole row back as
  // it was) must say what the row already says; then the save writes the
  // memos alone — no re-enrichment, no lookup charged to the member's daily
  // ceiling, no Watchmode refresh, no shared-row sync. Anything that does
  // change what the show is, where it streams, or which list it's on takes
  // the full path below.
  if (isMemoOnlySave(body, existing)) {
    await env.DB.prepare(
      `UPDATE shows SET notes = ?, recommended_by = ?, watching_with = ?, updated_at = datetime('now') WHERE id = ?`
    ).bind(notes, recommended_by, watching_with, params.id).run();
    let saved = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(params.id).first();
    const synced = await syncWatchers(env, {
      show: saved, ownerSlug: session.member_slug, ownerEmail: session.email,
      slugs: body.watcher_slugs !== undefined ? body.watcher_slugs : null,
      rawWatchingWith: watching_with,
    });
    saved = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(params.id).first();
    saved.watchers = synced.watchers;
    return new Response(JSON.stringify({ show: saved }), { headers: corsHeaders() });
  }

  // Every edit re-enriches, so owning the row is not a budget: an edit past
  // the member's daily lookup ceiling still saves what they typed, it just
  // skips TMDB and the Watchmode refresh below. Refusing the edit outright
  // would cost a member their note to protect a poster refresh.
  const mayLookUp = await chargeSpend(env, session.member_slug, 'lookups');

  // Exact pick from type-ahead search (edit flow): enrich the chosen TMDB
  // entry directly; fall back to the title search when absent or failed.
  const tmdbId = parseInt(body.tmdb_id, 10);
  const tmdbType = body.tmdb_type === 'movie' || body.tmdb_type === 'tv' ? body.tmdb_type : null;
  const picked = Number.isInteger(tmdbId) && tmdbType;
  // No pick: a pinned row is enriched by its own pin (docs/INVARIANTS.md §17).
  // Searching by title here re-guessed the entry on every save, and the UPDATE
  // stored the guess, so restoring the 1974 Little House on the Prairie, or
  // editing its notes, turned it into the 2026 remake. The search is for a row
  // nothing ever pinned, or an edit that changes what the row is: a new title,
  // or a TV/movie flip, where the pin names an entry in the wrong index.
  const pinType = existing.tmdb_type === 'movie' || existing.tmdb_type === 'tv' ? existing.tmdb_type : null;
  const keepPin = !picked && existing.tmdb_id && pinType
    && String(title || '').trim().toLowerCase() === String(existing.title || '').trim().toLowerCase()
    && (movie ? 'movie' : 'tv') === pinType;
  let enriched = mayLookUp ? null : emptyEnrichment();
  if (!enriched && picked) {
    const byId = await fetchEnrichmentById(tmdbId, tmdbType, env);
    if (byId.canonicalTitle) enriched = byId;
  }
  if (!enriched && keepPin) {
    // A failed lookup by the pin (an outage, or an entry TMDB has dropped)
    // saves the edit and leaves identity and catalog fields alone rather than
    // falling through to a guess. The background rotation retries by id and
    // handles a dropped entry (§17).
    const byPin = await fetchEnrichmentById(existing.tmdb_id, pinType, env);
    enriched = byPin.canonicalTitle ? byPin : emptyEnrichment();
  }
  if (!enriched) enriched = await fetchEnrichment(title, env, !!movie);

  // An edit that changes what the show is (a pick, a new title, a TV/movie
  // flip) has to land on a TMDB entry: a copy has no title of its own, so an
  // unmatched one would have nothing to be called. An edit that keeps the
  // pin (notes, list, service) saves whether or not TMDB answered.
  if (!keepPin && !enriched.tmdbId) {
    if (!mayLookUp) {
      return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: corsHeaders() });
    }
    if (enriched.noMatch) {
      return new Response(JSON.stringify({
        error: 'no_match', title,
        message: `No show or movie called "${title}" was found. Check the spelling, or pick it from the search suggestions.`,
      }), { status: 422, headers: corsHeaders() });
    }
    return new Response(JSON.stringify({
      error: 'tmdb_unavailable', title,
      message: "We couldn't reach the show catalog just now. Please try again in a few minutes.",
    }), { status: 503, headers: corsHeaders() });
  }

  const finalNetwork = network || fallbackNetwork(enriched);
  // The service badge was derived from the network this row USED to name, so a
  // member switching services must not keep the previous one's logo — that is
  // the mismatch #429 fixed, arriving through the edit path instead. Cleared
  // rather than recomputed: the right logo needs a TMDB round trip this
  // handler isn't making, and a blank badge is correct where a stale one is a
  // lie. `mode: 'logos'` selects on exactly this NULL, so a sweep refills it.
  const networkChanged = (finalNetwork || null) !== (existing.network || null);
  // The stored link belongs to the service this row used to name. Once the
  // member has moved it somewhere else, that link sends the Watch button to
  // the wrong app — so it goes, and the background lookup below fills in a
  // right one. Dropping to the service's search page in the meantime is the
  // honest state; pointing confidently at Apple TV+ for a show the member
  // just said is on Hulu is not. A URL pasted in this same edit is kept,
  // because that one is the member's answer rather than a stale machine's.
  const urlService = network_url ? networkFromUrl(network_url) : null;
  const urlNowWrong = networkChanged && !pastedUrl && urlService && urlService !== finalNetwork;
  const finalUrl = urlNowWrong ? null : network_url;
  // The member's row: what is theirs, plus the pin and the per-service badge.
  // The show's facts and cast go to its shared row just below.
  await env.DB.prepare(
    // No title: a copy has none of its own; the name is TMDB's, on the
    // shared row, and a new title here re-matched the show above.
    `UPDATE shows SET network = ?, network_url = ?, recommended_by = ?, list = ?, notes = ?, movie = ?, full_series = ?, watching_with = ?, archived = ?,
        network_logo_url = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, network_logo_url) END,
        tmdb_id = COALESCE(?, tmdb_id), tmdb_type = COALESCE(?, tmdb_type),
        updated_at = ${updatedAtFor(session)} WHERE id = ?`
  ).bind(finalNetwork, finalUrl, recommended_by, list, notes, movie, full_series, watching_with, archived,
    networkChanged ? 1 : 0, enriched.networkLogoUrl || null,
    enriched.tmdbId || null, enriched.tmdbType || null, params.id).run();

  // The shared row for whichever entry the copy points at now: TMDB's
  // payload when this edit fetched it, otherwise a fill from the copies. An
  // entry a re-point left behind is dropped by the nightly rebuild.
  {
    const pin = await env.DB.prepare('SELECT tmdb_id, tmdb_type, movie FROM shows WHERE id = ?').bind(params.id).first();
    if (pin && pin.tmdb_id) {
      const type = pin.tmdb_type || (pin.movie ? 'movie' : 'tv');
      if (enriched.canonicalTitle && enriched.tmdbId === pin.tmdb_id) {
        await writeTitle(env, type, pin.tmdb_id, {
          name: enriched.canonicalTitle, fields: titleFieldsFromEnrichment(enriched), cast: enriched.actors,
        });
      } else {
        await syncTitle(env, type, pin.tmdb_id);
      }
    }
  }

  // If the network changed (or we landed on a placeholder URL), kick off
  // a Watchmode lookup in the background to keep the row on a real
  // deep link. Propagates to all members' active copies of the show.
  const onPlaceholder = !finalUrl ||
    finalUrl.includes('/search') || finalUrl.includes('/s?') ||
    finalUrl.includes('?q=') || finalUrl.includes('?query=');
  if (mayLookUp && finalNetwork && (networkChanged || onPlaceholder)) {
    // Propagates only to copies of the same TMDB entry: a same-titled row
    // pinned to a different entry streams a different show.
    const pinned = enriched.tmdbId
      ? { tmdb_id: enriched.tmdbId, tmdb_type: enriched.tmdbType }
      : { tmdb_id: existing.tmdb_id, tmdb_type: existing.tmdb_type, movie: existing.movie };
    const same = sameShowWhere('shows', pinned, { hasTitle: false });
    context.waitUntil((async () => {
      const realUrl = await lookupWatchmodeUrl(env, title, finalNetwork, !!movie, pinned);
      if (realUrl) {
        await env.DB.prepare(
          // Scoped to copies naming the SAME service, not merely the same
          // title. The URL was looked up for `finalNetwork`; a member whose
          // copy of this title says Apple TV+ must not have a Hulu link
          // pushed onto it because somebody else moved their own copy. Same
          // rule #482 put on sync-urls — a link is only evidence for a row
          // on the service it belongs to.
          `UPDATE shows SET network_url = ?, enriched_at = datetime('now')
            WHERE ${same.sql} AND archived = 0 AND network = ?`
        ).bind(realUrl, ...same.binds, finalNetwork).run();
        const pin = enriched.tmdbId
          ? { tmdb_id: enriched.tmdbId, tmdb_type: enriched.tmdbType }
          : { tmdb_id: existing.tmdb_id, tmdb_type: existing.tmdb_type, movie: existing.movie };
        await setWatchLink(env, pin, finalNetwork, realUrl, 'watchmode');
      }
    })());
  }

  let show = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(params.id).first();
  // `watcher_slugs` is the complete set of named group-mates, so an edit that
  // unticks someone unlinks them. Absent entirely (an older build, a partial
  // update) leaves the links as they are — see syncWatchers.
  const synced = await syncWatchers(env, {
    show, ownerSlug: session.member_slug, ownerEmail: session.email,
    slugs: body.watcher_slugs !== undefined ? body.watcher_slugs : null,
    rawWatchingWith: watching_with,
  });
  show = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(params.id).first();
  show.watchers = synced.watchers;
  return new Response(JSON.stringify({ show }), { headers: corsHeaders() });
}

export async function onRequestDelete(context) {
  const { request, env, params } = context;
  const session = await getSession(request, env);
  if (!session) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders() });
  }
  // Take this row's name off everyone it named before it goes. The foreign
  // key cascade only reaches the links hanging off this show; the mirrors
  // live on other members' rows and would otherwise keep naming a member
  // whose copy no longer exists.
  const existing = await env.DB.prepare('SELECT * FROM shows_v WHERE id = ? AND member_slug = ?')
    .bind(params.id, session.member_slug).first();
  if (existing) await unlinkShow(env, existing);
  await env.DB.prepare('DELETE FROM shows WHERE id = ? AND member_slug = ?').bind(params.id, session.member_slug).run();
  return new Response(JSON.stringify({ success: true }), { headers: corsHeaders() });
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': 'https://showpicker.club',
      'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
