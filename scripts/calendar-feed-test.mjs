// The calendar feed reaches two weeks back.
//
//   node scripts/calendar-feed-test.mjs
//
// next_season_date is replaced by the following episode the moment one airs,
// so the feed could only ever look forward. last_episode_date (migration 093)
// keeps the day the latest episode aired, and the feed shows it for 14 days
// as "New episode: ..." so a member can see what there is to catch up on.
// Pins the window (inside, outside, the future), that only Watching and
// Awaiting rows qualify, and that the forward-looking events are unchanged.
//
// Same harness as memo-save-test.mjs: functions tree copied to a temp
// directory, schema.sql in node:sqlite behind the D1 shim.

import { liftCopiesIntoTitles, withLegacyShowColumns } from './lib/seed-titles.mjs';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Stmt } from './lib/d1.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'calendar-feed-'));
cpSync(join(repoRoot, 'functions'), join(sandbox, 'functions'), { recursive: true });
writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}');
const feed = await import(join(sandbox, 'functions', 'calendar/[slug].js'));

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(join(repoRoot, 'schema.sql'), 'utf8'));
withLegacyShowColumns(db);
db.prepare(`INSERT INTO members (slug, name, first_name, last_name, enrolled_via, calendar_token) VALUES ('amy', 'Amy', 'Amy', 'B', 'email', 'tok')`).run();
const env = {
  DB: { prepare: (sql) => new Stmt(db, sql), batch: async (stmts) => { for (const s of stmts) await s.run(); return []; } },
};

let nextId = 9000;
function add(title, list, { aired = null, next = null, archived = 0 } = {}) {
  const tmdb = nextId++;
  const r = db.prepare(
    `INSERT INTO shows (title, list, member_slug, network, movie, archived, tmdb_id, tmdb_type, next_season_date, created_at, updated_at)
     VALUES (?, ?, 'amy', 'Max', 0, ?, ?, 'tv', ?, '2026-09-01 00:00:00', '2026-09-01 00:00:00')`
  ).run(title, list, archived, tmdb, next);
  liftCopiesIntoTitles(db);
  if (aired) db.prepare(`UPDATE titles SET last_episode_date = ? WHERE tmdb_id = ? AND tmdb_type = 'tv'`).run(aired, tmdb);
  return Number(r.lastInsertRowid);
}

const inside = add('Inside Window', 'watching', { aired: day(-10) });
const edge = add('Edge Of Window', 'waiting', { aired: day(-14) });
const outside = add('Outside Window', 'watching', { aired: day(-20) });
const future = add('Not Yet Aired', 'watching', { aired: day(5) });
const loved = add('Finished Show', 'loved', { aired: day(-3) });
const shelved = add('Shelved Show', 'watching', { aired: day(-3), archived: 1 });
const both = add('Aired And Upcoming', 'watching', { aired: day(-2), next: day(5) });

const res = await feed.onRequestGet({
  env, params: { slug: 'amy.ics' }, waitUntil: () => {},
  request: new Request('https://showpicker.club/calendar/amy.ics?key=tok'),
});
const ics = (await res.text()).replace(/\r\n /g, '');
const has = (s) => ics.includes(s);

check('the feed serves', res.status === 200);
check('an episode aired 10 days ago is on the calendar', has(`UID:show-${inside}-aired@showpicker.club`));
check('it lands on the day it aired', has(`DTSTART;VALUE=DATE:${day(-10).replace(/-/g, '')}`));
check('it says what it is', has('SUMMARY:New episode: Inside Window on Max'));
check('an Awaiting show counts, and 14 days back is still in', has(`UID:show-${edge}-aired@showpicker.club`));
check('older than two weeks is out', !has(`show-${outside}-aired@`));
check('a date in the future is not an aired episode', !has(`show-${future}-aired@`));
check('Loved is not on the calendar', !has(`show-${loved}-aired@`));
check('an archived row is not on the calendar', !has(`show-${shelved}-aired@`));
check('the next premiere is still emitted alongside', has(`UID:show-${both}-premiere@showpicker.club`) && has(`UID:show-${both}-aired@showpicker.club`));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
