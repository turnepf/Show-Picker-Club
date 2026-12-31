// The typed fields of a show row, read one way by every handler that writes
// them (docs/INVARIANTS.md §23a). `shows` is SQLite, which stores whatever
// type it is given, while the apps decode integers.

import { LIST_KEYS } from './list-parse.js';

const FLAG_KEYS = ['movie', 'full_series', 'archived'];

// 0 or 1, or undefined for a value that isn't a flag. Nothing sent is 0.
function parseFlag(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (v === true || v === 1 || v === '1' || v === 'true') return 1;
  if (v === false || v === 0 || v === '0' || v === 'false') return 0;
  return undefined;
}

// A flag read back from a row, which is never refused: NULL stays NULL.
export function storedFlag(v) {
  if (v === undefined || v === null) return null;
  return parseFlag(v) ?? 0;
}

// Checks the typed fields a request body carries and rewrites them in place
// as the types the columns hold. An absent key stays absent, so an edit still
// reads it as "leave it alone". Returns the name of the first field that
// can't be read, or null.
export function normalizeShowFields(body) {
  if (body.list !== undefined && !LIST_KEYS.includes(body.list)) return 'list';
  for (const k of FLAG_KEYS) {
    if (body[k] === undefined) continue;
    const flag = parseFlag(body[k]);
    if (flag === undefined) return k;
    body[k] = flag;
  }
  if (body.tmdb_id !== undefined) {
    const v = body.tmdb_id;
    if (v === null || v === '') {
      body.tmdb_id = null;
    } else {
      const n = typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? Number(v) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) return 'tmdb_id';
      body.tmdb_id = n;
    }
  }
  return null;
}
