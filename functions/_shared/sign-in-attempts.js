// The per-IP and per-account caps on failed sign-ins, shared by every
// endpoint in functions/auth/ that signs somebody in, and by the code check in
// api/account-delete.js.
//
// An attempt is counted before it is checked, and the count is taken back
// when it turns out to be good. The count and the insert are one statement,
// because D1 has no interactive transactions: requests running side by side
// each see the ones already admitted.
//
//   const attempt = await claimAttempt(env, { ip, maxPerIp: 5 });
//   if (!attempt) return a 429 with Retry-After: RETRY_AFTER_SEC
//   ...check the code or token...
//   wrong: leave the row, it is the record of the failure
//   right: await releaseAttempt(env, attempt)

const WINDOW_MIN = 15;
export const RETRY_AFTER_SEC = WINDOW_MIN * 60;

const windowStart = () => new Date(Date.now() - WINDOW_MIN * 60 * 1000).toISOString();

// Account-deletion codes are counted under their own key, so reaching that cap
// never stops the member signing in.
export const deletionKey = (slug) => `delete:${slug}`;

// Returns the attempt's id, or null when a cap is already reached. `account`
// is a member slug or another per-target key; it is always stored, and capped
// only when `maxPerAccount` is given.
export async function claimAttempt(env, { ip, maxPerIp, account = null, maxPerAccount = null }) {
  const row = await env.DB.prepare(
    `INSERT INTO failed_logins (ip, member_slug, created_at)
     SELECT ?1, ?2, ?3
      WHERE (SELECT COUNT(*) FROM failed_logins WHERE ip = ?1 AND created_at > ?4) < ?5
        AND (?6 IS NULL
             OR (SELECT COUNT(*) FROM failed_logins WHERE member_slug = ?2 AND created_at > ?4) < ?6)
     RETURNING id`
  ).bind(ip, account, new Date().toISOString(), windowStart(), maxPerIp, maxPerAccount).first();
  return row?.id ?? null;
}

// Best-effort: a leftover count expires by itself, and a failed bookkeeping
// write must not cost a valid sign-in.
export async function releaseAttempt(env, id) {
  await env.DB.prepare('DELETE FROM failed_logins WHERE id = ?').bind(id).run().catch(() => {});
}

// For an endpoint that learns whose account it was only after claiming.
export async function attributeAttempt(env, id, account) {
  await env.DB.prepare('UPDATE failed_logins SET member_slug = ? WHERE id = ?')
    .bind(account, id).run().catch(() => {});
}

export async function accountAttemptCount(env, account) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM failed_logins WHERE member_slug = ? AND created_at > ?'
  ).bind(account, windowStart()).first();
  return row?.cnt || 0;
}
