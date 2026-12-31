// Completes an email self-enrollment: the client verified a signup code via
// POST /auth/login (which answered { needs_name: true } without consuming
// the code), collected the person's name, and now finishes here. The code is
// consumed, the member is created, and a session is issued in one step.

import { claimSignupAttempt, signupAttemptFailed } from '../_shared/signup-guard.js';
import { releaseAttempt, RETRY_AFTER_SEC } from '../_shared/sign-in-attempts.js';
import { isCrossSiteBrowserRequest, crossSiteRefusal } from '../_shared/cross-site.js';
import { issueSession } from '../_shared/session.js';
import { enrollmentThrottled, enrollMember } from '../_shared/enroll.js';

function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://showpicker.club', 'Content-Type': 'application/json' };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders() });
}

// Same per-IP cap as /auth/login: this endpoint also takes a guessable code.
const MAX_FAILS = 5;

export async function onRequestPost(context) {
  const { env, request } = context;
  // Login CSRF: a browser request from another site never mints a session.
  if (isCrossSiteBrowserRequest(request)) return crossSiteRefusal();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  let body;
  try { body = await request.json(); }
  catch { return json({ error: 'invalid_body' }, 400); }

  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  const fullName = String(body.full_name || '').trim();
  if (!email || !code || !fullName) return json({ error: 'missing' }, 400);

  // The email must still be unknown — if it got attached to a member between
  // the code being sent and now, this is a login, not a signup.
  const existing = await env.DB.prepare(
    'SELECT member_slug FROM member_emails WHERE LOWER(email) = ? LIMIT 1'
  ).bind(email).first();
  if (existing) return json({ error: 'already_member' }, 409);

  // Wrong signup codes are capped per IP, and per email whatever IPs they
  // come from.
  const attempt = await claimSignupAttempt(env, { ip, maxPerIp: MAX_FAILS, email });
  if (!attempt) {
    return new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429,
      headers: { ...corsHeaders(), 'Retry-After': String(RETRY_AFTER_SEC) },
    });
  }

  const nowISO = new Date().toISOString();
  const otp = await env.DB.prepare(
    `SELECT id FROM enroll_otps
       WHERE email = ? AND code = ? AND used_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`
  ).bind(email, code, nowISO).first();
  if (!otp) {
    await signupAttemptFailed(env, email);
    return json({ error: 'invalid' }, 401);
  }
  await releaseAttempt(env, attempt);

  const throttled = await enrollmentThrottled(env, ip);
  if (throttled) return json({ error: throttled }, 429);

  const created = await enrollMember(env, context, {
    full_name: fullName,
    email,
    via: 'email',
    ip,
  });
  if (!created.ok) return json({ error: created.error }, created.status || 400);

  await env.DB.prepare('UPDATE enroll_otps SET used_at = ? WHERE id = ?')
    .bind(nowISO, otp.id).run();

  return await issueSession(env, created.slug, { enrolled: true }, 'email');
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': 'https://showpicker.club',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
