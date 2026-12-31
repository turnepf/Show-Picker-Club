// Tests for two rules on the `shows` row that a session gate alone does not
// enforce — written from the 2026-09 security audit, where both were live.
//
//   node scripts/shows-authz-test.mjs
//
//   1. **A row you may not write is a row you may not read.**
//      PUT /api/shows/:id/move scoped its UPDATE by member_slug and then
//      re-read the row by primary key alone, so a move that legitimately
//      changed nothing still answered 200 with somebody else's whole row —
//      notes, watching_with, recommended_by, and added_by, which carries a
//      member's login email address. Signup is open and self-service, so the
//      caller needed no relationship to the victim at all, and a 200 carrying
//      a null show marked an unallocated id, which made the id space walkable
//      rather than guessable. The properties pinned here are that the
//      read-back carries the write's predicate, that a refused move is a 404,
//      and that an unallocated id and a foreign one are indistinguishable.
//      The owner's own move must keep working, including a re-move onto the
//      list the row is already on — SQLite counts a matched row as changed
//      even when no column value differs, so that case must not 404.
//
//   2. **The network name is markup by the time anyone reads it.**
//      It is rendered into the member page's service-count footer and into
//      the admin URL-cleanup console, and canonicalNetwork() *echoes* a name
//      it doesn't recognize rather than rejecting it, so an arbitrary string
//      survives the write untouched. Escaping the two sinks fixes today's
//      sinks; rejecting markup at both writers is what keeps the next read
//      path from having to know. Both writers are covered, because guarding
//      only the insert leaves the edit handler open.
//
//   3. **A URL one member pasted is not evidence for anybody else's row.**
//      POST /api/sync-urls copies a "good" network_url across every member's
//      copy of a title, but network_url has two writers with very different
//      trust — Watchmode/TMDB enrichment, and a member's own request body,
//      which safeNetworkUrl checks for scheme and character class but not for
//      host. So one self-enrolled member could point the Watch button at a
//      host of their choosing, club-wide, under a real service's name. The
//      rule pinned here is provenance: a URL is only propagated when its host
//      canonicalizes to the row's own service, and a refusal is counted in
//      `skipped` rather than swallowed. The demo-account exclusion is a
//      one-account denylist and was never the control.
//
// Same harness as scripts/watching-with-test.mjs: the functions tree is copied
// to a temp directory with a `type: module` package.json so Node loads the .js
// files as the ES modules they are, and schema.sql is loaded into node:sqlite
// behind a thin D1 shim, so the SQL under test is executed. TMDB is a
// stand-in that knows every title (scripts/lib/fake-tmdb.mjs), since an add
// TMDB can't identify is refused.

import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createContext, runInContext } from 'node:vm';
import { Stmt } from './lib/d1.mjs';
import { withLegacyShowColumns } from './lib/seed-titles.mjs';
import { fakeTmdb, tmdbIdFor } from './lib/fake-tmdb.mjs';

// Every added show must be a TMDB entry, so adds go to a stand-in TMDB that
// knows every title (scripts/lib/fake-tmdb.mjs). Nothing else goes out.
const tmdb = fakeTmdb();
globalThis.fetch = async (url) => tmdb.respond(url)
  ?? new Response('{}', { headers: { 'Content-Type': 'application/json' } });

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'shows-authz-'));
cpSync(join(repoRoot, 'functions'), join(sandbox, 'functions'), { recursive: true });
writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}');

const load = (p) => import(join(sandbox, 'functions', p));
const showsApi = await load('api/shows.js');
const showApi = await load('api/shows/[id].js');
const moveApi = await load('api/shows/[id]/move.js');
const syncUrlsApi = await load('api/sync-urls.js');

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
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(readFileSync(join(repoRoot, 'schema.sql'), 'utf8'));
  withLegacyShowColumns(db);
  return {
    DB: { prepare: (sql) => new Stmt(db, sql), batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; } },
    TMDB_TOKEN: 'test-token',
    _db: db,
  };
}

function addMember(env, slug, name) {
  const [first, last] = name.split(' ');
  env._db.prepare(
    'INSERT INTO members (slug, name, first_name, last_name, last_initial, disabled) VALUES (?, ?, ?, ?, ?, 0)'
  ).run(slug, name, first, last || null, last ? last.charAt(0) : null);
  env._db.prepare(
    'INSERT INTO member_emails (email, member_slug, is_primary) VALUES (?, ?, 1)'
  ).run(`${slug}@example.com`, slug);
}

function addSession(env, slug) {
  const id = `session-${slug}`;
  env._db.prepare(
    'INSERT INTO sessions (id, email, member_slug, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, `${slug}@example.com`, slug, new Date(Date.now() + 86400000).toISOString(), new Date().toISOString());
  return id;
}

// A row carrying every field the product defines as owner-only, so a leak is
// visible rather than inferred.
function addPrivateShow(env, { slug, title, list = 'watching' }) {
  env._db.prepare(
    `INSERT INTO shows (title, list, member_slug, archived, notes, watching_with, recommended_by, added_by, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
  ).run(title, list, slug, 'PRIVATE-NOTE', 'PRIVATE-WATCHING-WITH', 'PRIVATE-RECOMMENDER',
    `${slug}@example.com`, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');
  return Number(env._db.prepare('SELECT MAX(id) AS id FROM shows').get().id);
}

const rowById = (env, id) =>
  env._db.prepare('SELECT * FROM shows WHERE id = ?').get(id);

function req(path, { cookie, method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = `session=${cookie}`;
  return new Request(ORIGIN + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const ctx = (env, request, params) => ({ env, request, params, waitUntil: () => {} });

const moveShow = (env, cookie, id, list) =>
  moveApi.onRequestPut(ctx(env, req(`/api/shows/${id}/move`, { cookie, method: 'PUT', body: { list } }), { id: String(id) }));
const postShow = (env, cookie, body) =>
  showsApi.onRequestPost(ctx(env, req('/api/shows', { cookie, method: 'POST', body })));
const putShow = (env, cookie, id, body) =>
  showApi.onRequestPut(ctx(env, req(`/api/shows/${id}`, { cookie, method: 'PUT', body }), { id: String(id) }));
// The sweep runs from the nightly job since 2026-09 (a member session is a
// no-op — see spend-limits-test.mjs), so drive it the way the job does.
const syncUrls = (env) => {
  env.CRON_SECRET = 'test-cron-secret';
  const request = req('/api/sync-urls', { method: 'POST' });
  request.headers.set('X-Cron-Secret', 'test-cron-secret');
  return syncUrlsApi.onRequestPost(ctx(env, request));
};

// A row with an explicit network + URL, which is what the propagation reads
// and writes. Kept separate from addPrivateShow so the memo fields stay out
// of the way here.
function addLinkedShow(env, { slug, title, network, url }) {
  env._db.prepare(
    `INSERT INTO shows (title, list, member_slug, archived, network, network_url, created_at, updated_at)
     VALUES (?, 'watching', ?, 0, ?, ?, ?, ?)`
  ).run(title, slug, network, url, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');
  return Number(env._db.prepare('SELECT MAX(id) AS id FROM shows').get().id);
}

// Patrick and Stacy share nothing. Stacy is the stranger open self-enrollment
// makes possible — a full member, in no group and no household with anyone.
function club() {
  const env = makeEnv();
  addMember(env, 'patrick', 'Patrick Turner');
  addMember(env, 'stacy', 'Stacy Kallay');
  return env;
}

console.log('\n== a move you may not make tells you nothing about the row');
{
  const env = club();
  const victim = addPrivateShow(env, { slug: 'patrick', title: 'Severance', list: 'watching' });
  const cookie = addSession(env, 'stacy');

  const res = await moveShow(env, cookie, victim, 'next');
  check('a foreign id is 404, not 200', res.status === 404, `got ${res.status}`);

  const body = await res.json();
  const serialized = JSON.stringify(body);
  check('no show object comes back', body.show === undefined);
  check('the private note does not leak', !serialized.includes('PRIVATE-NOTE'));
  check('watching_with does not leak', !serialized.includes('PRIVATE-WATCHING-WITH'));
  check('the recommender does not leak', !serialized.includes('PRIVATE-RECOMMENDER'));
  check('the login email in added_by does not leak', !serialized.includes('patrick@example.com'));
  check('the owner slug does not leak', !serialized.includes('patrick'));

  const after = rowById(env, victim);
  check('the victim row is untouched', after.list === 'watching' && after.notes === 'PRIVATE-NOTE');
}

console.log('\n== an unallocated id is indistinguishable from a foreign one');
{
  const env = club();
  const victim = addPrivateShow(env, { slug: 'patrick', title: 'Severance' });
  const cookie = addSession(env, 'stacy');

  const foreign = await moveShow(env, cookie, victim, 'next');
  const missing = await moveShow(env, cookie, victim + 9999, 'next');
  check('both are 404', foreign.status === 404 && missing.status === 404,
    `got ${foreign.status} and ${missing.status}`);
  check('and carry the same body',
    JSON.stringify(await foreign.json()) === JSON.stringify(await missing.json()));
}

console.log('\n== the owner can still move their own row');
{
  const env = club();
  const mine = addPrivateShow(env, { slug: 'patrick', title: 'Severance', list: 'watching' });
  const cookie = addSession(env, 'patrick');

  const res = await moveShow(env, cookie, mine, 'next');
  check('a move I own is 200', res.status === 200, `got ${res.status}`);
  const { show } = await res.json();
  check('the row comes back', show && show.id === mine);
  check('it landed on the new list', show.list === 'next');
  check('my own memo is still mine to read', show.notes === 'PRIVATE-NOTE');
  check('the write actually happened', rowById(env, mine).list === 'next');

  // SQLite counts a matched row as changed even when no column value differs,
  // and updated_at moves on every call — so a re-move onto the list the row is
  // already on must not read as "matched nothing" and 404.
  const again = await moveShow(env, cookie, mine, 'next');
  check('re-moving onto the same list still succeeds', again.status === 200, `got ${again.status}`);

  const noSession = await moveShow(env, null, mine, 'watching');
  check('no session is still 401', noSession.status === 401, `got ${noSession.status}`);
  const badList = await moveShow(env, cookie, mine, 'nonsense');
  check('an invalid list is still 400', badList.status === 400, `got ${badList.status}`);
}

console.log('\n== the network name cannot carry markup past either writer');
{
  const PAYLOAD = '<img src=x onerror=alert(1)>';
  const env = club();
  const cookie = addSession(env, 'patrick');

  const added = await postShow(env, cookie, { title: 'Severance', list: 'watching', network: PAYLOAD });
  check('the add path refuses markup', added.status === 400, `got ${added.status}`);
  check('and stores nothing',
    env._db.prepare('SELECT COUNT(*) AS n FROM shows').get().n === 0);

  // Each character the renderer escapes is refused on its own, so the guard
  // can't be walked around with a single quote or a bare ampersand.
  for (const ch of ['<', '>', '"', "'", '&']) {
    const r = await postShow(env, cookie, { title: `Show ${ch}`, list: 'watching', network: `Netflix${ch}` });
    check(`the add path refuses ${JSON.stringify(ch)}`, r.status === 400, `got ${r.status}`);
  }

  const ok = await postShow(env, cookie, { title: 'Severance', list: 'watching', network: 'Apple TV+' });
  check('an ordinary network still saves', ok.status === 201, `got ${ok.status}`);
  const id = Number(env._db.prepare('SELECT MAX(id) AS id FROM shows').get().id);

  const edited = await putShow(env, cookie, id, { title: 'Severance', list: 'watching', network: PAYLOAD });
  check('the edit path refuses markup too', edited.status === 400, `got ${edited.status}`);
  check('the stored network is unchanged',
    !String(rowById(env, id).network || '').includes('<'));

  // The length limit, on both writers: 60 is stored, 61 is not.
  const longest = 'N'.repeat(60);
  const longAdd = await postShow(env, cookie, { title: 'Dark', list: 'watching', network: longest + 'N' });
  check('the add path refuses a 61 character name', longAdd.status === 400, `got ${longAdd.status}`);
  const longEdit = await putShow(env, cookie, id, { network: longest + 'N' });
  check('the edit path refuses it too', longEdit.status === 400, `got ${longEdit.status}`);
  const padded = await postShow(env, cookie, { title: 'Dark', list: 'watching', network: 'N' + ' '.repeat(100) });
  check('padding counts toward the limit', padded.status === 400, `got ${padded.status}`);
  const listName = await postShow(env, cookie, { title: 'Dark', list: 'watching', network: ['Netflix'] });
  check('a name that is not text is refused', listName.status === 400, `got ${listName.status}`);
  const atLimit = await postShow(env, cookie, { title: 'Dark', list: 'watching', network: longest });
  check('a 60 character name saves', atLimit.status === 201 && (await atLimit.json()).show.network === longest, `got ${atLimit.status}`);

  // Absent means "leave it alone" on this handler, and that must not be read
  // as an empty string running into the guard.
  const untouched = await putShow(env, cookie, id, { title: 'Severance Season 2', list: 'watching' });
  check('an edit that omits network still saves', untouched.status === 200, `got ${untouched.status}`);
}

console.log('\n== show fields are validated on add');
{
  const env = club();
  const cookie = addSession(env, 'patrick');
  const count = () => env._db.prepare('SELECT COUNT(*) AS n FROM shows').get().n;
  const base = { title: 'Severance', list: 'watching' };
  for (const [name, extra] of [
    ['an unknown list', { list: 'nowhere' }],
    ['a list that is not text', { list: ['watching'] }],
    ['a movie flag that is a word', { movie: 'yes' }],
    ['a movie flag out of range', { movie: 2 }],
    ['a movie flag that is an object', { movie: {} }],
    ['a full_series flag that is a word', { full_series: 'x' }],
    ['a tmdb_id that is a word', { tmdb_id: 'abc', tmdb_type: 'tv' }],
    ['a fractional tmdb_id', { tmdb_id: 1.5, tmdb_type: 'tv' }],
  ]) {
    const r = await postShow(env, cookie, { ...base, ...extra });
    check(`${name} is 400`, r.status === 400, `got ${r.status}`);
  }
  check('and nothing was stored', count() === 0, `${count()} rows`);

  // Every form a client sends, or could harmlessly send, lands as 0 or 1.
  let n = 0;
  for (const [sent, want] of [
    [1, 1], [0, 0], [true, 1], [false, 0], ['1', 1], ['0', 0], ['true', 1], ['false', 0],
    [null, 0], ['', 0], [undefined, 0],
  ]) {
    const r = await postShow(env, cookie, { title: `Flag Case ${++n}`, list: 'next', movie: sent, full_series: sent });
    const { show } = await r.json();
    check(`${JSON.stringify(sent) ?? 'an absent flag'} is stored as ${want}`,
      r.status === 201 && show.movie === want && show.full_series === want,
      `${r.status} ${JSON.stringify(show && [show.movie, show.full_series])}`);
  }

  for (const list of ['watching', 'waiting', 'recommending', 'next']) {
    const r = await postShow(env, cookie, { title: `On ${list}`, list });
    check(`the ${list} list still works`, r.status === 201, `got ${r.status}`);
  }
  const id = tmdbIdFor('Text Id', 'tv');
  const r = await postShow(env, cookie, { title: 'Text Id', list: 'next', tmdb_id: String(id), tmdb_type: 'tv' });
  check('a tmdb_id sent as digits is read as a number', r.status === 201 && (await r.json()).show.tmdb_id === id);
  const none = await postShow(env, cookie, { title: 'No Id', list: 'next', tmdb_id: null, tmdb_type: null });
  check('a null tmdb_id means no pick', none.status === 201, `got ${none.status}`);
}

console.log('\n== show fields are validated on edit');
{
  const env = club();
  const cookie = addSession(env, 'patrick');
  const id = (await (await postShow(env, cookie, { title: 'Severance', list: 'watching' })).json()).show.id;
  for (const [name, body] of [
    ['a movie flag that is a word', { movie: 'yes' }],
    ['a full_series flag that is a word', { full_series: 'x' }],
    ['an archived flag that is a word', { archived: 'x' }],
    ['a null list', { list: null }],
    ['a memo save carrying a bad flag', { notes: 'n', movie: 'x' }],
  ]) {
    const r = await putShow(env, cookie, id, body);
    check(`${name} is 400`, r.status === 400, `got ${r.status}`);
  }
  const r = await putShow(env, cookie, id, { full_series: true, archived: true });
  const saved = rowById(env, id);
  check('booleans are stored as integers', r.status === 200 && saved.full_series === 1 && saved.archived === 1,
    JSON.stringify([r.status, saved.full_series, saved.archived]));

  // An edit that doesn't mention a flag writes back an integer whatever the
  // row held, so archiving and restoring keep working on it.
  env._db.prepare("UPDATE shows SET movie = 'x', full_series = 'x' WHERE id = ?").run(id);
  const restored = await putShow(env, cookie, id, { archived: 0, list: 'next' });
  const after = rowById(env, id);
  check('an edit leaves integers behind', restored.status === 200 && after.movie === 0 && after.full_series === 0 && after.archived === 0,
    JSON.stringify([restored.status, after.movie, after.full_series, after.archived]));
}

console.log('\n== a Watching With copy carries validated fields');
{
  const env = club();
  addMember(env, 'quinn', 'Quinn Rosa');
  env._db.prepare("INSERT INTO groups (name, creator_slug) VALUES ('Household', 'patrick')").run();
  const gid = env._db.prepare('SELECT MAX(id) AS id FROM groups').get().id;
  env._db.prepare("INSERT INTO group_members (group_id, member_slug) VALUES (?, 'patrick'), (?, 'quinn')").run(gid, gid);
  const cookie = addSession(env, 'patrick');
  const copies = () => env._db.prepare("SELECT * FROM shows WHERE member_slug = 'quinn' ORDER BY id").all();

  await postShow(env, cookie, { title: 'Severance', list: 'nowhere', movie: 'yes', watcher_slugs: ['quinn'] });
  check('a refused add makes no copy', copies().length === 0);

  const r = await postShow(env, cookie, { title: 'Severance', list: 'watching', movie: false, full_series: true, watcher_slugs: ['quinn'] });
  const [copy] = copies();
  check('an accepted add makes one with integers', r.status === 201 && copy?.list === 'watching' && copy.movie === 0 && copy.full_series === 1,
    JSON.stringify(copy && [copy.list, copy.movie, copy.full_series]));

  const second = (await (await postShow(env, cookie, { title: 'Dark', list: 'next' })).json()).show.id;
  env._db.prepare("UPDATE shows SET movie = 'x', full_series = 'x' WHERE id = ?").run(second);
  await putShow(env, cookie, second, { watching_with: '', watcher_slugs: ['quinn'] });
  const last = copies().at(-1);
  check('a copy of an older row gets integers too', copies().length === 2 && last.movie === 0 && last.full_series === 0,
    JSON.stringify(last && [last.movie, last.full_series]));
}

console.log('\n== a URL one member pasted is never pushed onto anyone else');
{
  const env = club();
  // Patrick pasted it; safeNetworkUrl is happy (https, no funny characters),
  // but the host is not Netflix and never came from a provider.
  const mine = addLinkedShow(env, {
    slug: 'patrick', title: 'Severance', network: 'Netflix', url: 'https://evil.example/watch/severance',
  });
  const theirs = addLinkedShow(env, {
    slug: 'stacy', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/search?q=Severance',
  });

  const res = await syncUrls(env);
  const body = await res.json();
  check('the foreign host is refused', body.synced === 0, `synced ${body.synced}`);
  check('and counted rather than swallowed', body.skipped >= 1, `skipped ${body.skipped}`);
  check("the other member's row still has its placeholder",
    rowById(env, theirs).network_url.includes('/search'));
  check("the pasted URL stays on the row that has it",
    rowById(env, mine).network_url === 'https://evil.example/watch/severance');
}

console.log('\n== a real provider link still propagates');
{
  const env = club();
  addLinkedShow(env, {
    slug: 'patrick', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/title/81244942',
  });
  const theirs = addLinkedShow(env, {
    slug: 'stacy', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/search?q=Severance',
  });

  const body = await (await syncUrls(env)).json();
  check('the provider link is propagated', body.synced === 1, `synced ${body.synced}`);
  check('and lands on the placeholder row',
    rowById(env, theirs).network_url === 'https://www.netflix.com/title/81244942');
}

console.log('\n== propagation stops at a copy pinned to a different show');
{
  const env = club();
  // Two shows sharing one title — a remake next to the original it remade.
  // The donor is pinned; the row that names a different tmdb_id is not its
  // copy, and its Watch button must not be rewritten to stream the wrong one.
  const donor = addLinkedShow(env, {
    slug: 'patrick', title: 'The Office', network: 'Peacock', url: 'https://www.peacocktv.com/watch/asset/us-office',
  });
  env._db.prepare('UPDATE shows SET tmdb_id = 2316 WHERE id = ?').run(donor);
  const other = addLinkedShow(env, {
    slug: 'stacy', title: 'The Office', network: 'Peacock', url: 'https://www.peacocktv.com/search?q=The+Office',
  });
  env._db.prepare('UPDATE shows SET tmdb_id = 2996 WHERE id = ?').run(other);

  await syncUrls(env);
  check('a differently-pinned copy keeps its own URL',
    rowById(env, other).network_url.includes('/search'));
}


// ---- security audit run-2 ----
//
// The add path used to borrow the service and Watch link from any other
// member's copy of the same entry ("goodCopy"), and the Watching With copy
// carried the namer's own link onto the named member's row. Both made one
// member's pasted link land on someone else's row without any provider
// vouching for it. Now neither copies a link: a row with no link of its own
// gets its service's search placeholder.

console.log("\n== an add never inherits another member's link or service");
{
  const env = club();
  const cookie = addSession(env, 'patrick');
  // Stacy's copy of the same entry carries a link she pasted — a real-looking
  // Netflix URL, which is what made the old donor query pick it.
  const theirs = addLinkedShow(env, {
    slug: 'stacy', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/title/81244942',
  });
  env._db.prepare("UPDATE shows SET tmdb_id = ?, tmdb_type = 'tv' WHERE id = ?").run(tmdbIdFor('Severance', 'tv'), theirs);

  const res = await postShow(env, cookie, { title: 'Severance', list: 'watching', network: 'Hulu' });
  check('the add succeeds', res.status === 201, `got ${res.status}`);
  const mine = env._db.prepare("SELECT network, network_url FROM shows WHERE member_slug = 'patrick'").get();
  check("the member's own pick of service stands", mine.network === 'Hulu', `got ${mine.network}`);
  check("Stacy's link is not copied onto the new row", !String(mine.network_url || '').includes('netflix.com'), `got ${mine.network_url}`);
  check('the row gets the search placeholder for its service',
    String(mine.network_url || '').includes('hulu.com') && /\/search|[?&]q=/.test(mine.network_url), `got ${mine.network_url}`);

  const env2 = club();
  const c2 = addSession(env2, 'patrick');
  const t2 = addLinkedShow(env2, {
    slug: 'stacy', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/title/81244942',
  });
  env2._db.prepare("UPDATE shows SET tmdb_id = ?, tmdb_type = 'tv' WHERE id = ?").run(tmdbIdFor('Severance', 'tv'), t2);
  await postShow(env2, c2, { title: 'Severance', list: 'watching' });
  const bare = env2._db.prepare("SELECT network, network_url FROM shows WHERE member_slug = 'patrick'").get();
  check("with no service picked, Stacy's service isn't borrowed either", bare.network !== 'Netflix', `got ${bare.network}`);
  check("and neither is her link", !String(bare.network_url || '').includes('netflix.com/title'), `got ${bare.network_url}`);
}

console.log("\n== a Watching With copy gets a placeholder, not the namer's link");
{
  const env = club();
  addMember(env, 'quinn', 'Quinn Rosa');
  env._db.prepare("INSERT INTO groups (name, creator_slug) VALUES ('Household', 'patrick')").run();
  const gid = env._db.prepare('SELECT MAX(id) AS id FROM groups').get().id;
  env._db.prepare("INSERT INTO group_members (group_id, member_slug) VALUES (?, 'patrick'), (?, 'quinn')").run(gid, gid);
  const cookie = addSession(env, 'patrick');
  const src = addLinkedShow(env, {
    slug: 'patrick', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/title/81244942',
  });
  env._db.prepare("UPDATE shows SET tmdb_id = ?, tmdb_type = 'tv' WHERE id = ?").run(tmdbIdFor('Severance', 'tv'), src);

  const res = await putShow(env, cookie, src, { watcher_slugs: ['quinn'] });
  check('naming a group-mate saves', res.status === 200, `got ${res.status}`);
  const copy = env._db.prepare("SELECT network, network_url FROM shows WHERE member_slug = 'quinn'").get();
  check("the named member gets a copy", !!copy);
  check('on the same service', copy && copy.network === 'Netflix', `got ${copy && copy.network}`);
  check("without the namer's pasted link", copy && !String(copy.network_url || '').includes('/title/81244942'), `got ${copy && copy.network_url}`);
  check('carrying the search placeholder instead', copy && String(copy.network_url || '').includes('netflix.com/search'), `got ${copy && copy.network_url}`);
}

console.log('\n== a logged-out show card does not say whose list it is on');
{
  const env = club();
  const id = addLinkedShow(env, {
    slug: 'patrick', title: 'Severance', network: 'Netflix', url: 'https://www.netflix.com/title/81244942',
  });
  env._db.prepare("UPDATE shows SET tmdb_id = 95396, tmdb_type = 'tv' WHERE id = ?").run(id);
  env._db.prepare("INSERT INTO show_ratings (tmdb_id, tmdb_type, season_number, member_slug, rating) VALUES (95396, 'tv', 0, 'patrick', 9)").run();
  const get = (cookie) => showApi.onRequestGet(ctx(env, req(`/api/shows/${id}`, { cookie }), { id: String(id) }));

  const anon = await (await get(null)).json();
  check('logged out: no owner rating', anon.ratings && anon.ratings.owner === null, JSON.stringify(anon.ratings));
  check("logged out: no owner name", !anon.ratings || anon.ratings.ownerName === undefined);
  check('logged out: the member is not named anywhere', !JSON.stringify(anon).includes('Patrick') && !JSON.stringify(anon).includes('"patrick"'));
  check('logged out: the club average still shows', anon.ratings && anon.ratings.count >= 1, JSON.stringify(anon.ratings));

  const viewer = addSession(env, 'stacy');
  const seen = await (await get(viewer)).json();
  check("logged in: another member's copy still labels the owner's rating",
    seen.ratings && seen.ratings.owner === 9 && seen.ratings.ownerName === 'Patrick', JSON.stringify(seen.ratings));
}


console.log('\n== a stored URL cannot break out of the attribute the card puts it in');
{
  // public/show-renderer.js is a classic browser script (index.html and
  // groups.html load it with <script src>), so it runs here in a bare VM
  // context. safeUrl's result is interpolated into src="…" / href="…" and
  // assigned through innerHTML; a quote in poster_url or network_url used to
  // close the attribute and inject markup (security audit run-2).
  const sandboxCtx = createContext({ URL, console });
  runInContext(readFileSync(join(repoRoot, 'public', 'show-renderer.js'), 'utf8'), sandboxCtx);
  const { safeUrl } = sandboxCtx;
  const evil = 'https://image.tmdb.org/t/p/w500/x.jpg"><img src=x onerror=alert(1)>';
  const out = safeUrl(evil);
  check('a double quote is escaped', !out.includes('"') && out.includes('&quot;'), out);
  check('angle brackets are escaped', !out.includes('<') && !out.includes('>'), out);
  check("a single quote is escaped", !safeUrl("https://x.example/a'b").includes("'"));
  check('an ampersand in a query string is escaped once', safeUrl('https://x.example/?a=1&b=2') === 'https://x.example/?a=1&amp;b=2');
  check('an ordinary URL is otherwise unchanged', safeUrl('https://image.tmdb.org/t/p/w500/abc.jpg') === 'https://image.tmdb.org/t/p/w500/abc.jpg');
  check('a javascript: URL is still dropped', safeUrl('javascript:alert(1)') === '');
  check('and so is junk', safeUrl('not a url') === '' && safeUrl(null) === '');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
