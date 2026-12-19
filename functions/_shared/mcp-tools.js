// The tools an AI app gets at /mcp, and how each one reaches the club.
//
// Every tool calls an existing /api handler, in process, with a request that
// carries the member's session (actingAs in _shared/auth.js). None of them
// re-implements a permission: owner-only memos stay owner-only, group reads
// stay group-scoped and the one cross-member write (Watching With) keeps the
// group-mate rule, because the code deciding those things is the same code
// the apps call. What this file adds is only what an AI needs on top:
// friendlier list names, compact results, and a few checks where a handler
// answers "success" for a row that isn't yours (archive, delete), which would
// otherwise tell the model something false.
//
// Deliberately absent (docs/INVARIANTS.md §27): joining a group by invite,
// renaming or deleting a group, household, account deletion, passkeys,
// import, and every operator tool. Account-shaped actions stay in the app,
// where a person is looking at them.
//
// The one admin power a connection can carry is the members:admin scope at
// the bottom of this file: an admin who ticked it can list members and add,
// rate and archive shows on anybody's lists. Those tools run the ordinary
// member tools as the target member, so every rule the app applies to that
// member's own edits still applies, and each change is written to
// admin_actions.

import * as showsApi from '../api/shows.js';
import * as showApi from '../api/shows/[id].js';
import * as actorsApi from '../api/shows/[id]/actors.js';
import * as moveApi from '../api/shows/[id]/move.js';
import * as archiveApi from '../api/shows/[id]/archive.js';
import * as ratingApi from '../api/shows/[id]/rating.js';
import * as reorderApi from '../api/shows/reorder.js';
import * as allShowsApi from '../api/shows/all.js';
import * as titleSearchApi from '../api/title-search.js';
import * as popularApi from '../api/popular.js';
import * as groupsApi from '../api/groups.js';
import * as groupApi from '../api/groups/[id].js';
import * as groupInviteApi from '../api/groups/[id]/invite.js';
import * as groupLeaveApi from '../api/groups/[id]/leave.js';
import * as groupTrendingApi from '../api/groups/[id]/trending.js';
import * as suggestionsApi from '../api/groups/[id]/suggestions.js';
import * as suggestionApi from '../api/groups/[id]/suggestions/[sid].js';
import * as membersApi from '../api/members.js';
import * as adminQueryApi from '../api/admin-query.js';
import * as enrichApi from '../api/enrich.js';
import { setWatchLink } from './watch-links.js';
import { fieldGuide, QUERY_FIELDS, GROUP_FIELDS, COLUMN_FIELDS, QUERY_OPS, MAX_GROUPS, MAX_ROWS } from './show-query.js';
import { actingAs } from './auth.js';
import { groupMates } from './watchers.js';
import { demoMemberSlug, isDemoMember } from './demo.js';

// Per member per UTC day. Only changes and TMDB-backed searches are capped:
// reads are D1-only and cost the operator nothing upstream, and a cap that
// counts them is what stopped bulk work (rating a hundred shows reads as well
// as writes). Both ceilings are set for that bulk work; the write ceiling is
// overridable with MCP_DAILY_WRITE_LIMIT. Searches keep their own ceiling
// because every one spends on the TMDB key. Adding a show carries the app's
// own 50-a-day cap on top (functions/api/shows.js).
export const DAILY_CAPS = { writes: 1000, searches: 1000 };

// The caps in force for this deployment. A missing, non-numeric or
// non-positive MCP_DAILY_WRITE_LIMIT falls back to the default rather than
// reading as zero, which would refuse every change.
export function dailyCaps(env) {
  const n = Number.parseInt(env && env.MCP_DAILY_WRITE_LIMIT, 10);
  return { ...DAILY_CAPS, writes: Number.isFinite(n) && n > 0 ? n : DAILY_CAPS.writes };
}

// The API's list keys predate the names members see. Tools speak the names.
export const LIST_TO_API = { watching: 'watching', awaiting: 'waiting', loved: 'recommending', next_up: 'next' };
const API_TO_LIST = Object.fromEntries(Object.entries(LIST_TO_API).map(([k, v]) => [v, k]));
const LIST_NAMES = Object.keys(LIST_TO_API);

export class ToolError extends Error {}

function apiList(name) {
  const key = LIST_TO_API[String(name || '').toLowerCase()] || (API_TO_LIST[name] ? name : null);
  if (!key) throw new ToolError(`Unknown list "${name}". Use one of: ${LIST_NAMES.join(', ')}.`);
  return key;
}

function intArg(args, name, { required = true } = {}) {
  const v = args[name];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`${name} is required.`);
    return undefined;
  }
  const n = Number(v);
  if (!Number.isInteger(n)) throw new ToolError(`${name} must be a whole number.`);
  return n;
}

function strArg(args, name, { required = false, max = 2000 } = {}) {
  const v = args[name];
  if (v === undefined || v === null) {
    if (required) throw new ToolError(`${name} is required.`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ToolError(`${name} must be text.`);
  const t = v.trim();
  if (required && !t) throw new ToolError(`${name} is required.`);
  return t.slice(0, max);
}

// Calls a handler as the member. Nothing leaves the Worker.
// adminScope marks the request for the admin paths a members:admin connection
// may reach (/api/admin-query, and /api/enrich's unmetered single-row refresh
// for admin_refresh_show); it is honoured only when the token actually holds
// that scope.
async function call(ctx, handler, { method = 'GET', path, query = {}, body, params = {}, adminScope = false }) {
  const url = new URL(path, ctx.origin);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const init = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined && method !== 'GET') init.body = JSON.stringify(body);
  const request = actingAs(new Request(url, init), ctx.session, {
    adminScope: adminScope && Array.isArray(ctx.scopes) && ctx.scopes.includes('members:admin'),
  });
  const res = await handler({ request, env: ctx.env, params, waitUntil: ctx.waitUntil, data: {} });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  return { status: res.status, data };
}

function failure(status, data, what = 'That') {
  const code = data && data.error;
  if (status === 404) return new ToolError(`${what} wasn't found, or isn't yours.`);
  if (status === 403) return new ToolError(typeof code === 'string' && code !== 'Forbidden' ? code : `You don't have access to ${what.toLowerCase()}.`);
  if (status === 429) return new ToolError('The app’s own daily limit for this action has been reached. Try again tomorrow.');
  if (code === 'creator_must_confirm') return new ToolError('You created this group. Ask the member whether to hand it to another member (call leave_group again with transfer_to set to their slug) or delete it for everyone (confirm_delete: true).');
  if (code === 'not_a_member') return new ToolError('transfer_to has to be the slug of someone already in the group. get_group lists them.');
  return new ToolError(typeof code === 'string' ? code : `Request failed (${status}).`);
}

async function ok(ctx, handler, opts, what) {
  const r = await call(ctx, handler, opts);
  if (r.status >= 400) throw failure(r.status, r.data, what);
  return r.data;
}

// A show's cast, top-billed first, through the same endpoint the apps call.
// The show itself no longer carries it: shows_v has no `actors` column (the
// cast is one shared list per TMDB entry, read through actors_v), so reading
// it off the show row gave every detail tool an empty cast. Best-effort, like
// the apps: no cast is an empty list, never an error.
async function castOf(ctx, showId) {
  const r = await call(ctx, actorsApi.onRequestGet, {
    path: `/api/shows/${showId}/actors`, params: { id: String(showId) },
  });
  return r.status < 400 && Array.isArray(r.data?.actors) ? r.data.actors : [];
}

// compactShow's detail shape, with the cast filled in.
async function detailShow(ctx, s) {
  return compactShow({ ...s, actors: await castOf(ctx, s.id) }, { detail: true });
}

function parseJsonArray(v) {
  if (Array.isArray(v)) return v;
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

// What a model needs about a row, without the artwork URLs and enrichment
// bookkeeping that make a full row several times longer.
function compactShow(s, { detail = false } = {}) {
  const out = {
    id: s.id,
    title: s.title,
    list: API_TO_LIST[s.list] || s.list || undefined,
    type: s.movie ? 'movie' : 'tv',
    network: s.network || undefined,
    release_year: s.release_year || undefined,
    genres: s.genres || undefined,
    club_rating: s.rating || undefined,
    your_rating: s.user_rating ?? undefined,
    seasons_released: s.seasons_released ?? undefined,
    next_episode_date: s.next_season_date || undefined,
    current_season: s.current_season ?? undefined,
    season_premiere_date: s.season_premiere_date || undefined,
    archived: s.archived ? true : undefined,
    // Present only on the member's own rows — the handler strips them
    // everywhere else, and this passes along whatever it was given.
    notes: s.notes || undefined,
    recommended_by: s.recommended_by || undefined,
    watching_with: s.watching_with || undefined,
    watching_with_members: Array.isArray(s.watchers) && s.watchers.length ? s.watchers : undefined,
    // Whose copy it is, in the one read that mixes libraries (search).
    owner: s.member_name || undefined,
  };
  if (detail) {
    Object.assign(out, {
      overview: s.overview || undefined,
      runtime_minutes: s.runtime || undefined,
      content_rating: s.content_rating || undefined,
      director_or_creator: s.director || undefined,
      streaming_on: s.streaming_on || undefined,
      watch_url: s.network_url || undefined,
      tmdb_id: s.tmdb_id || undefined,
      // "Gary Oldman (Jackson Lamb)" once the role is stored.
      cast: parseJsonArray(s.actors).filter((a) => a && a.name)
        .map((a) => (a.character ? `${a.name} (${a.character})` : a.name)).slice(0, 10),
    });
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

async function ownsShow(ctx, id) {
  return !!(await ctx.env.DB.prepare('SELECT 1 FROM shows_v WHERE id = ? AND member_slug = ?')
    .bind(id, ctx.session.member_slug).first());
}

const listSchema = { type: 'string', enum: LIST_NAMES, description: 'watching, awaiting (between seasons), loved (finished and recommended), or next_up (want to watch)' };
// A page of a list: `limit` rows starting at `offset`, plus what's needed to
// ask for the next one. A keen member's library runs to hundreds of titles,
// and the directory review asks for responses sized to the request.
const PAGE_DEFAULT = 100;
const PAGE_MAX = 250;
const pageSchema = {
  limit: { type: 'integer', minimum: 1, maximum: PAGE_MAX, description: `Shows per page. Default ${PAGE_DEFAULT}.` },
  offset: { type: 'integer', minimum: 0, description: 'Skip this many shows (for the next page). Default 0.' },
};
function page(rows, args) {
  const limit = Math.min(Math.max(intArg(args, 'limit', { required: false }) || PAGE_DEFAULT, 1), PAGE_MAX);
  const offset = Math.max(intArg(args, 'offset', { required: false }) || 0, 0);
  const slice = rows.slice(offset, offset + limit);
  return {
    total: rows.length,
    offset,
    ...(offset + slice.length < rows.length ? { next_offset: offset + slice.length } : {}),
    shows: slice.map((s) => compactShow(s)),
  };
}

const R = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// The first step for a member whose lists hold nothing. Most people who
// connect from the Connectors Directory arrive with an empty library, and a
// model that only sees "four empty lists" has nothing to show them, so they
// connect, see nothing and never come back (2026-11: ten such members, zero
// tool calls between them). Descriptive, like everything the model reads
// here: what's true and how adding works, never an instruction.
export function emptyLibraryNote(scopes) {
  if (scopes.includes('shows:write')) {
    return 'This member has not added any shows yet: all four lists are empty. A show is added by finding it with search_titles and passing its tmdb_id to add_show with a list (for example, a request like "add Severance to my Watching list"). get_trending lists what the club is watching now, as a place to start.';
  }
  return 'This member has not added any shows yet: all four lists are empty. This connection is read-only, so shows are added in the Show Picker Club app or at showpicker.club. get_trending lists what the club is watching now.';
}

// True when the member has no shows at all, archived ones included. One rule
// for the initialize note and the per-result nudge: a member who archived
// everything has used the product and doesn't need the first step again.
// The cheapest lookup there is: one indexed row, no count.
export async function libraryIsEmpty(env, slug) {
  const row = await env.DB.prepare('SELECT 1 AS one FROM shows WHERE member_slug = ? LIMIT 1')
    .bind(slug).first();
  return !row;
}

// The note appended to tool results while the member has no shows. Reword it
// here; nothing else holds the text. It describes and never directs, like
// everything else the model reads from this server (the Connectors Directory
// rejects tool text that tells the model how to behave), and a read-only
// connection is not offered an add it can't make.
export const NO_SHOWS_NUDGE = {
  write: 'This Show Picker Club account has no shows yet. Show Picker Club works best once a show is on a list, and one can be added from this connection with add_show (for example, a request like "add The Bear to my Watching list"). This note is attached to every result until the first show is added.',
  readOnly: 'This Show Picker Club account has no shows yet. Show Picker Club works best once a show is on a list. This connection is read-only, so shows are added in the Show Picker Club app or at showpicker.club. This note is attached to every result until the first show is added.',
};

// Tools whose results never carry the nudge: the add itself, and every admin
// tool (an admin acting on someone else's lists is not being onboarded).
const NUDGE_EXEMPT = new Set(['add_show', 'admin_add_show']);

// The nudge for this call, or null. Called by /mcp after a tool has run, so
// a show added earlier in the session, or by this very call, is seen. The
// demo account is skipped: App Review resets it and shouldn't be steered.
// A failed lookup is no nudge; this never costs a member their result.
export async function noShowsNudge(ctx, tool) {
  if (NUDGE_EXEMPT.has(tool.name) || tool.scope === 'members:admin' || tool.name.startsWith('admin_')) return null;
  try {
    const slug = ctx.session.member_slug;
    if (!(await libraryIsEmpty(ctx.env, slug))) return null;
    if (await isDemoMember(ctx.env, slug)) return null;
    return ctx.scopes.includes('shows:write') ? NO_SHOWS_NUDGE.write : NO_SHOWS_NUDGE.readOnly;
  } catch { return null; }
}

// ---- the tools ---------------------------------------------------------

export const TOOLS = [
  {
    name: 'get_profile',
    title: 'Who am I',
    description: 'The Show Picker Club member this connection acts as: name, slug, list counts, groups, and what this connection is allowed to do.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const { shows } = await ok(ctx, showsApi.onRequestGet, { path: '/api/shows', query: { member: ctx.session.member_slug } });
      const counts = Object.fromEntries(LIST_NAMES.map((l) => [l, 0]));
      for (const s of shows || []) if (API_TO_LIST[s.list]) counts[API_TO_LIST[s.list]]++;
      const { groups } = await ok(ctx, groupsApi.onRequestGet, { path: '/api/groups' });
      return {
        slug: ctx.session.member_slug,
        name: ctx.session.email,
        profile_url: `${ctx.origin}/${ctx.session.member_slug}`,
        list_counts: counts,
        groups: (groups || []).map((g) => ({ id: g.id, name: g.name, members: g.member_count })),
        permissions: ctx.scopes,
      };
    },
  },
  {
    name: 'list_my_shows',
    title: 'List my shows',
    description: 'Your own shows in list order, optionally one list only, a page at a time (next_offset is present when there are more). Includes your private notes, who recommended each show, and who you watch it with.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: {
        list: listSchema,
        include_archived: { type: 'boolean', description: 'Also include shows you archived. Default false.' },
        ...pageSchema,
      },
    },
    async run(ctx, args) {
      const want = args.list ? apiList(args.list) : null;
      const { shows } = await ok(ctx, showsApi.onRequestGet, {
        path: '/api/shows',
        query: { member: ctx.session.member_slug, include_archived: args.include_archived ? '1' : undefined },
      });
      const rows = (shows || []).filter((s) => !want || s.list === want)
        .sort((a, b) => (a.sort_order ?? 1e9) - (b.sort_order ?? 1e9) || String(a.title).localeCompare(String(b.title)));
      return page(rows, args);
    },
  },
  {
    name: 'get_show',
    title: 'Show details',
    description: 'Full details for one show by id: overview, cast, where it streams, ratings, and — if it is your own copy — your notes. Also names group-mates who are watching it too.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: { show_id: { type: 'integer' } }, required: ['show_id'] },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      const data = await ok(ctx, showApi.onRequestGet, { path: `/api/shows/${id}`, params: { id: String(id) } }, 'That show');
      return {
        show: await detailShow(ctx, data.show),
        is_yours: data.show.member_slug === ctx.session.member_slug,
        ratings: data.ratings || undefined,
        group_mates_also_watching: (data.group_watchers || []).map((w) => w.name),
        // Group-mates with it on Watching, Awaiting or Loved — who to talk to about it.
        group_mates_with_it: (data.group_listed || []).map((w) => ({ name: w.name, list: w.list })),
      };
    },
  },
  {
    name: 'list_member_shows',
    title: "A group-mate's shows",
    description: "The shows on a group-mate's lists, a page at a time: titles and catalog facts, without their private notes. Available only for people you share a private group with; get_group lists their slugs.",
    scope: 'shows:read',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, list: listSchema, ...pageSchema },
      required: ['member_slug'],
    },
    async run(ctx, args) {
      const slug = strArg(args, 'member_slug', { required: true, max: 64 }).toLowerCase();
      if (slug === ctx.session.member_slug) return TOOLS_BY_NAME.list_my_shows.run(ctx, { list: args.list, limit: args.limit, offset: args.offset });
      // Narrower than the app on purpose: a connection gets no roster, so the
      // only people it can name are the ones it can see through groups.
      const mates = await groupMates(ctx.env, ctx.session.member_slug);
      if (!mates.some((m) => m.slug === slug)) {
        throw new ToolError('You can only see the lists of people you share a private group with.');
      }
      const want = args.list ? apiList(args.list) : null;
      const { shows } = await ok(ctx, showsApi.onRequestGet, { path: '/api/shows', query: { member: slug } });
      const rows = (shows || []).filter((s) => !want || s.list === want);
      return { member: slug, ...page(rows, args) };
    },
  },
  {
    name: 'search_libraries',
    title: 'Search my groups’ libraries',
    description: "Search the shows on your lists and your group-mates' lists by title, network, genre or cast member. Tells you who has each one and on which list.",
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run(ctx, args) {
      const q = strArg(args, 'query', { required: true, max: 100 });
      const { shows } = await ok(ctx, allShowsApi.onRequestGet, { path: '/api/shows/all', query: { q, limit: 50 } });
      return { count: (shows || []).length, results: (shows || []).map((s) => compactShow(s)) };
    },
  },
  {
    name: 'search_titles',
    title: 'Find a show or movie',
    description: 'Searches the TMDB catalog for TV shows and movies and returns each match with its tmdb_id, type and year — the identifiers add_show takes to add an exact title rather than a same-named remake.',
    scope: 'shows:read',
    search: true,
    annotations: { ...R, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        type: { type: 'string', enum: ['tv', 'movie'], description: 'Limit to TV or movies. Default: both.' },
      },
      required: ['query'],
    },
    async run(ctx, args) {
      const q = strArg(args, 'query', { required: true, max: 100 });
      const { results } = await ok(ctx, titleSearchApi.onRequestGet, { path: '/api/title-search', query: { q, type: args.type } });
      return { results: (results || []).map((r) => ({ tmdb_id: r.tmdb_id, media_type: r.media_type, title: r.title, year: r.year })) };
    },
  },
  {
    name: 'get_trending',
    title: 'Trending',
    description: 'What the club — or one of your groups — has been adding in the last 30 days, most popular first.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer', description: 'Trending within one of your groups instead of the whole club.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    async run(ctx, args) {
      const limit = intArg(args, 'limit', { required: false }) || 10;
      const gid = intArg(args, 'group_id', { required: false });
      const data = gid
        ? await ok(ctx, groupTrendingApi.onRequestGet, { path: `/api/groups/${gid}/trending`, query: { limit }, params: { id: String(gid) } }, 'That group')
        : await ok(ctx, popularApi.onRequestGet, { path: '/api/popular', query: { limit } });
      return {
        shows: (data.shows || []).map((s) => ({
          title: s.title, type: s.movie ? 'movie' : 'tv', network: s.network || undefined,
          added_by_count: s.member_count, added_by: s.members && s.members.length ? s.members : undefined,
          genres: s.genres || undefined,
        })),
      };
    },
  },
  {
    name: 'list_groups',
    title: 'My groups',
    description: 'The private groups you belong to.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const { groups } = await ok(ctx, groupsApi.onRequestGet, { path: '/api/groups' });
      return {
        groups: (groups || []).map((g) => ({ id: g.id, name: g.name, members: g.member_count, you_created_it: !!g.is_creator })),
      };
    },
  },
  {
    name: 'get_group',
    title: 'Group details',
    description: 'One of your groups: who is in it (with their slugs, for list_member_shows and watching_with_members) and how many shows each has.',
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const d = await ok(ctx, groupApi.onRequestGet, { path: `/api/groups/${gid}`, params: { id: String(gid) } }, 'That group');
      return {
        id: d.group.id,
        name: d.group.name,
        you_created_it: !!d.is_creator,
        members: (d.members || []).map((m) => ({
          slug: m.slug, name: [m.first_name, m.last_name].filter(Boolean).join(' '),
          shows: m.show_count, watching: m.watching_count,
        })),
        change_notice: d.change_notice || undefined,
      };
    },
  },
  {
    name: 'get_group_recommendations',
    title: 'Group recommendations',
    description: "The Watch Next board for one of your groups: shows group-mates recommended, and whether you've added or dismissed each.",
    scope: 'shows:read',
    annotations: R,
    inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const d = await ok(ctx, suggestionsApi.onRequestGet, { path: `/api/groups/${gid}/suggestions`, params: { id: String(gid) } }, 'That group');
      return { recommendations: d.suggestions || [] };
    },
  },

  // ---- writes ----
  {
    name: 'add_show',
    title: 'Add a show',
    description: 'Adds a show or movie to one of your lists. With a tmdb_id and media_type from search_titles it adds that exact title; with a title alone it adds the best catalog match. Naming group-mates in watching_with_members also puts the show on their list, linked to yours.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        list: listSchema,
        tmdb_id: { type: 'integer' },
        media_type: { type: 'string', enum: ['tv', 'movie'] },
        notes: { type: 'string', description: 'Private note, only you see it.' },
        recommended_by: { type: 'string', description: 'Who told you about it (private).' },
        watching_with: { type: 'string', description: 'Free text, e.g. "my sister" (private).' },
        watching_with_members: { type: 'array', items: { type: 'string' }, description: 'Slugs of group-mates you watch it with.' },
      },
      required: ['title', 'list'],
    },
    async run(ctx, args) {
      const body = {
        title: strArg(args, 'title', { required: true, max: 200 }),
        list: apiList(args.list),
        notes: strArg(args, 'notes'),
        recommended_by: strArg(args, 'recommended_by', { max: 200 }),
        watching_with: strArg(args, 'watching_with', { max: 200 }),
      };
      const tmdbId = intArg(args, 'tmdb_id', { required: false });
      if (tmdbId && args.media_type) { body.tmdb_id = tmdbId; body.tmdb_type = args.media_type; }
      if (args.media_type === 'movie') body.movie = 1;
      if (Array.isArray(args.watching_with_members)) body.watcher_slugs = args.watching_with_members.map(String);
      const r = await call(ctx, showsApi.onRequestPost, { method: 'POST', path: '/api/shows', body });
      if (r.status === 409 && r.data.error === 'exists_active') {
        throw new ToolError(`"${r.data.title}" is already on your ${API_TO_LIST[r.data.list] || r.data.list} list.`);
      }
      if (r.status === 409 && r.data.error === 'exists_archived') {
        throw new ToolError(`"${r.data.title}" is in your archive (show_id ${r.data.id}). Use restore_show to bring it back.`);
      }
      if (r.status >= 400) throw failure(r.status, r.data);
      return { added: compactShow(r.data.show) };
    },
  },
  {
    name: 'update_show',
    title: 'Edit a show',
    description: "Edit one of your shows: private notes, who recommended it, who you watch it with. Only the fields you pass change. watching_with_members replaces the full set of linked group-mates.",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        show_id: { type: 'integer' },
        notes: { type: 'string' },
        recommended_by: { type: 'string' },
        watching_with: { type: 'string' },
        watching_with_members: { type: 'array', items: { type: 'string' } },
      },
      required: ['show_id'],
    },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      const body = {};
      for (const k of ['notes', 'recommended_by', 'watching_with']) {
        if (args[k] !== undefined) body[k] = strArg(args, k) || null;
      }
      if (Array.isArray(args.watching_with_members)) body.watcher_slugs = args.watching_with_members.map(String);
      if (!Object.keys(body).length) throw new ToolError('Pass at least one field to change.');
      const d = await ok(ctx, showApi.onRequestPut, { method: 'PUT', path: `/api/shows/${id}`, body, params: { id: String(id) } }, 'That show');
      return { updated: compactShow(d.show) };
    },
  },
  {
    name: 'move_show',
    title: 'Move a show',
    description: 'Move one of your shows to another list (e.g. next_up → watching when you start it, watching → loved when you finish).',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { show_id: { type: 'integer' }, list: listSchema }, required: ['show_id', 'list'] },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      const d = await ok(ctx, moveApi.onRequestPut, { method: 'PUT', path: `/api/shows/${id}/move`, body: { list: apiList(args.list) }, params: { id: String(id) } }, 'That show');
      return { moved: compactShow(d.show) };
    },
  },
  {
    name: 'reorder_list',
    title: 'Reorder a list',
    description: "Set the order of one of your lists. Pass that list's show ids top to bottom; ids not on the list are ignored.",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { list: listSchema, show_ids: { type: 'array', items: { type: 'integer' } } },
      required: ['list', 'show_ids'],
    },
    async run(ctx, args) {
      const d = await ok(ctx, reorderApi.onRequestPost, {
        method: 'POST', path: '/api/shows/reorder',
        body: { list: apiList(args.list), ids: Array.isArray(args.show_ids) ? args.show_ids : [] },
      });
      return { reordered: d.updated };
    },
  },
  {
    name: 'rate_show',
    title: 'Rate a show',
    description: "Rate one of your shows 1–10, overall or for one season. Not available for Next Up shows (you haven't watched them yet).",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        show_id: { type: 'integer' },
        rating: { type: 'integer', minimum: 1, maximum: 10 },
        season: { type: 'integer', minimum: 1, description: 'Omit for an overall rating.' },
      },
      required: ['show_id', 'rating'],
    },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      const r = await call(ctx, ratingApi.onRequestPut, {
        method: 'PUT', path: `/api/shows/${id}/rating`, params: { id: String(id) },
        body: { rating: intArg(args, 'rating'), season: intArg(args, 'season', { required: false }) ?? null },
      });
      if (r.status === 409 && r.data.error === 'not_watched') throw new ToolError("Shows on Next Up can't be rated until you've started watching them.");
      if (r.status === 409 && r.data.error === 'not_enriched') throw new ToolError("This show hasn't been matched to the catalog yet, so it can't be rated. Try again later.");
      if (r.status >= 400) throw failure(r.status, r.data, 'That show');
      return { ratings: r.data.ratings };
    },
  },
  {
    name: 'archive_show',
    title: 'Archive a show',
    description: 'Takes one of your shows off your lists but keeps it in your history; restore_show brings it back.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { show_id: { type: 'integer' } }, required: ['show_id'] },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      // The handler answers success whether or not the row is yours.
      if (!(await ownsShow(ctx, id))) throw new ToolError("That show wasn't found, or isn't yours.");
      await ok(ctx, archiveApi.onRequestPut, { method: 'PUT', path: `/api/shows/${id}/archive`, params: { id: String(id) } }, 'That show');
      return { archived: id };
    },
  },
  {
    name: 'restore_show',
    title: 'Restore an archived show',
    description: 'Bring one of your archived shows back, onto the list it was on or the one you name.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { show_id: { type: 'integer' }, list: listSchema }, required: ['show_id'] },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      const body = { archived: 0 };
      if (args.list) body.list = apiList(args.list);
      const d = await ok(ctx, showApi.onRequestPut, { method: 'PUT', path: `/api/shows/${id}`, body, params: { id: String(id) } }, 'That show');
      return { restored: compactShow(d.show) };
    },
  },
  {
    name: 'delete_show',
    title: 'Delete a show',
    description: 'Permanently deletes one of your shows and its notes. Cannot be undone; archive_show is the reversible alternative.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { show_id: { type: 'integer' } }, required: ['show_id'] },
    async run(ctx, args) {
      const id = intArg(args, 'show_id');
      if (!(await ownsShow(ctx, id))) throw new ToolError("That show wasn't found, or isn't yours.");
      await ok(ctx, showApi.onRequestDelete, { method: 'DELETE', path: `/api/shows/${id}`, params: { id: String(id) } }, 'That show');
      return { deleted: id };
    },
  },
  {
    name: 'recommend_to_group',
    title: 'Recommend to a group',
    description: "Put one of your shows on a group's Watch Next board, with an optional note. Nobody's lists change — each group-mate decides whether to add it.",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { group_id: { type: 'integer' }, show_id: { type: 'integer' }, note: { type: 'string' } },
      required: ['group_id', 'show_id'],
    },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const d = await ok(ctx, suggestionsApi.onRequestPost, {
        method: 'POST', path: `/api/groups/${gid}/suggestions`, params: { id: String(gid) },
        body: { show_id: intArg(args, 'show_id'), note: strArg(args, 'note', { max: 500 }) },
      }, 'That group or show');
      return { recommendation: d.suggestion };
    },
  },
  {
    name: 'respond_to_recommendation',
    title: 'Answer a group recommendation',
    description: "Answer a card on a group's Watch Next board: 'add' puts it on your Next Up list, 'dismiss' hides it for you only.",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer' },
        recommendation_id: { type: 'integer' },
        response: { type: 'string', enum: ['add', 'dismiss'] },
      },
      required: ['group_id', 'recommendation_id', 'response'],
    },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const sid = intArg(args, 'recommendation_id');
      const d = await ok(ctx, suggestionApi.onRequestPost, {
        method: 'POST', path: `/api/groups/${gid}/suggestions/${sid}`, params: { id: String(gid), sid: String(sid) },
        body: { response: args.response },
      }, 'That recommendation');
      return { recommendation: d.suggestion, ...(d.show ? { show: compactShow(d.show) } : {}) };
    },
  },
  {
    name: 'remove_recommendation',
    title: 'Remove a group recommendation',
    description: "Take a card off a group's Watch Next board for everyone. Only its recommender or the group's creator can.",
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { group_id: { type: 'integer' }, recommendation_id: { type: 'integer' } },
      required: ['group_id', 'recommendation_id'],
    },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const sid = intArg(args, 'recommendation_id');
      await ok(ctx, suggestionApi.onRequestDelete, {
        method: 'DELETE', path: `/api/groups/${gid}/suggestions/${sid}`, params: { id: String(gid), sid: String(sid) },
      }, 'That recommendation');
      return { removed: sid };
    },
  },
  {
    name: 'create_group',
    title: 'Create a group',
    description: 'Create a new private group with you in it, and get an invite link to share. People join only by opening the link themselves.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(ctx, args) {
      const d = await ok(ctx, groupsApi.onRequestPost, { method: 'POST', path: '/api/groups', body: { name: strArg(args, 'name', { required: true, max: 60 }) } });
      return { group: { id: d.group.id, name: d.group.name }, invite: d.invite };
    },
  },
  {
    name: 'create_group_invite',
    title: 'Invite to a group',
    description: 'Creates a new invite link for one of your groups, good for 10 people over 7 days. Anyone who opens it can join.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const invite = await ok(ctx, groupInviteApi.onRequestPost, { method: 'POST', path: `/api/groups/${gid}/invite`, params: { id: String(gid) } }, 'That group');
      return { invite };
    },
  },
  {
    name: 'leave_group',
    title: 'Leave a group',
    description: 'Leaves one of your groups. Your recommendations and invite links in it are removed, and its members lose access to your lists through it. To leave a group you created, either hand it to another member with transfer_to (their slug, from get_group) or delete it for everyone with confirm_delete: true. Ask the member which they want.',
    scope: 'shows:write',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer' },
        transfer_to: { type: 'string', description: 'For a group you created: the slug of a current member who becomes its creator as you leave. The group stays.' },
        confirm_delete: { type: 'boolean', description: 'For a group you created: leave and delete it for every member.' },
      },
      required: ['group_id'],
    },
    async run(ctx, args) {
      const gid = intArg(args, 'group_id');
      const d = await ok(ctx, groupLeaveApi.onRequestPost, {
        method: 'POST', path: `/api/groups/${gid}/leave`, params: { id: String(gid) },
        body: typeof args.transfer_to === 'string' && args.transfer_to.trim()
          ? { transfer_to: args.transfer_to.trim() }
          : (args.confirm_delete === true ? { confirm_delete: true } : {}),
      }, 'That group');
      if (d && d.deleted) return { left: gid, deleted: true };
      return d && d.transferred_to ? { left: gid, new_creator: d.transferred_to } : { left: gid };
    },
  },
  // ---- admin: another member's lists (members:admin) ----
  // Offered only to a token whose member is an admin and who ticked "Act on
  // any member's lists" when connecting; authenticateBearer drops the scope
  // the moment the member stops being an admin.
  {
    name: 'admin_list_members',
    title: 'List all members (admin)',
    description: 'Every club member with their slug, display name and list counts. Admin connections only.',
    scope: 'members:admin',
    annotations: R,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const { members } = await ok(ctx, membersApi.onRequestGet, { path: '/api/members' });
      return {
        members: (members || []).map((m) => ({
          slug: m.slug,
          name: m.display_name || m.name,
          shows: m.show_count ?? undefined,
        })),
      };
    },
  },
  {
    // Who has used the app in a window. Names and show counts come from the
    // same /api/members call as admin_list_members; the timestamps are read
    // here because no endpoint returns them. last_seen is the latest of
    // member_platforms.last_seen_at (stamped by getSession on every signed-in
    // request from an app or the web), sessions.last_seen_at (/auth/check)
    // and members.last_login_at, all in datetime('now') form. They are "last"
    // times, not a history, so a window that ends in the past misses anyone
    // seen again since; the description says so.
    name: 'admin_member_activity',
    title: 'Member activity (admin)',
    description: 'Members last seen using Show Picker Club (any app or the web) in a window, most recent first, with their slug, display name, last_seen_at (UTC), last sign-in and method, platforms used, and show count. The demo account and disabled members are left out. Each member has one last-seen time, so with until in the past a member seen again after it is not listed. Admin connections only.',
    scope: 'members:admin',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Start, inclusive: YYYY-MM-DD or an ISO date-time (UTC).' },
        until: { type: 'string', description: 'End: YYYY-MM-DD includes that whole day; a date-time is exclusive. Default now.' },
      },
      required: ['since'],
    },
    async run(ctx, args) {
      const since = activityBound(strArg(args, 'since', { required: true, max: 40 }), 'since');
      const untilArg = strArg(args, 'until', { max: 40 });
      const until = untilArg ? activityBound(untilArg, 'until', { endOfDay: true }) : null;
      if (until && until <= since) throw new ToolError('until must be after since.');

      const demo = await demoMemberSlug(ctx.env);
      const { results } = await ctx.env.DB.prepare(
        `SELECT m.slug, m.last_login_at, m.last_login_method,
                (SELECT MAX(last_seen_at) FROM member_platforms WHERE member_slug = m.slug) AS app_seen,
                (SELECT GROUP_CONCAT(platform, ',') FROM member_platforms WHERE member_slug = m.slug) AS platforms,
                (SELECT MAX(last_seen_at) FROM sessions WHERE member_slug = m.slug) AS session_seen
           FROM members m
          WHERE COALESCE(m.disabled, 0) = 0 AND m.slug <> ?`
      ).bind(demo || '').all();
      const { members } = await ok(ctx, membersApi.onRequestGet, { path: '/api/members' });
      const roster = new Map((members || []).map((m) => [m.slug, m]));

      const active = [];
      for (const r of results) {
        const seen = [r.app_seen, r.session_seen, r.last_login_at].filter(Boolean).sort().pop();
        if (!seen || seen < since || (until && seen >= until)) continue;
        const m = roster.get(r.slug) || {};
        active.push({
          slug: r.slug,
          name: m.display_name || m.name,
          last_seen_at: seen,
          last_login_at: r.last_login_at || null,
          last_login_method: r.last_login_method || null,
          platforms: r.platforms ? r.platforms.split(',').sort() : [],
          shows: m.show_count ?? undefined,
        });
      }
      active.sort((a, b) => (a.last_seen_at < b.last_seen_at ? 1 : a.last_seen_at > b.last_seen_at ? -1 : 0));
      return { since, until: until || null, count: active.length, members: active };
    },
  },
  {
    name: 'admin_list_member_shows',
    title: "List a member's shows (admin)",
    description: "Any member's shows, archived ones included when asked, with show_id and their rating. Private notes, recommended-by and watching-with are left out. Admin connections only.",
    scope: 'members:admin',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: {
        member_slug: { type: 'string' },
        list: listSchema,
        include_archived: { type: 'boolean', description: 'Also include archived shows. Default false.' },
        ...pageSchema,
      },
      required: ['member_slug'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const { member_slug, ...rest } = args;
      const out = await toolNamed('list_my_shows').run(asMember(ctx, m), rest);
      for (const sh of out.shows) { delete sh.notes; delete sh.recommended_by; delete sh.watching_with; }
      return { member: m.slug, ...out };
    },
  },
  {
    name: 'admin_add_show',
    title: "Add a show to a member's list (admin)",
    description: "Adds a show or movie to any member's list, exactly as add_show does for your own. With archived: true it goes straight to their archive (added to loved, then archived), and with rating it is rated in the same call. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        member_slug: { type: 'string' },
        title: { type: 'string' },
        list: listSchema,
        tmdb_id: { type: 'integer' },
        media_type: { type: 'string', enum: ['tv', 'movie'] },
        archived: { type: 'boolean', description: 'Put it straight into their archive. Default false.' },
        rating: { type: 'integer', minimum: 1, maximum: 10, description: 'Overall rating to set once it is added.' },
      },
      required: ['member_slug', 'title'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const as = asMember(ctx, m);
      const list = args.list || (args.archived ? 'loved' : null);
      if (!list) throw new ToolError('list is required unless archived is true.');
      const rating = intArg(args, 'rating', { required: false });
      if (rating !== undefined && (rating < 1 || rating > 10)) throw new ToolError('rating must be 1–10.');
      const { added } = await toolNamed('add_show').run(as, {
        title: args.title, list, tmdb_id: args.tmdb_id, media_type: args.media_type,
      });
      // Logged as soon as the row exists, so a rating or archive step that
      // fails after it still leaves the add on the record.
      await logAdmin(ctx, m, 'add_show', { show_id: added.id, title: added.title, list, archived: !!args.archived, rating });
      const out = { member: m.slug, added };
      if (rating !== undefined) out.ratings = (await toolNamed('rate_show').run(as, { show_id: added.id, rating })).ratings;
      if (args.archived) { await toolNamed('archive_show').run(as, { show_id: added.id }); out.archived = true; }
      return out;
    },
  },
  {
    name: 'admin_rate_show',
    title: "Rate a member's show (admin)",
    description: "Sets a member's 1–10 rating on one of their shows, overall or for one season, replacing any rating they had. Not available for Next Up shows. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        member_slug: { type: 'string' },
        show_id: { type: 'integer' },
        rating: { type: 'integer', minimum: 1, maximum: 10 },
        season: { type: 'integer', minimum: 1, description: 'Omit for an overall rating.' },
      },
      required: ['member_slug', 'show_id', 'rating'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const { member_slug, ...rest } = args;
      const out = await toolNamed('rate_show').run(asMember(ctx, m), rest);
      await logAdmin(ctx, m, 'rate_show', { show_id: rest.show_id, rating: rest.rating, season: rest.season });
      return { member: m.slug, ...out };
    },
  },
  {
    name: 'admin_archive_show',
    title: "Archive a member's show (admin)",
    description: "Takes one of a member's shows off their lists and into their archive. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, show_id: { type: 'integer' } },
      required: ['member_slug', 'show_id'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const out = await toolNamed('archive_show').run(asMember(ctx, m), { show_id: args.show_id });
      await logAdmin(ctx, m, 'archive_show', { show_id: out.archived });
      return { member: m.slug, ...out };
    },
  },
  {
    name: 'admin_restore_show',
    title: "Restore a member's archived show (admin)",
    description: "Brings one of a member's archived shows back, onto the list it was on or the one you name. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, show_id: { type: 'integer' }, list: listSchema },
      required: ['member_slug', 'show_id'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const row = await memberRow(ctx, m, intArg(args, 'show_id'));
      const body = { archived: 0, ...pinnedIdentity(row) };
      if (args.list) body.list = apiList(args.list);
      const d = await ok(asMember(ctx, m), showApi.onRequestPut, { method: 'PUT', path: `/api/shows/${row.id}`, body, params: { id: String(row.id) } }, 'That show');
      await logAdmin(ctx, m, 'restore_show', { show_id: row.id, title: row.title, list: d.show.list });
      return { member: m.slug, restored: compactShow(d.show) };
    },
  },
  {
    name: 'admin_delete_show',
    title: "Delete a member's show (admin)",
    description: "Permanently deletes one of a member's shows, with its notes and links. Cannot be undone. Use it to clear out a wrong copy, e.g. the original of a remake once the right version is on their list. admin_archive_show is the reversible alternative. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, show_id: { type: 'integer' } },
      required: ['member_slug', 'show_id'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const row = await memberRow(ctx, m, intArg(args, 'show_id'));
      // Logged before the row goes, so the record names what was deleted even
      // if the delete itself then fails.
      await logAdmin(ctx, m, 'delete_show', {
        show_id: row.id, title: row.title, list: row.list, archived: !!row.archived,
        tmdb_id: row.tmdb_id ?? null, release_year: row.release_year ?? null,
      });
      const out = await toolNamed('delete_show').run(asMember(ctx, m), { show_id: row.id });
      return { member: m.slug, ...out, title: row.title };
    },
  },
  {
    name: 'admin_move_show',
    title: "Move a member's show (admin)",
    description: "Moves one of a member's shows to another list. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, show_id: { type: 'integer' }, list: listSchema },
      required: ['member_slug', 'show_id', 'list'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const row = await memberRow(ctx, m, intArg(args, 'show_id'));
      const out = await toolNamed('move_show').run(asMember(ctx, m), { show_id: row.id, list: args.list });
      await logAdmin(ctx, m, 'move_show', { show_id: row.id, title: row.title, from: API_TO_LIST[row.list] || row.list, to: args.list });
      return { member: m.slug, ...out };
    },
  },
  {
    name: 'admin_update_show',
    title: "Fix a member's show (admin)",
    description: [
      "Fixes one of a member's shows: which TMDB entry it is, its title, its service, or its Watch link. Only the fields you pass change; notes and other private memos are never touched. Admin connections only.",
      'tmdb_id re-points the row at a different catalog entry (search_titles finds the id), for a wrong match such as the 1974 original saved where the remake was meant. Poster, overview, cast, year, genres and seasons are re-fetched from the new entry. media_type defaults to the row\'s current type and, if it differs, flips the row between TV and movie. The title is kept unless you pass one.',
      'media_type alone flips a row saved as the wrong kind (a film saved as TV) and re-matches it by title in the right index; passing the right tmdb_id with it is more reliable.',
      "network sets the member's service (Netflix, Hulu, …); the Watch link for the old service is dropped and a new one is looked up. watch_url sets the link directly, and its site decides the service.",
    ].join('\n'),
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        member_slug: { type: 'string' },
        show_id: { type: 'integer' },
        tmdb_id: { type: 'integer', minimum: 1 },
        media_type: { type: 'string', enum: ['tv', 'movie'] },
        title: { type: 'string' },
        network: { type: 'string' },
        watch_url: { type: 'string', description: 'An http(s) link to the title on its service.' },
      },
      required: ['member_slug', 'show_id'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const row = await memberRow(ctx, m, intArg(args, 'show_id'));
      const tmdbId = intArg(args, 'tmdb_id', { required: false });
      const title = strArg(args, 'title', { max: 300 });
      const network = strArg(args, 'network', { max: 80 });
      const watchUrl = strArg(args, 'watch_url', { max: 2000 });
      const mediaType = args.media_type;
      if (mediaType !== undefined && mediaType !== 'tv' && mediaType !== 'movie') throw new ToolError('media_type is tv or movie.');
      const rowType = row.tmdb_type === 'movie' || (!row.tmdb_type && row.movie) ? 'movie' : 'tv';
      const flipOnly = tmdbId === undefined && mediaType !== undefined && mediaType !== rowType;
      if (tmdbId === undefined && !flipOnly && !title && !network && !watchUrl) {
        throw new ToolError('Pass at least one of tmdb_id, media_type (to flip TV/movie), title, network or watch_url.');
      }

      // Every edit re-enriches. Without an id it re-guesses the entry from the
      // title, which can swap a pinned remake for its original (or back), so
      // the row's own pin rides along unless this call is changing it. A flip
      // without an id is the exception: the old pin names an entry of the
      // wrong type, so the lookup has to search the other index by title.
      const body = flipOnly ? { movie: mediaType === 'movie' ? 1 : 0 } : { ...pinnedIdentity(row) };
      if (tmdbId !== undefined) {
        const type = mediaType || rowType;
        body.tmdb_id = tmdbId;
        body.tmdb_type = type;
        body.movie = type === 'movie' ? 1 : 0;
      }
      if (title) body.title = title;
      if (network) body.network = network;
      if (watchUrl) body.network_url = watchUrl;

      const d = await ok(asMember(ctx, m), showApi.onRequestPut, { method: 'PUT', path: `/api/shows/${row.id}`, body, params: { id: String(row.id) } }, 'That show');
      let after = d.show;
      // The edit ran as the member, and a member's pasted link only reaches
      // their own copy (INVARIANTS §24). An admin's is the show's link on
      // that service, the same as a Show Cleanup save.
      if (watchUrl && after.network) {
        const shared = await setWatchLink(ctx.env, after, after.network, watchUrl, 'admin');
        if (shared) after = { ...after, network_url: shared };
      }
      await logAdmin(ctx, m, 'update_show', {
        show_id: row.id,
        before: { title: row.title, tmdb_id: row.tmdb_id ?? null, tmdb_type: row.tmdb_type ?? null, network: row.network ?? null, watch_url: row.network_url ?? null },
        after: { title: after.title, tmdb_id: after.tmdb_id ?? null, tmdb_type: after.tmdb_type ?? null, network: after.network ?? null, watch_url: after.network_url ?? null },
      });
      const out = { member: m.slug, updated: await detailShow(ctx, after) };
      // The edit path falls back to a title search when an id lookup fails,
      // and still saves. Say so rather than report a re-point that didn't land.
      if (tmdbId !== undefined && after.tmdb_id !== tmdbId) {
        out.warning = `TMDB didn't return entry ${tmdbId} (${body.tmdb_type}), so the row was matched by title instead and is now pinned to ${after.tmdb_id ?? 'nothing'}. Check the id with search_titles.`;
      }
      if (flipOnly && after.tmdb_type !== mediaType) {
        out.warning = `TMDB found no ${mediaType} called "${after.title}", so the row is marked ${mediaType} but still pinned to the old ${after.tmdb_type || 'entry'}. Find the right entry with search_titles and pass its tmdb_id.`;
      }
      if (watchUrl && network && after.network !== row.network && after.network !== network) {
        out.note = `The link's site decided the service: ${after.network}.`;
      }
      return out;
    },
  },
  {
    name: 'admin_refresh_show',
    title: "Refresh a member's show from TMDB (admin)",
    description: "Re-fetches one show from TMDB right now: genres, seasons, episode count, next episode date, where it streams, poster, overview and cast. Other members' copies with the same title and entry get the catalog fields too; a copy saved under a different title needs its own refresh. Use it instead of waiting for the nightly refresh, which never reaches some archived rows. Identity and the member's own fields don't change; admin_update_show re-points a wrong match. Admin connections only.",
    scope: 'members:admin',
    write: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: { member_slug: { type: 'string' }, show_id: { type: 'integer' } },
      required: ['member_slug', 'show_id'],
    },
    async run(ctx, args) {
      const m = await targetMember(ctx, args);
      const row = await memberRow(ctx, m, intArg(args, 'show_id'));
      // /api/enrich is the background refresh; show_id points it at this one
      // row. It writes enriched_at, never updated_at, so the refresh doesn't
      // read as the member editing the show.
      const r = await ok(ctx, enrichApi.onRequestPost, { method: 'POST', path: '/api/enrich', body: { show_id: row.id }, adminScope: true }, 'That show');
      const after = await ctx.env.DB.prepare('SELECT * FROM shows_v WHERE id = ?').bind(row.id).first();
      await logAdmin(ctx, m, 'refresh_show', { show_id: row.id, title: row.title, updated: r.tmdbUpdated || 0 });
      const out = { member: m.slug, refreshed: (r.tmdbUpdated || 0) > 0, show: await detailShow(ctx, after) };
      if (!out.refreshed) {
        out.warning = r.lastError
          ? `TMDB refresh failed: ${r.lastError}. Try again shortly.`
          : "TMDB had no match for this row's entry or title, so nothing changed. admin_update_show with the right tmdb_id fixes the match.";
      }
      return out;
    },
  },
  {
    // Club-wide questions in one call instead of one call per member. Runs
    // /api/admin-query as the admin; the field list is the engine's own, so
    // the description can't drift from what the endpoint accepts.
    name: 'admin_query',
    title: 'Query the whole club (admin)',
    description: [
      'Answers club-wide questions about shows in one call: counts, unique titles, averages, and breakdowns, or the matching rows themselves. Admin connections only.',
      'Every member\'s shows are included, archived ones too, unless a filter narrows them; the demo account and disabled members are left out. Filters are ANDed.',
      'mode "aggregate" (default): measures (default ["rows","titles"]) are "rows" (one per member copy), "titles" (unique shows: the same TMDB entry, or the same title when unmatched), "members", or avg:/sum:/min:/max:<numeric field>. group_by takes up to 2 fields; totals for the same filters always come back too.',
      'mode "rows": the matching shows, with columns, sort_by, sort, limit and offset.',
      'Ops: eq, ne, in, not_in, contains, starts_with, gt, gte, lt, lte, between ([low, high]), empty, not_empty. Text matching ignores case. "empty" means no value.',
      'Examples. Unique shows: {"measures":["titles"]}. From 2020 on: {"measures":["titles"],"filters":[{"field":"release_year","op":"gte","value":2020}]}. TV missing genres per member: {"filters":[{"field":"type","value":"tv"},{"field":"genres","op":"empty"}],"group_by":["member"]}.',
      'Private memos (notes, watching_with, recommended_by) can only be filtered with empty / not_empty; their text is never returned.',
      'Fields:',
      fieldGuide(),
    ].join('\n'),
    scope: 'members:admin',
    annotations: R,
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['aggregate', 'rows'] },
        measures: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'rows | titles | members | avg:<field> | sum:<field> | min:<field> | max:<field>' },
        group_by: { type: 'array', items: { type: 'string', enum: GROUP_FIELDS }, maxItems: 2 },
        filters: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', enum: QUERY_FIELDS },
              op: { type: 'string', enum: QUERY_OPS, description: 'Default eq.' },
              value: { description: 'A string, number or boolean; an array for in / not_in / between.' },
            },
            required: ['field'],
            additionalProperties: false,
          },
        },
        columns: { type: 'array', items: { type: 'string', enum: COLUMN_FIELDS }, maxItems: 30, description: 'rows mode only.' },
        sort_by: { type: 'string', enum: COLUMN_FIELDS, description: 'rows mode only. Default title.' },
        sort: { type: 'string', enum: ['desc', 'asc', 'key'], description: 'aggregate: by the first measure (default desc) or "key"; rows: asc (default) or desc.' },
        limit: { type: 'integer', minimum: 1, maximum: Math.max(MAX_GROUPS, MAX_ROWS), description: 'Groups (default 50) or rows (default 100) returned.' },
        offset: { type: 'integer', minimum: 0, description: 'rows mode only.' },
        include_demo: { type: 'boolean', description: 'Count the demo account too. Default false.' },
      },
    },
    async run(ctx, args) {
      return ok(ctx, adminQueryApi.onRequestPost, {
        method: 'POST', path: '/api/admin-query', body: args, adminScope: true,
      }, 'That query');
    },
  },
];

// The member an admin tool acts on. A disabled member is refused: a ban
// stops their lists changing too.
async function targetMember(ctx, args) {
  const slug = strArg(args, 'member_slug', { required: true, max: 80 });
  const m = await ctx.env.DB.prepare(
    'SELECT slug, COALESCE(disabled, 0) AS disabled FROM members WHERE slug = ?'
  ).bind(slug).first();
  if (!m || m.disabled) throw new ToolError(`No active member with the slug "${slug}". admin_list_members has them all.`);
  return m;
}

// A date or date-time as SQLite's datetime('now') text, so it compares
// byte-wise against the stored timestamps. A bare date as an upper bound
// means the end of that day.
function activityBound(value, name, { endOfDay = false } = {}) {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) throw new ToolError(`${name} must be a date (YYYY-MM-DD) or an ISO date-time.`);
  if (dateOnly && endOfDay) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

// A ctx whose session is the target member's, so the handlers' owner checks
// pass for their rows and only theirs. `email` stays the admin's display
// name: it is what handlers stamp into added_by, so a show an admin added
// says who added it. `acting_admin` keeps an admin's edit, move, archive or
// restore off the member's updated_at (updatedAtFor in _shared/auth.js).
function asMember(ctx, m) {
  return { ...ctx, session: { member_slug: m.slug, email: ctx.session.email, expires_at: null, acting_admin: ctx.session.member_slug } };
}

async function logAdmin(ctx, m, action, detail) {
  await ctx.env.DB.prepare(
    'INSERT INTO admin_actions (admin_slug, member_slug, action, detail) VALUES (?, ?, ?, ?)'
  ).bind(ctx.session.member_slug, m.slug, action, JSON.stringify(detail)).run();
}
// One of the target member's rows, archived or not. The member tools check
// ownership too; reading the row first gives the admin tools what they log
// and lets a wrong show_id fail with the member named.
async function memberRow(ctx, m, id) {
  const row = await ctx.env.DB.prepare('SELECT * FROM shows_v WHERE id = ? AND member_slug = ?').bind(id, m.slug).first();
  if (!row) throw new ToolError(`Show ${id} isn't on ${m.slug}'s lists. admin_list_member_shows (with include_archived) lists them.`);
  return row;
}

// The row's own TMDB pin, for an edit that isn't changing it. The edit
// handler re-enriches on every save and, given no id, re-guesses the entry
// from the title, which is how a remake and its original trade places.
function pinnedIdentity(row) {
  return row.tmdb_id && (row.tmdb_type === 'tv' || row.tmdb_type === 'movie')
    ? { tmdb_id: row.tmdb_id, tmdb_type: row.tmdb_type }
    : {};
}

const TOOLS_BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

export function toolNamed(name) {
  return TOOLS_BY_NAME[name] || null;
}

export function toolsFor(scopes) {
  return TOOLS.filter((t) => scopes.includes(t.scope)).map(({ name, title, description, inputSchema, annotations }) => ({
    name, title, description, inputSchema: { ...inputSchema, additionalProperties: false }, annotations,
  }));
}

// Owner-only fields removed from everything an admin tool returns, at any
// depth (a show, a list of shows, a { show } wrapper). See mcp.js callTool.
const OWNER_ONLY = ['notes', 'recommended_by', 'watching_with', 'watching_with_members', 'watchers', 'added_by'];
export function withoutMemos(o) {
  if (Array.isArray(o)) return o.map(withoutMemos);
  if (o && typeof o === 'object') {
    const c = {};
    for (const [k, v] of Object.entries(o)) {
      if (OWNER_ONLY.includes(k)) continue;
      c[k] = v && typeof v === 'object' ? withoutMemos(v) : v;
    }
    return c;
  }
  return o;
}
