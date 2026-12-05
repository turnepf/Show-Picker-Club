// Per-member ICS calendar feed.
// URL: /calendar/<slug>.ics?key=<calendar_token> — subscribe in Apple
// Calendar / Google Calendar / Fantastical to get an always-updating view of
// upcoming season dates for the member's Watching and Waiting shows.
//
// Calendar apps can't log in, so the feed authenticates with a per-member
// secret token (members.calendar_token) instead of a session. A bare
// /calendar/<slug>.ics (the pre-token URL) 404s — subscribers re-add the
// feed once using the link from the member page.

import { timingSafeEqual } from '../_shared/secrets.js';

// How far back the feed reaches for episodes that have already aired, so a
// member can see what they could catch up on. Only the latest aired episode
// of a show is known (TMDB's last_episode_to_air), so a show that aired three
// in the window shows once, on its most recent day.
const CATCH_UP_DAYS = 14;

export async function onRequestGet(context) {
  const { env, request, params } = context;
  let slug = String(params.slug || '');
  if (slug.endsWith('.ics')) slug = slug.slice(0, -4);
  if (!slug) return new Response('Not found', { status: 404 });

  // .catch: pre-migration database (no calendar_token column) → 404, same
  // as a missing member.
  const member = await env.DB.prepare(
    `SELECT slug, name, first_name, calendar_token FROM members WHERE slug = ?`
  ).bind(slug).first().catch(() => null);
  if (!member) return new Response('Not found', { status: 404 });

  // Same 404 for a wrong key as for an unknown member — no oracle for
  // guessing which slugs exist.
  const key = new URL(request.url).searchParams.get('key') || '';
  if (!member.calendar_token || !(await timingSafeEqual(key, member.calendar_token))) {
    return new Response('Not found', { status: 404 });
  }

  // Usage (migration 061). A subscribed calendar polls on its own schedule, so
  // this is the only way to know whether the feature is used at all. Not
  // awaited and never fatal: the feed matters, the bookkeeping doesn't.
  context.waitUntil(env.DB.prepare(
    `UPDATE members SET calendar_fetched_at = datetime('now'),
            calendar_fetch_count = COALESCE(calendar_fetch_count, 0) + 1
      WHERE slug = ?`
  ).bind(slug).run().catch(() => {}));

  const { results } = await env.DB.prepare(
    `SELECT id, title, network, network_url, list, recommended_by,
            next_season_date, season_end_date, last_episode_date
     FROM shows_v
     WHERE member_slug = ? AND archived = 0
       AND list IN ('watching','waiting')
       AND (next_season_date IS NOT NULL OR season_end_date IS NOT NULL
            OR last_episode_date >= date('now', '-${CATCH_UP_DAYS} days'))`
  ).bind(slug).all();

  // Resubscribe reminders for services the member paused with a target date,
  // set from the Subscription Audit page. Guarded so the feed still serves its
  // show events if the member_subscriptions table hasn't been migrated yet.
  let resubs = [];
  try {
    const r = await env.DB.prepare(
      `SELECT network, resubscribe_date FROM member_subscriptions
       WHERE member_slug = ? AND status = 'paused' AND resubscribe_date IS NOT NULL`
    ).bind(slug).all();
    resubs = r.results || [];
  } catch (e) {}

  const dtstamp = formatDtStamp(new Date());

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Showpicker//Shows Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Show Picker Club',
    'X-WR-TIMEZONE:UTC',
    'REFRESH-INTERVAL;VALUE=DURATION:PT24H',
    'X-PUBLISHED-TTL:PT24H',
  ];

  const memberName = displayName(member);
  const today = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - CATCH_UP_DAYS * 86400000).toISOString().slice(0, 10);
  for (const s of results) {
    // /show/:id is the universal link the widgets use: it opens the show's
    // card in the app, and on the web for anyone without it.
    const showUrl = `https://showpicker.club/show/${s.id}`;
    const url = isRealShowUrl(s.network_url) ? s.network_url : showUrl;
    const desc = describeShow(s, memberName, showUrl);
    const summary = s.network ? `${s.title} on ${s.network}` : s.title;
    if (s.last_episode_date && s.last_episode_date >= since && s.last_episode_date <= today) {
      lines.push(...buildEvent({
        uid: `show-${s.id}-aired@showpicker.club`,
        dtstamp,
        date: s.last_episode_date,
        summary: `New episode: ${summary}`,
        description: desc,
        url,
      }));
    }
    if (s.next_season_date) {
      lines.push(...buildEvent({
        uid: `show-${s.id}-premiere@showpicker.club`,
        dtstamp,
        date: s.next_season_date,
        summary,
        description: desc,
        url,
      }));
    }
    if (s.season_end_date && s.season_end_date !== s.next_season_date) {
      lines.push(...buildEvent({
        uid: `show-${s.id}-finale@showpicker.club`,
        dtstamp,
        date: s.season_end_date,
        summary,
        description: desc,
        url,
      }));
    }
  }

  const subsUrl = `https://showpicker.club/subscriptions`;
  for (const r of resubs) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.resubscribe_date || '')) continue;
    lines.push(...buildEvent({
      uid: `resub-${slug}-${slugifyForUid(r.network)}@showpicker.club`,
      dtstamp,
      date: r.resubscribe_date,
      summary: `Resubscribe to ${r.network}`,
      description: `You paused ${r.network}. A show you're waiting on returns around now — resubscribe to catch it. Manage: ${subsUrl}`,
      url: subsUrl,
    }));
  }

  lines.push('END:VCALENDAR');
  const ics = lines.map(foldLine).join('\r\n') + '\r\n';

  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `inline; filename="${slug}-shows.ics"`,
      // Short cache so calendar apps see edits within the hour.
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

function buildEvent({ uid, dtstamp, date, summary, description, url }) {
  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART;VALUE=DATE:${date.replace(/-/g, '')}`,
    `DTEND;VALUE=DATE:${nextDay(date)}`,
    `SUMMARY:${escapeIcs(summary)}`,
    `DESCRIPTION:${escapeIcs(description)}`,
    `URL:${escapeIcs(url)}`,
    'TRANSP:TRANSPARENT',
    'END:VEVENT',
  ];
}

// Make a network name safe for use inside an iCal UID (no spaces/punctuation).
function slugifyForUid(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'service';
}

function isRealShowUrl(url) {
  return !!url && !url.includes('/search') && !url.includes('/s?') && url !== '#';
}

// The member's first name as they gave it, falling back to the slug; either
// way capitalized, since slugs are lowercase.
function displayName(member) {
  const n = String(member.first_name || member.name || member.slug).trim() || member.slug;
  return n.charAt(0).toUpperCase() + n.slice(1);
}

function describeShow(s, memberName, showUrl) {
  const bits = [`On ${memberName}'s ${s.list} list`];
  if (s.recommended_by) bits.push(`Recommended by ${s.recommended_by}`);
  if (s.network) bits.push(`Network: ${s.network}`);
  bits.push(`More: ${showUrl}`);
  return bits.join('. ') + '.';
}

function formatDtStamp(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function nextDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + 1);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

function escapeIcs(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// RFC 5545 line folding: split lines longer than 75 octets across continuation
// lines that start with a single space.
function foldLine(line) {
  if (line.length <= 75) return line;
  const parts = [line.slice(0, 75)];
  let i = 75;
  while (i < line.length) {
    parts.push(' ' + line.slice(i, i + 74));
    i += 74;
  }
  return parts.join('\r\n');
}
