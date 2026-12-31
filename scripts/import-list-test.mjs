// End-to-end tests for the paste-a-list import, driven through the real
// handlers against a real SQLite database.
//
//   node scripts/import-list-test.mjs
//
// The import is the one place where a model's output turns into rows in a
// member's library, so the things worth pinning down are the boundaries
// around it rather than the extraction quality itself:
//
//   1. Claude never supplies a TMDB id — it supplies a title, and TMDB says
//      whether that title exists. A fake Claude below returns a hallucinated
//      tmdb_id and a hallucinated title; neither may reach the database.
//   2. Paging must not lose or duplicate titles, and a section heading must
//      survive the seam between two slices — otherwise a long paste silently
//      reclassifies everything after the first chunk.
//   3. Commit re-validates. The items come back from the client, so a bad
//      list name, an off-domain poster, or a duplicate title must be caught
//      here and not written.
//   4. An import is bounded by its own daily ceiling, not by /api/shows's
//      50-a-day human-pace cap, and not by nothing at all.
//
// Same harness as scripts/auth-code-flow-test.mjs: the functions tree is
// copied to a temp directory with a `type: module` package.json so Node loads
// the .js files as the ES modules they are (the repo has no package.json on
// purpose — see CLAUDE.md), and schema.sql is loaded into node:sqlite behind a
// thin D1 shim, so the SQL under test is executed, not faked.

import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Stmt } from './lib/d1.mjs';
import { withLegacyShowColumns } from './lib/seed-titles.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'import-list-'));
cpSync(join(repoRoot, 'functions'), join(sandbox, 'functions'), { recursive: true });
writeFileSync(join(sandbox, 'package.json'), '{"type":"module"}');

const load = (p) => import(join(sandbox, 'functions', p));
const parse = await load('api/import/parse.js');
const commitApi = await load('api/import/commit.js');
const { signIdentity } = await load('_shared/import-identity.js');

// Most cases below commit ids that stand in for what parse resolved, so the
// harness signs them the way parse does. The identity cases send
// X-Test-Unsigned to commit exactly what a tampered client would.
const commit = {
  async onRequestPost(ctx) {
    const { request, env } = ctx;
    if (request.headers.get('X-Test-Unsigned')) return commitApi.onRequestPost(ctx);
    let body;
    try { body = await request.clone().json(); } catch { return commitApi.onRequestPost(ctx); }
    for (const it of Array.isArray(body?.items) ? body.items : []) {
      if (it && it.identity_sig === undefined && Number.isInteger(it.tmdb_id) && it.tmdb_type) {
        it.identity_sig = await signIdentity(env, { ...it, year: it.year ?? null });
      }
    }
    const signed = new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(body) });
    return commitApi.onRequestPost({ ...ctx, request: signed });
  },
};

const ORIGIN = 'https://showpicker.club';
const SESSION_ID = 'sess-test-1';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
}

// ---- D1 shim over node:sqlite ----

// ---- fake outbound world ----
//
// The fake Claude is deliberately a bad citizen: it returns a `tmdb_id` field
// the schema never asked for, and one title that TMDB will not know. Both are
// there so the tests can prove the pipeline ignores the first and handles the
// second. `claude.calls` records what each slice was asked, so the paging
// tests can assert the carried section actually arrived.
const claude = { calls: [], reply: null, status: 200 };
const tmdb = { calls: [], detailCalls: [], known: new Map() };

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  const jsonRes = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

  if (target.startsWith('https://api.anthropic.com/')) {
    const body = JSON.parse(init.body || '{}');
    claude.calls.push({
      system: body.system?.[0]?.text ?? '',
      user: body.messages?.[0]?.content ?? '',
      model: body.model,
      schema: body.output_config?.format?.schema,
    });
    if (claude.status !== 200) return jsonRes({ error: { message: 'boom' } }, claude.status);
    const payload = typeof claude.reply === 'function'
      ? claude.reply(claude.calls[claude.calls.length - 1])
      : claude.reply;
    return jsonRes({
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      stop_reason: 'end_turn',
    });
  }

  // A by-id detail fetch: commit confirms an id the client sent without a
  // signature from parse (an older app build) against TMDB itself.
  const detail = target.match(/^https:\/\/api\.themoviedb\.org\/3\/(tv|movie)\/(\d+)(?:\?|$)/);
  if (detail) {
    const [, type, id] = detail;
    tmdb.detailCalls.push({ type, id: Number(id) });
    const hit = [...tmdb.known.values()].find((k) => k.type === type && k.id === Number(id));
    if (!hit) return jsonRes({ success: false, status_code: 34 }, 404);
    return jsonRes({
      id: hit.id,
      [type === 'movie' ? 'title' : 'name']: hit.title,
      [type === 'movie' ? 'release_date' : 'first_air_date']: hit.date || '2020-01-01',
      poster_path: '/abc.jpg',
      genres: [{ id: 18, name: 'Drama' }],
    });
  }
  if (target.startsWith('https://api.themoviedb.org/3/person/')) return jsonRes({}, 404);

  if (target.startsWith('https://api.themoviedb.org/')) {
    const q = decodeURIComponent(new URL(target).searchParams.get('query') || '');
    const type = target.includes('/search/movie') ? 'movie' : 'tv';
    tmdb.calls.push({ q, type });
    const hit = tmdb.known.get(q.toLowerCase());
    if (!hit || hit.type !== type) return jsonRes({ results: [] });
    return jsonRes({
      results: [{
        id: hit.id,
        [type === 'movie' ? 'title' : 'name']: hit.title,
        [type === 'movie' ? 'release_date' : 'first_air_date']: hit.date || '2020-01-01',
        poster_path: '/abc.jpg',
      }],
    });
  }

  if (target.startsWith('https://api.resend.com/')) {
    resend.push(JSON.parse(init.body || '{}'));
    return jsonRes({ id: 'email-1' });
  }

  throw new Error(`unexpected outbound fetch: ${target}`);
};
const resend = [];

// ---- fixtures ----

function makeEnv(extra = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(repoRoot, 'schema.sql'), 'utf8'));
  withLegacyShowColumns(db);
  claude.calls.length = 0;
  claude.status = 200;
  claude.reply = { items: [], trailing_section: '' };
  tmdb.calls.length = 0;
  tmdb.detailCalls.length = 0;
  tmdb.known = new Map();

  db.prepare('INSERT INTO members (slug, name, first_name, is_admin, disabled) VALUES (?, ?, ?, 0, 0)')
    .run('patrick', 'Patrick Turner', 'Patrick');
  db.prepare(
    "INSERT INTO sessions (id, email, member_slug, expires_at) VALUES (?, ?, ?, datetime('now', '+30 day'))"
  ).run(SESSION_ID, 'patrick@example.com', 'patrick');

  return {
    DB: {
      prepare: (sql) => new Stmt(db, sql),
      batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
    },
    ANTHROPIC_API_KEY: 'test-key',
    TMDB_TOKEN: 'test-token',
    CRON_SECRET: 'test-cron',
    _db: db,
    ...extra,
  };
}

function knowTitle(title, id, type = 'tv', date = '2022-01-01', canonical = null) {
  tmdb.known.set(title.toLowerCase(), { id, type, date, title: canonical || title });
}

function post(path, body, { session = SESSION_ID, unsigned = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (session) headers.Cookie = `session=${session}`;
  if (unsigned) headers['X-Test-Unsigned'] = '1';
  return new Request(ORIGIN + path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
}

const context = (env, request) => ({ env, request, waitUntil: () => {} });
// Rows as members read them: the poster lives on the shared row now.
const shows = (env) => env._db.prepare('SELECT * FROM shows_v ORDER BY id').all();

function item(over = {}) {
  return {
    title: 'Severance', year: '', list: 'watching', notes: '', network: '',
    recommended_by: '', watching_with: '', movie: false, ...over,
  };
}

// ---- scenarios ----

console.log('\n== a session is required on both halves');
{
  const env = makeEnv();
  const p = await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severance' }, { session: null })));
  check('parse refuses a logged-out caller', p.status === 401, `got ${p.status}`);
  const c = await commit.onRequestPost(context(env, post('/api/import/commit', { items: [] }, { session: null })));
  check('commit refuses a logged-out caller', c.status === 401, `got ${c.status}`);
  check('and Claude was never called', claude.calls.length === 0);
}

console.log('\n== TMDB decides what a title is, not Claude');
{
  const env = makeEnv();
  knowTitle('Severance', 95396, 'tv', '2022-02-18');
  // Claude returns a misspelling, a bogus id, and a show TMDB has never heard
  // of. Only the misspelling should be corrected; the id must be ignored and
  // the unknown title kept but flagged.
  claude.reply = {
    items: [
      { ...item({ title: 'Severence' }), tmdb_id: 999999999 },
      item({ title: 'A Show That Does Not Exist' }),
    ],
    trailing_section: '',
  };
  knowTitle('Severence', 95396, 'tv', '2022-02-18', 'Severance');

  const res = await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severence\nA Show That Does Not Exist' })));
  const out = await res.json();
  check('parse succeeds', res.status === 200, `got ${res.status}`);
  check('the misspelling is corrected to TMDB spelling', out.items[0].title === 'Severance', out.items[0]?.title);
  check('what the member typed is preserved', out.items[0].raw_title === 'Severence');
  check('the id comes from TMDB, not from Claude', out.items[0].tmdb_id === 95396, String(out.items[0]?.tmdb_id));
  check('the year comes from TMDB', out.items[0].year === 2022, String(out.items[0]?.year));
  check('an unknown title is kept, not dropped', out.items.length === 2);
  check('and is flagged as unmatched', out.items[1].matched === false && out.items[1].tmdb_id === null);
  check('parse writes nothing', shows(env).length === 0);
}

console.log('\n== a hallucinated id cannot reach the database');
{
  const env = makeEnv();
  knowTitle('The Bear', 136315, 'tv', '2022-06-23');
  // Straight from a tampered-with (or model-poisoned) client payload, with no
  // signature from parse: commit has to ask TMDB about every id itself.
  const res = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [
      { title: 'Severance', list: 'watching', tmdb_id: 'not-a-number' },
      { title: 'Breaking News', list: 'watching', tmdb_id: 999999, tmdb_type: 'tv' },
      { title: 'The Bear', list: 'watching', tmdb_id: 136315, tmdb_type: 'tv', poster_url: 'https://evil.example/x.jpg' },
    ],
  }, { unsigned: true })));
  check('commit still succeeds', res.status === 200, `got ${res.status}`);
  const body = await res.json();
  // Every show is a TMDB entry, so an item without a real id isn't added: it
  // comes back by name for the member to add by hand.
  check('the item with no real id is not added', !shows(env).some((r) => r.title === 'Severance'));
  check('a well-formed id TMDB does not serve is not added either', !shows(env).some((r) => r.tmdb_id === 999999));
  check('both come back as unmatched, by name',
    body.unmatched === 2 && body.unmatched_titles.includes('Severance') && body.unmatched_titles.includes('Breaking News'),
    JSON.stringify(body));
  check('the unsigned ids were looked up by id', tmdb.detailCalls.length === 2, JSON.stringify(tmdb.detailCalls));
  const row = shows(env).find((r) => r.tmdb_id === 136315);
  check('the one TMDB confirms is added', !!row);
  check('named and pictured by TMDB, never by the client',
    row && row.title === 'The Bear' && !String(row.poster_url || '').includes('evil.example'), String(row?.poster_url));
}

console.log('\n== an unsigned id cannot rename a title already in the club');
{
  const env = makeEnv();
  // A forged title riding a real id: the shared row's name must not take it.
  knowTitle('The Bear', 136315, 'tv', '2022-06-23');
  await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [{ title: '<img src=x onerror=alert(1)>', list: 'watching', tmdb_id: 136315, tmdb_type: 'tv' }],
  }, { unsigned: true })));
  check('the shared row is named by TMDB', shows(env)[0]?.title === 'The Bear', shows(env)[0]?.title);
}

console.log('\n== a signed parse result commits without a second lookup');
{
  const env = makeEnv();
  knowTitle('Severance', 95396, 'tv', '2022-02-18');
  claude.reply = { items: [{ title: 'Severance', year: '', list: 'watching', notes: '', network: '' }], trailing_section: '' };
  const parsed = await (await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severance' })))).json();
  const it = parsed.items[0];
  check('parse signs the identity it resolved', typeof it.identity_sig === 'string' && it.identity_sig.length > 20, JSON.stringify(it));
  tmdb.detailCalls.length = 0;
  const out = await (await commit.onRequestPost(context(env, post('/api/import/commit', { items: [it] })))).json();
  check('it is added', out.added === 1, JSON.stringify(out));
  check('with no by-id lookup', tmdb.detailCalls.length === 0, JSON.stringify(tmdb.detailCalls));

  // The same signature on a different id is just an unsigned row.
  const env2 = makeEnv();
  const forged = { ...it, tmdb_id: 1399, title: 'Not Severance' };
  const out2 = await (await commit.onRequestPost(context(env2, post('/api/import/commit', { items: [forged] }, { unsigned: true })))).json();
  check('a signature moved to another id does not verify', out2.added === 0 && tmdb.detailCalls.length === 1, JSON.stringify(out2));
}

console.log('\n== the four lists are the only lists');
{
  const env = makeEnv();
  knowTitle('Severance', 95396, 'tv', '2022-02-18');
  const res = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [
      { title: 'Severance', list: 'watching', tmdb_id: 95396, tmdb_type: 'tv' },
      { title: 'The Bear', list: 'favourites', tmdb_id: 136315, tmdb_type: 'tv' },
      { title: 'Shrinking', list: 'DROP TABLE shows', tmdb_id: 136311, tmdb_type: 'tv' },
    ],
  })));
  const out = await res.json();
  check('only the valid list is added', out.added === 1, JSON.stringify(out));
  check('the invented lists are skipped', out.skipped === 2);
  check('and only one row exists', shows(env).length === 1);
  check('on the list it named', shows(env)[0].list === 'watching');
}

console.log('\n== a section heading survives the seam between slices');
{
  const env = makeEnv();
  // Two slices' worth of text. The heading is only in the first.
  const text = 'LOVED\n' + 'The Wire\n'.repeat(1) + 'x'.repeat(12000) + '\nThe Bear\n';
  // Stands in for the model: extract whichever title is actually in this
  // slice, and report the heading it was told about (or found).
  let sawCarriedHeading = false;
  claude.reply = (call) => {
    const first = call.user.includes('This is the start of the list.');
    if (!first && call.user.includes('LOVED')) sawCarriedHeading = true;
    const found = ['The Wire', 'The Bear'].filter(t => call.user.includes(t) && !(first && t === 'The Bear'));
    return {
      items: found.map(title => item({ title, list: 'recommending' })),
      trailing_section: 'LOVED',
    };
  };
  knowTitle('The Wire', 1438);
  knowTitle('The Bear', 136315);

  // Drive it exactly the way the client does: page until the cursor comes
  // back null. Asserting a fixed number of slices would just pin the test to
  // whatever CHUNK_CHARS happens to be.
  const collected = [];
  const boundaries = [];
  let cursor = 0, section = '', slices = 0;
  while (cursor !== null && slices < 20) {
    const res = await parse.onRequestPost(context(env, post('/api/import/parse', { text, cursor, section })));
    const page = await res.json();
    collected.push(...page.items);
    if (page.next_cursor !== null) boundaries.push(page.next_cursor);
    cursor = page.next_cursor;
    section = page.section;
    slices++;
  }

  check('paging terminates', cursor === null, `stopped after ${slices} slices`);
  check('it took more than one slice', slices > 1, String(slices));
  check('the carried heading reaches every later slice', sawCarriedHeading);
  check('every slice cut on a line break', boundaries.every(b => text[b - 1] === '\n'));
  check('both titles came through, once each', collected.length === 2, JSON.stringify(collected.map(i => i.title)));
  check('and both landed on Loved', collected.every(i => i.list === 'recommending'));
  check('the last slice still reports the section', section === 'LOVED');
}

console.log('\n== the personal fields survive the round trip');
{
  const env = makeEnv();
  knowTitle('Slow Horses', 95480);
  claude.reply = {
    items: [item({
      title: 'Slow Horses', list: 'waiting', notes: 's4 in september',
      network: 'apple tv plus', recommended_by: 'Quinn', watching_with: 'Rosa',
    })],
    trailing_section: '',
  };
  const parsed = await (await parse.onRequestPost(
    context(env, post('/api/import/parse', { text: 'Slow Horses - s4 in september' })))).json();
  check('the network is canonicalised', parsed.items[0].network === 'Apple TV+', parsed.items[0]?.network);

  await commit.onRequestPost(context(env, post('/api/import/commit', { items: parsed.items })));
  const row = shows(env)[0];
  check('the note is stored', row.notes === 's4 in september', String(row.notes));
  check('who recommended it is stored', row.recommended_by === 'Quinn');
  check('who they watch it with is stored', row.watching_with === 'Rosa');
  check('the list is stored', row.list === 'waiting');
  check('a search-page URL is filled in', String(row.network_url).includes('tv.apple.com'), String(row.network_url));
  check('added_by is the member, as with a hand-add', row.added_by === 'patrick@example.com');
  check('updated_at is set — an import is member intent', !!row.updated_at);
}

console.log('\n== an over-long service name is dropped, and the show still imports');
{
  const env = makeEnv();
  await commit.onRequestPost(context(env, post('/api/import/commit', { items: [
    { title: 'Severance', list: 'watching', tmdb_id: 95396, tmdb_type: 'tv', network: 'N'.repeat(61) },
    { title: 'The Wire', list: 'watching', tmdb_id: 1438, tmdb_type: 'tv', network: 'N'.repeat(60) },
  ] })));
  const byId = new Map(env._db.prepare('SELECT tmdb_id, network FROM shows').all().map((r) => [r.tmdb_id, r]));
  check('61 characters is dropped', byId.has(95396) && byId.get(95396).network === null, String(byId.get(95396)?.network));
  check('60 characters is kept', byId.get(1438)?.network === 'N'.repeat(60), String(byId.get(1438)?.network));
}

console.log('\n== titles the member already has are skipped, not duplicated');
{
  const env = makeEnv();
  // Pinned to the entries the parse step resolves these titles to: every copy
  // is a TMDB entry, and a duplicate is the same entry.
  env._db.prepare(
    "INSERT INTO shows (title, list, member_slug, archived, tmdb_id, tmdb_type) VALUES ('Severance', 'watching', 'patrick', 0, 95396, 'tv')"
  ).run();
  env._db.prepare(
    "INSERT INTO shows (title, list, member_slug, archived, tmdb_id, tmdb_type) VALUES ('The Wire', 'recommending', 'patrick', 1, 1438, 'tv')"
  ).run();
  knowTitle('Severance', 95396);
  knowTitle('The Wire', 1438);
  claude.reply = {
    items: [item({ title: 'Severance' }), item({ title: 'The Wire' })],
    trailing_section: '',
  };

  const parsed = await (await parse.onRequestPost(
    context(env, post('/api/import/parse', { text: 'Severance\nThe Wire' })))).json();
  check('parse flags the active duplicate with its list', parsed.items[0].existing_list === 'watching');
  check('and flags the archived one as archived', parsed.items[1].existing_archived === true);

  const out = await (await commit.onRequestPost(
    context(env, post('/api/import/commit', { items: parsed.items })))).json();
  check('commit adds neither', out.added === 0 && out.skipped === 2, JSON.stringify(out));
  check('and the library is unchanged', shows(env).length === 2);
}

console.log('\n== one paste naming a title twice inserts it once');
{
  const env = makeEnv();
  const res = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [
      { title: 'Andor', list: 'watching', tmdb_id: 83867, tmdb_type: 'tv' },
      { title: 'andor', list: 'next', tmdb_id: 83867, tmdb_type: 'tv' },
    ],
  })));
  const out = await res.json();
  check('the second is skipped', out.added === 1 && out.skipped === 1, JSON.stringify(out));
  check('one row exists', shows(env).length === 1);
}

console.log('\n== an import has its own ceiling');
{
  const env = makeEnv();
  const insert = env._db.prepare(
    "INSERT INTO shows (title, list, member_slug, created_at) VALUES (?, 'watching', 'patrick', datetime('now'))"
  );
  // Above /api/shows's 50-a-day human-pace cap, below the import ceiling.
  for (let i = 0; i < 120; i++) insert.run(`Filler ${i}`);

  const ok = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [{ title: 'Severance', list: 'watching', tmdb_id: 95396, tmdb_type: 'tv' }],
  })));
  check('an import is not blocked by the hand-add cap', ok.status === 200, `got ${ok.status}`);

  for (let i = 0; i < 180; i++) insert.run(`More ${i}`);
  const capped = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [{ title: 'The Bear', list: 'watching', tmdb_id: 136315, tmdb_type: 'tv' }],
  })));
  check('but it is bounded', capped.status === 429, `got ${capped.status}`);

  const huge = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: Array.from({ length: 201 }, (_, i) => ({ title: `Bulk ${i}`, list: 'next' })),
  })));
  check('and one call cannot post an unbounded batch', huge.status === 400, `got ${huge.status}`);
}

console.log('\n== titles that didn\'t match are emailed to the member, once');
{
  // Every show is a TMDB entry, so an import's unmatched titles aren't added.
  // The app's last commit call carries the ones it left out at review; the
  // member gets one friendly note listing them, at their own address.
  const env = makeEnv({ RESEND_API_KEY: 'test-resend' });
  env._db.prepare("INSERT INTO member_emails (email, member_slug, is_primary) VALUES ('patrick@example.com', 'patrick', 1)").run();
  resend.length = 0;
  const commitWith = async (body) => (await commit.onRequestPost(context(env, post('/api/import/commit', body)))).json();

  const mid = await commitWith({ items: [{ title: 'Severance', list: 'watching', tmdb_id: 95396, tmdb_type: 'tv' }] });
  check('a call that isn\'t the last sends nothing', mid.emailed === false && resend.length === 0, JSON.stringify(mid));

  const last = await commitWith({
    items: [{ title: 'The Bear', list: 'watching', tmdb_id: 136315, tmdb_type: 'tv' }],
    final: true, unmatched_titles: ['My Cousin\'s Home Video', '<script>x</script>'], added_before: 1,
  });
  check('the last call emails the member', last.emailed === true && resend.length === 1, JSON.stringify(last));
  const mail = resend[0] || {};
  check('to their own address, with replies to Patrick', JSON.stringify(mail.to) === '["patrick@example.com"]' && mail.reply_to === 'patrick@patrickturner.net');
  check('naming every unmatched title and the count added', /My Cousin's Home Video/.test(mail.text) && /We added 2 shows/.test(mail.text), mail.text);
  check('with titles escaped in the HTML', mail.html.includes('&lt;script&gt;') && !mail.html.includes('<script>'));
  check('and a thank-you', /Thanks for importing/.test(mail.html));

  const empty = await commitWith({ items: [], final: true, unmatched_titles: ['Nothing Matched'] });
  check('an import where nothing matched still gets its note', empty.emailed === true && resend.length === 2);

  const none = await commitWith({ items: [], final: true, unmatched_titles: [] });
  check('nothing unmatched, no email', none.emailed === false && resend.length === 2);

  for (let i = 0; i < 5; i++) await commitWith({ items: [], final: true, unmatched_titles: ['Again'] });
  check('capped at five a day', resend.length === 5, `sent ${resend.length}`);
}

console.log('\n== an older app that sends no `final` still gets one note');
{
  // iOS 1.6 predates the email: it sends unmatched rows to commit (labelled
  // "will be added as typed") in 100-row batches and never says final. The
  // server sets them aside, so it sends the note itself: one per import, not
  // one per batch, with the import's whole count.
  // The quiet period ends only when the test says so: each full batch's
  // timer is held here until elapse(), so how long the runner takes between
  // batches can't let an earlier batch's timer fire mid-import.
  const timers = [];
  const elapse = () => { while (timers.length) timers.shift()(); };
  const env = makeEnv({ RESEND_API_KEY: 'test-resend', IMPORT_QUIET_WAIT: () => new Promise((r) => timers.push(r)) });
  env._db.prepare("INSERT INTO member_emails (email, member_slug, is_primary) VALUES ('patrick@example.com', 'patrick', 1)").run();
  resend.length = 0;
  const pending = [];
  const legacy = async (items) => (await commit.onRequestPost({
    env, request: post('/api/import/commit', { items }), waitUntil: (p) => pending.push(p),
  })).json();
  const settle = async () => { while (pending.length) await pending.shift(); };
  let next = 900000;
  const matched = (n) => Array.from({ length: n }, () => ({ title: `Show ${next}`, list: 'watching', tmdb_id: next++, tmdb_type: 'tv' }));
  const batch = (n, title) => [...matched(n - 1), { title, list: 'watching' }];

  const one = await legacy([...matched(1), { title: 'Grandpa\'s Home Movies', list: 'watching' }]);
  check('a short import sets the unmatched row aside, as before', one.added === 1 && one.unmatched_titles[0] === 'Grandpa\'s Home Movies', JSON.stringify(one));
  check('and emails the member at once', one.emailed === true && resend.length === 1 && /Grandpa's Home Movies/.test(resend[0].text) && /We added 1 show to/.test(resend[0].text), resend[0]?.text);

  const clean = await legacy(matched(1));
  check('an import with everything matched sends nothing', clean.emailed === false && resend.length === 1);

  resend.length = 0;
  const b1 = await legacy(batch(100, 'Lost Tape One'));
  const b2 = await legacy(batch(100, 'Lost Tape Two'));
  const b3 = await legacy(batch(30, 'Lost Tape Three'));
  check('each full batch started a quiet-period timer', timers.length === 2, `timers ${timers.length}`);
  elapse();
  await settle();
  check('a three-batch import waits for its short last batch', b1.emailed === false && b2.emailed === false && b3.emailed === true, JSON.stringify([b1.emailed, b2.emailed, b3.emailed]));
  check('and sends exactly one note', resend.length === 1, `sent ${resend.length}`);
  check('listing every batch\'s unmatched title', ['One', 'Two', 'Three'].every((w) => resend[0]?.text.includes(`Lost Tape ${w}`)), resend[0]?.text);
  check('with the import\'s total, not the last batch\'s', /We added 227 shows/.test(resend[0]?.text), resend[0]?.text);
  check('and leaves nothing held', env._db.prepare('SELECT COUNT(*) AS n FROM import_pending').get().n === 0);

  resend.length = 0;
  env._db.prepare('DELETE FROM shows').run();
  const exact = await legacy(batch(100, 'Exactly A Hundred'));
  check('an import of exactly 100 sends nothing yet', exact.emailed === false && resend.length === 0);
  await Promise.resolve();
  check('nor before its quiet period ends', resend.length === 0 && timers.length === 1, `sent ${resend.length}, timers ${timers.length}`);
  elapse();
  await settle();
  check('and sends its note once the quiet period passes', resend.length === 1 && /Exactly A Hundred/.test(resend[0].text) && /We added 99 shows/.test(resend[0].text), resend[0]?.text);

  const current = await commit.onRequestPost(context(env, post('/api/import/commit', {
    items: [{ title: 'Mystery Thing', list: 'watching' }], final: false,
  })));
  check('a current app\'s non-final call still waits for its last call', (await current.json()).emailed === false && resend.length === 1);
}

console.log('\n== a Claude outage surfaces instead of looking like an empty list');
{
  const env = makeEnv();
  claude.status = 500;
  const res = await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severance' })));
  check('the failure is reported', res.status === 502, `got ${res.status}`);
  const out = await res.json();
  check('with a reason, not a silent success', out.error === 'parse_failed', JSON.stringify(out));
}

console.log('\n== an unconfigured deployment says so');
{
  const env = makeEnv();
  delete env.ANTHROPIC_API_KEY;
  const res = await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severance' })));
  check('parse refuses cleanly without a key', res.status === 503, `got ${res.status}`);
}

console.log('\n== the request Claude receives is the one we intend');
{
  const env = makeEnv();
  knowTitle('Severance', 95396);
  claude.reply = { items: [item()], trailing_section: '' };
  await parse.onRequestPost(context(env, post('/api/import/parse', { text: 'Severance' })));
  const call = claude.calls[0];
  check('the schema pins the four lists', JSON.stringify(call.schema).includes('"recommending"'));
  check('the schema forbids extra fields', JSON.stringify(call.schema).includes('"additionalProperties":false'));
  check('the model is pinned', call.model === 'claude-opus-5', call.model);
  check('the paste is what it is asked about', call.user.includes('Severance'));
  check('one TMDB search per extracted title', tmdb.calls.length === 1, String(tmdb.calls.length));
}

// The fallback is the only thing deciding where an unheaded paste lands, and
// Watching feeds the calendar — so a watchlist pasted from Next Up landing on
// Watching would push forty unwatched titles into a subscribed feed. These pin
// the contract in both directions: the caller's choice reaches Claude and the
// row builder, junk never does, and a heading still beats both.
console.log('\n== the default list follows the door the member came in by');
{
  const env = makeEnv();
  claude.reply = { items: [], trailing_section: '' };
  await parse.onRequestPost(context(env, post('/api/import/parse', {
    text: 'Severance', default_list: 'next',
  })));
  check('the caller\'s fallback reaches Claude', claude.calls[0].user.includes('Fallback list for titles the text does not place: next'),
        claude.calls[0].user);

  const env2 = makeEnv();
  claude.reply = { items: [], trailing_section: '' };
  await parse.onRequestPost(context(env2, post('/api/import/parse', { text: 'Severance' })));
  check('an omitted fallback is still Watching', claude.calls[0].user.includes('place: watching'),
        claude.calls[0].user);

  // The system prompt is cached ephemeral and must stay byte-identical across
  // every slice of every import — which is exactly why the fallback rides in
  // the user turn. A four-way interpolation here would quietly cost a cache
  // entry per list and break the claim in ARCHITECTURE.md.
  const env3 = makeEnv();
  claude.reply = { items: [], trailing_section: '' };
  await parse.onRequestPost(context(env3, post('/api/import/parse', { text: 'A', default_list: 'next' })));
  const withNext = claude.calls[0].system;
  const env4 = makeEnv();
  claude.reply = { items: [], trailing_section: '' };
  await parse.onRequestPost(context(env4, post('/api/import/parse', { text: 'A', default_list: 'recommending' })));
  check('the cached system prompt does not vary with it', withNext === claude.calls[0].system);
  check('and it names no single list as the default', !withNext.includes('use "watching"'));
}

console.log('\n== a junk default cannot steer the import');
{
  for (const bad of ['archived', 'WATCHING', '', 'next; drop table shows', 42, null]) {
    const env = makeEnv();
    knowTitle('Severance', 95396);
    // Claude echoing a bad list back is the other half of the same hole.
    claude.reply = { items: [item({ list: 'nonsense' })], trailing_section: '' };
    const res = await parse.onRequestPost(context(env, post('/api/import/parse', {
      text: 'Severance', default_list: bad,
    })));
    const out = await res.json();
    check(`${JSON.stringify(bad)} falls back to Watching`,
          out.default_list === 'watching' && out.items[0].list === 'watching',
          JSON.stringify({ d: out.default_list, l: out.items[0]?.list }));
  }
}

console.log('\n== a heading still beats the default');
{
  const env = makeEnv();
  knowTitle('Severance', 95396);
  knowTitle('The Bear', 136315);
  // What a well-behaved model does with a heading: places the title itself and
  // ignores the fallback. The fallback must not overwrite that.
  claude.reply = {
    items: [item({ title: 'Severance', list: 'recommending' }), item({ title: 'The Bear', list: 'next' })],
    trailing_section: '',
  };
  const res = await parse.onRequestPost(context(env, post('/api/import/parse', {
    text: 'Loved\nSeverance\n\nNext Up\nThe Bear', default_list: 'watching',
  })));
  const out = await res.json();
  check('a placed title keeps its list', out.items[0].list === 'recommending', out.items[0].list);
  check('and so does the second', out.items[1].list === 'next', out.items[1].list);
  check('the response reports the fallback that was applied', out.default_list === 'watching', out.default_list);
}

console.log('\n== an unplaced title lands on the caller\'s list, all the way to the row');
{
  const env = makeEnv();
  knowTitle('Severance', 95396);
  // A model that returns a list key outside the four — the row builder's own
  // fallback, which used to be hardcoded to Watching.
  claude.reply = { items: [item({ list: 'not-a-list' })], trailing_section: '' };
  const res = await parse.onRequestPost(context(env, post('/api/import/parse', {
    text: 'Severance', default_list: 'next',
  })));
  const out = await res.json();
  check('the row builder honours it too', out.items[0].list === 'next', out.items[0].list);

  const done = await commit.onRequestPost(context(env, post('/api/import/commit', { items: out.items })));
  check('and commit accepts the row', done.status === 200, `got ${done.status}`);
  const rows = shows(env);
  check('the show is on Next Up in the database', rows.length === 1 && rows[0].list === 'next',
        JSON.stringify(rows.map(r => r.list)));
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
