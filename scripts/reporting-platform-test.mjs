// Tests for GET /api/reporting's people numbers — Active members, "Active by
// platform" and "How people sign in", the three that are easy to read as
// bigger than they are.
//
//   node scripts/reporting-platform-test.mjs
//
// They used to count sessions. Sessions are per device and plural: a
// reinstall, a second sign-in, a browser tab and a phone all mint their own
// row, so a two-member club could read "13 iPhone" and look like thirteen
// people. Every one of them counts distinct *people* now — one member on
// three Apple TVs, two Macs or four Rokus is one user, not three, two or
// four — and these things have to hold for that to mean anything:
//
//   1. Several sessions for one member on one platform are one person.
//   2. A member on two platforms is one person on each row — the rows
//      deliberately don't sum to Active members.
//   3. Sign-in methods count people too: four devices signed in with Apple
//      is one person who depends on Apple.
//   4. Sessions with no member (a legacy row from before member_slug) fall
//      back to the identity they do carry, so one person's old devices
//      collapse into one person and two strangers stay two.
//   5. A session reaches the breakdown under the platform it actually used.
//      /auth/check is the only writer of sessions.platform *and* the write
//      that makes a session visible here, so a check sent without the header
//      left the member unattributed — and used to hold them that way for an
//      hour behind the once-an-hour throttle.
//   6. What couldn't be attributed is omitted, not reported as "Unknown". A
//      row that only means "this dashboard failed to ask" is one nobody can
//      act on, so those people count in Active members and on no platform
//      row — which is why the rows can sum to less than it as well as more.
//
// Plus the gate: the whole endpoint is admin-only, and a logged-in non-admin
// is not "nearly an admin" for club-wide metrics.
//
// Same harness as scripts/activity-feed-test.mjs: the functions tree is
// copied to a temp directory with a `type: module` package.json so Node loads
// the .js files as the ES modules they are, and schema.sql is loaded into
// node:sqlite behind a thin D1 shim, so the SQL under test is executed.

import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Stmt } from './lib/d1.mjs';
import { withLegacyShowColumns } from './lib/seed-titles.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'reporting-platform-'));
cpSync(join(repoRoot, 'functions'), join(sandbox, 'functions'), { recursive: true });
writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}');

const load = (p) => import(join(sandbox, 'functions', p));
const reporting = await load('api/reporting.js');
const authCheck = await load('auth/check.js');

const ORIGIN = 'https://showpicker.club';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

// ---- D1 shim over node:sqlite ----

// ---- fixtures ----

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(repoRoot, 'schema.sql'), 'utf8'));
  withLegacyShowColumns(db);
  return {
    DB: { prepare: (sql) => new Stmt(db, sql) },
    _db: db,
  };
}

function addMember(env, slug, name, { admin = false } = {}) {
  env._db.prepare(
    'INSERT INTO members (slug, name, first_name, is_admin, disabled) VALUES (?, ?, ?, ?, 0)'
  ).run(slug, name, name.split(' ')[0], admin ? 1 : 0);
}

// `slug` may be null: that is a session from before member_slug existed, which
// carries only the identity in `email`. `identity` sets that column; it
// defaults to something unique per row, so a test that doesn't care about it
// gets two distinct strangers rather than an accidental match.
let sessionSeq = 0;
function addSession(env, { slug = null, platform = null, lastSeen = 'now',
                           identity = null, method = null, createdAt = null } = {}) {
  const id = `session-${++sessionSeq}`;
  const seen = lastSeen === 'now'
    ? new Date().toISOString()
    : lastSeen; // an explicit timestamp, or null for "never checked in"
  env._db.prepare(
    `INSERT INTO sessions (id, email, member_slug, expires_at, created_at, last_seen_at, platform, auth_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, identity || slug || `anon-${id}`, slug, new Date(Date.now() + 86400000).toISOString(),
        createdAt || new Date().toISOString(), seen, platform, method);
  return id;
}

// A client calling GET /auth/check, with or without naming its platform. The
// endpoint defers its writes to waitUntil, so collect and await them — in the
// Worker they land before the next request, and the point of these cases is
// what the *next* read sees.
async function authCheckAs(env, cookie, clientPlatform) {
  const pending = [];
  await authCheck.onRequestGet({
    env,
    waitUntil: (p) => pending.push(p),
    request: new Request(`${ORIGIN}/auth/check`, {
      headers: {
        Cookie: `session=${cookie}`,
        ...(clientPlatform ? { 'X-Client-Platform': clientPlatform } : {}),
      },
    }),
  });
  await Promise.all(pending);
}

const platformOf = (env, id) =>
  env._db.prepare('SELECT platform FROM sessions WHERE id = ?').get(id).platform;

const call = async (env, cookie) => reporting.onRequestGet({
  env,
  request: new Request(`${ORIGIN}/api/reporting`, {
    headers: cookie ? { Cookie: `session=${cookie}` } : {},
  }),
});

const body = async (env, cookie) => (await call(env, cookie)).json();

// ---- scenarios ----

console.log('\n== the dashboard is admin-only');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const anonRes = await call(env, undefined);
  check('no session is 403', anonRes.status === 403, `got ${anonRes.status}`);

  const memberCookie = addSession(env, { slug: 'stacy', platform: 'iphone' });
  const memberRes = await call(env, memberCookie);
  check('a logged-in non-admin is 403 too', memberRes.status === 403, `got ${memberRes.status}`);

  const adminCookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  const adminRes = await call(env, adminCookie);
  check('the admin gets the report', adminRes.status === 200, `got ${adminRes.status}`);
}

console.log('\n== platform rows count people, not sessions');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  // Patrick again on the same iPhone: a reinstall and a re-login, three
  // session rows for one person.
  addSession(env, { slug: 'patrick', platform: 'iphone' });
  addSession(env, { slug: 'patrick', platform: 'iphone' });
  addSession(env, { slug: 'stacy', platform: 'iphone' });

  const r = await body(env, cookie);
  const bp = r.active_by_platform;
  check('four iPhone sessions across two people read as 2',
        bp.day.iphone === 2, JSON.stringify(bp.day));
  check('and the week/month windows agree',
        bp.week.iphone === 2 && bp.month.iphone === 2, JSON.stringify(bp));
  check('active members matches', r.active_members.day === 2, `got ${r.active_members.day}`);
}

console.log('\n== one person on two platforms counts on both rows');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  addSession(env, { slug: 'patrick', platform: 'ipad' });
  addSession(env, { slug: 'patrick', platform: 'web-large' });

  const r = await body(env, cookie);
  const day = r.active_by_platform.day;
  check('each platform he used says 1',
        day.iphone === 1 && day.ipad === 1 && day['web-large'] === 1, JSON.stringify(day));
  check('so the rows sum past active members (3 vs 1) by design',
        Object.values(day).reduce((a, b) => a + b, 0) === 3 && r.active_members.day === 1,
        JSON.stringify(day));
}

console.log('\n== one person\'s pile of devices is one person');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  // Three Apple TVs, two Macs and four Rokus — all Patrick's.
  for (let i = 0; i < 3; i++) addSession(env, { slug: 'patrick', platform: 'tvos' });
  for (let i = 0; i < 2; i++) addSession(env, { slug: 'patrick', platform: 'mac' });
  for (let i = 0; i < 4; i++) addSession(env, { slug: 'patrick', platform: 'roku' });
  // Stacy has one of each, so every row should read 2, never 10.
  addSession(env, { slug: 'stacy', platform: 'tvos' });
  addSession(env, { slug: 'stacy', platform: 'mac' });
  addSession(env, { slug: 'stacy', platform: 'roku' });

  const r = await body(env, cookie);
  const day = r.active_by_platform.day;
  check('three Apple TVs and one are two people', day.tvos === 2, JSON.stringify(day));
  check('two Macs and one are two people', day.mac === 2, JSON.stringify(day));
  check('four Rokus and one are two people', day.roku === 2, JSON.stringify(day));
  check('and the club is two active members, not ten',
        r.active_members.day === 2, `got ${r.active_members.day}`);
}

console.log('\n== legacy sessions with no member dedupe on the identity they carry');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  // Two Apple TVs in one house, from before member_slug: same identity.
  addSession(env, { slug: null, identity: 'jc@example.com', platform: 'tvos' });
  addSession(env, { slug: null, identity: 'jc@example.com', platform: 'tvos' });
  // A third in someone else's house.
  addSession(env, { slug: null, identity: 'quinn@example.com', platform: 'tvos' });

  const day = (await body(env, cookie)).active_by_platform.day;
  check('one person\'s two old devices are one, the stranger\'s is another',
        day.tvos === 2, JSON.stringify(day));
}

console.log('\n== a slug can never collide with a legacy identity');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  // A member-less row whose identity happens to read exactly like a slug.
  addSession(env, { slug: null, identity: 'patrick', platform: 'tvos' });

  const r = await body(env, cookie);
  check('the member and the lookalike stay two people',
        r.active_members.day === 2, `got ${r.active_members.day}`);
}

console.log('\n== sign-in methods count people, not sessions');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone', method: 'apple' });
  // Patrick signs in with Apple on three more devices.
  addSession(env, { slug: 'patrick', platform: 'tvos', method: 'apple' });
  addSession(env, { slug: 'patrick', platform: 'mac', method: 'apple' });
  addSession(env, { slug: 'patrick', platform: 'ipad', method: 'apple' });
  // ...and once by email, which is a second row for the same person.
  addSession(env, { slug: 'patrick', platform: 'web-large', method: 'email' });
  addSession(env, { slug: 'stacy', platform: 'iphone', method: 'sms' });

  const sm = (await body(env, cookie)).signin_methods;
  check('four Apple sign-ins by one person read as 1',
        sm.week.apple === 1, JSON.stringify(sm.week));
  check('his email sign-in is the same person on the other row',
        sm.week.email === 1, JSON.stringify(sm.week));
  check('and Stacy is the only one on SMS', sm.week.sms === 1, JSON.stringify(sm.week));
  check('so the rows do not sum to the session count (3 vs 6)',
        Object.values(sm.week).reduce((a, b) => a + b, 0) === 3, JSON.stringify(sm.week));
  check('the 30- and 90-day windows agree',
        sm.month.apple === 1 && sm.quarter.apple === 1, JSON.stringify(sm));
}

console.log('\n== sign-in windows are cut by when the session was minted');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone', method: 'apple' });
  const fortyDaysAgo = new Date(Date.now() - 40 * 86400000).toISOString();
  addSession(env, { slug: 'stacy', platform: 'iphone', method: 'sms', createdAt: fortyDaysAgo });

  const sm = (await body(env, cookie)).signin_methods;
  check('a 40-day-old sign-in is outside the month window',
        sm.month.sms === undefined, JSON.stringify(sm.month));
  check('but inside the quarter', sm.quarter.sms === 1, JSON.stringify(sm.quarter));
}

console.log('\n== a session with no platform is left out, and stale sessions drop out');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: null });
  // Stacy last checked in ten days ago: inside the month, outside the week.
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString();
  addSession(env, { slug: 'stacy', platform: 'iphone', lastSeen: tenDaysAgo });

  const r = await body(env, cookie);
  const bp = r.active_by_platform;
  // "Unknown" said nothing except that this dashboard failed to ask, so the
  // row is gone rather than reported as if it were a platform.
  check('a null platform produces no row at all',
        bp.day.unknown === undefined && Object.keys(bp.day).length === 0,
        JSON.stringify(bp.day));
  check('but that person is still an active member',
        r.active_members.day === 1, `got ${r.active_members.day}`);
  check('a 10-day-old session is out of the week window',
        bp.week.iphone === undefined, JSON.stringify(bp.week));
  check('but inside the month window', bp.month.iphone === 1, JSON.stringify(bp.month));
}

console.log('\n== a sign-in method nobody recorded is left out too');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const cookie = addSession(env, { slug: 'patrick', platform: 'iphone', method: 'apple' });
  // A session minted before auth_method existed: it names no channel, so it
  // can't inform a decision about one.
  addSession(env, { slug: 'stacy', platform: 'iphone', method: null });

  const sm = (await body(env, cookie)).signin_methods;
  check('a NULL auth_method produces no row', sm.week.unknown === undefined, JSON.stringify(sm.week));
  check('and the methods that were recorded still report',
        sm.week.apple === 1 && Object.keys(sm.week).length === 1, JSON.stringify(sm.week));
}

console.log('\n== a session is stamped with the platform it actually used');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  // A fresh session, never checked in: no last_seen_at, no platform.
  const id = addSession(env, { slug: 'patrick', lastSeen: null });

  // A page that forgets the header still makes the session countable, and
  // that is exactly how a member lands in the Unknown row.
  await authCheckAs(env, id, null);
  check('a header-less check leaves the platform unknown',
        platformOf(env, id) === null, `got ${platformOf(env, id)}`);
  const before = await body(env, id);
  check('so they are on no platform row',
        Object.keys(before.active_by_platform.day).length === 0,
        JSON.stringify(before.active_by_platform.day));
  check('while still counting as an active member',
        before.active_members.day === 1, `got ${before.active_members.day}`);

  // The next check names the platform. The once-an-hour throttle used to skip
  // this write entirely, holding the member in Unknown for the rest of the
  // hour; a session with no platform yet takes one immediately.
  await authCheckAs(env, id, 'web-large');
  check('a named platform backfills straight past the throttle',
        platformOf(env, id) === 'web-large', `got ${platformOf(env, id)}`);
  const day = (await body(env, id)).active_by_platform.day;
  check('so they appear on the web row', day['web-large'] === 1, JSON.stringify(day));
  check('and nowhere else', Object.keys(day).length === 1, JSON.stringify(day));
}

console.log('\n== a stamped platform is neither erased nor rewritten every request');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  const id = addSession(env, { slug: 'patrick', lastSeen: null });
  await authCheckAs(env, id, 'iphone');
  check('the first named check stamps it', platformOf(env, id) === 'iphone');

  // A later call that omits the header keeps the last known platform.
  await authCheckAs(env, id, null);
  check('a header-less check does not erase it', platformOf(env, id) === 'iphone',
        `got ${platformOf(env, id)}`);

  // And once it is set, the backfill can't fire again: inside the throttle
  // hour nothing is written at all, so a second platform doesn't churn the row.
  await authCheckAs(env, id, 'ipad');
  check('and the row is not rewritten inside the throttle hour',
        platformOf(env, id) === 'iphone', `got ${platformOf(env, id)}`);
}

console.log('\n== AI apps (MCP): who connected what, admin-only, no secrets');
{
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  const db = env._db;
  db.prepare(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris)
              VALUES ('c-claude', 'HASHED-SECRET', 'Claude', '["https://claude.ai/cb"]')`).run();
  db.prepare(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
              VALUES ('c-gpt', 'ChatGPT', '["https://chatgpt.com/cb"]')`).run();
  db.prepare(`INSERT INTO oauth_grants (member_slug, client_id, scope, created_at, last_used_at)
              VALUES ('stacy', 'c-claude', 'read write', '2026-09-28 10:00:00', '2026-10-02 09:00:00')`).run();
  db.prepare(`INSERT INTO oauth_grants (member_slug, client_id, scope, created_at, revoked_at)
              VALUES ('stacy', 'c-gpt', 'read', '2026-09-29 10:00:00', '2026-09-30 10:00:00')`).run();
  db.prepare(`INSERT INTO mcp_usage (member_slug, day, calls, writes) VALUES ('stacy', date('now'), 7, 2)`).run();
  db.prepare(`INSERT INTO mcp_usage (member_slug, day, calls, writes) VALUES ('stacy', date('now', '-1 day'), 3, 0)`).run();
  // Outside the 30-day window, still inside the year the ledger is kept.
  db.prepare(`INSERT INTO mcp_usage (member_slug, day, calls, writes) VALUES ('stacy', date('now', '-60 days'), 5, 4)`).run();

  const memberCookie = addSession(env, { slug: 'stacy', platform: 'iphone' });
  check('a member who connected an app still cannot read the list',
        (await call(env, memberCookie)).status === 403);

  const adminCookie = addSession(env, { slug: 'patrick', platform: 'iphone' });
  const res = await call(env, adminCookie);
  const text = await res.clone().text();
  const r = await res.json();
  const rows = r.mcp_connections || [];
  // Stacy holds two grants (Claude live, ChatGPT revoked); she is one person.
  check('one row per person, not per connection', rows.length === 1, JSON.stringify(rows.map(x => x.name)));
  const st = rows[0] || {};
  check('lists every app they connected', JSON.stringify(st.apps) === '["ChatGPT","Claude"]' && st.app === 'ChatGPT, Claude', JSON.stringify(st.apps));
  check('names the person, and read & change while a live grant can write', st.name === 'Stacy' && st.scope === 'read write', JSON.stringify(st));
  check('takes the latest use and counts the connections', st.last_used_at === '2026-10-02 09:00:00' && st.connections === 2, JSON.stringify(st));
  check('not "disconnected" while any connection is live', st.revoked_at === null, JSON.stringify(st));
  check('30-day calls and changes count only the last 30 days', st.calls_30d === 10 && st.writes_30d === 2, JSON.stringify(st));
  check('all-time calls and changes count the whole ledger', st.calls_all === 15 && st.writes_all === 6, JSON.stringify(st));

  // Once every connection is revoked, the row says disconnected (latest date).
  db.prepare(`UPDATE oauth_grants SET revoked_at = '2026-10-02 12:00:00' WHERE revoked_at IS NULL`).run();
  const after = ((await body(env, adminCookie)).mcp_connections || [])[0] || {};
  check('disconnected only when every connection is', after.revoked_at === '2026-10-02 12:00:00' && after.scope === 'read', JSON.stringify(after));
  check('never carries a client secret, client id or redirect',
        !text.includes('HASHED-SECRET') && !text.includes('c-claude') && !text.includes('claude.ai/cb'));
}

console.log('\nVibe usage counts people, names them, and leaves out the demo account');
{
  const env = makeEnv();
  env.DEMO_LOGIN_EMAIL = 'demo@example.com';
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  addMember(env, 'stacy', 'Stacy Kallay');
  addMember(env, 'demo', 'Demo Account');
  const db = env._db;
  db.prepare("INSERT INTO member_emails (member_slug, email) VALUES ('demo', 'demo@example.com')").run();
  const view = (slug, ago, views, others = 0) => db.prepare(
    "INSERT INTO vibe_views (member_slug, day, views, others) VALUES (?, date('now', ?), ?, ?)"
  ).run(slug, `-${ago} days`, views, others);
  view('stacy', 0, 3, 1); view('stacy', 2, 1);
  view('patrick', 10, 5);
  view('stacy', 45, 2);
  view('demo', 0, 9);

  const memberCookie = addSession(env, { slug: 'stacy', platform: 'iphone' });
  check('a member cannot read who opened Vibe', (await call(env, memberCookie)).status === 403);

  const v = (await (await call(env, addSession(env, { slug: 'patrick', platform: 'iphone' }))).json()).vibe_usage;
  check('7 days counts people, not views', v.week === 1, JSON.stringify(v));
  check('30 days counts each person once across days', v.month === 2, JSON.stringify(v));
  check('views are summed inside the window only', v.views_month === 9, JSON.stringify(v));
  check('the demo account is on no number', v.ever === 2 && !v.viewers.some(m => m.slug === 'demo'), JSON.stringify(v));
  const st = v.viewers.find(m => m.slug === 'stacy');
  check('a viewer row carries days, views and last day',
    !!st && st.name === 'Stacy Kallay' && st.days === 2 && st.views === 4 && st.others === 1, JSON.stringify(st));
  check('an admin is flagged rather than dropped', v.viewers.find(m => m.slug === 'patrick')?.is_admin === true);
  check('and says when counting began', typeof v.since === 'string' && v.since.length === 10, JSON.stringify(v.since));
}

console.log('\nGroups: people in groups, recent joins, per group — demo left out, no shows');
{
  const env = makeEnv();
  env.DEMO_LOGIN_EMAIL = 'demo@example.com';
  addMember(env, 'patrick', 'Patrick Turner', { admin: true });
  for (const [slug, name] of [['amy', 'Amy A'], ['jo', 'Jo J'], ['kim', 'Kim K'], ['lone', 'Lone L'], ['demo', 'Demo Account']]) addMember(env, slug, name);
  const db = env._db;
  db.prepare("INSERT INTO member_emails (member_slug, email) VALUES ('demo', 'demo@example.com')").run();
  const group = (name) => {
    db.prepare("INSERT INTO groups (name, creator_slug) VALUES (?, 'patrick')").run(name);
    return Number(db.prepare('SELECT MAX(id) AS id FROM groups').get().id);
  };
  const join = (gid, slug, ago) => db.prepare(
    "INSERT INTO group_members (group_id, member_slug, joined_at) VALUES (?, ?, datetime('now', ?))"
  ).run(gid, slug, ago);
  const village = group('The Village');
  const squad = group('The Squad');
  const solo = group('Solo');
  join(village, 'patrick', '-90 days');
  join(village, 'amy', '-2 hours');     // today
  join(village, 'jo', '-3 days');       // this week
  join(village, 'kim', '-20 days');     // this month
  join(village, 'demo', '-1 hours');    // App Review — on no number
  join(squad, 'amy', '-40 days');
  join(squad, 'jo', '-10 days');
  join(solo, 'lone', '-200 days');
  // A show in a group-mate's library must not leak into the report.
  db.prepare("INSERT INTO shows (title, list, member_slug, archived) VALUES ('Secret Show', 'watching', 'amy', 0)").run();

  const memberCookie = addSession(env, { slug: 'amy', platform: 'iphone' });
  check('a member cannot read groups', (await call(env, memberCookie)).status === 403);
  const res = await call(env, addSession(env, { slug: 'patrick', platform: 'iphone' }));
  const raw = await res.text();
  const g = JSON.parse(raw).groups;
  check('people counts each person once across groups', g.people === 5, JSON.stringify(g));
  check('every group is counted, sizes 2+ separately', g.groups === 3 && g.with_two_plus === 2, JSON.stringify(g));
  check('members excludes the demo account', g.members === 5, JSON.stringify(g));
  check('new people per window are distinct people, nested windows',
    g.new_people.day === 1 && g.new_people.week === 2 && g.new_people.month === 3 && g.new_people.all_time === 5,
    JSON.stringify(g.new_people));
  const names = g.by_group.map(r => `${r.name}:${r.members}`).join();
  check('by group, most members first, demo not counted', names === 'The Village:4,The Squad:2,Solo:1', names);
  const v = g.by_group.find(r => r.name === 'The Village');
  check('a group row carries its own day / week / month joins', v.day === 1 && v.week === 2 && v.month === 3, JSON.stringify(v));
  const sq = g.by_group.find(r => r.name === 'The Squad');
  check('a join counts in the group it was to', sq.day === 0 && sq.week === 0 && sq.month === 1, JSON.stringify(sq));
  check('nothing about a group\'s shows or rosters reaches the report',
    !raw.includes('Secret Show') && !g.by_group.some(r => 'roster' in r || 'slugs' in r));
}

console.log(`\n${failed ? 'FAIL' : 'PASS'} — ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
