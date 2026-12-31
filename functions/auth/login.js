import { claimSignupAttempt, signupAttemptFailed } from '../_shared/signup-guard.js';
import { claimAttempt, releaseAttempt, RETRY_AFTER_SEC } from '../_shared/sign-in-attempts.js';
import { isCrossSiteBrowserRequest, crossSiteRefusal } from '../_shared/cross-site.js';
import { checkVerification, normalizePhone } from '../_shared/twilio-verify.js';
import { issueSession } from '../_shared/session.js';
import { noteDemoLogin } from '../_shared/demo.js';

function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://showpicker.club', 'Content-Type': 'application/json' };
}

const MAX_FAILS = 5;
// Per-ACCOUNT cap, on top of the per-IP one: the IP cap alone doesn't stop a
// distributed guesser who knows a member's email/phone and rotates addresses.
// Ten wrong codes against one member inside the window locks that member's
// code login until the window rolls over, whatever IPs the guesses came from.
const MAX_MEMBER_FAILS = 10;

function rateLimited() {
  return new Response(JSON.stringify({ error: 'rate_limited' }), {
    status: 429,
    headers: { ...corsHeaders(), 'Retry-After': String(RETRY_AFTER_SEC) },
  });
}

export async function onRequestPost(context) {
  const { env, request } = context;
  // Login CSRF: a browser request from another site never mints a session.
  if (isCrossSiteBrowserRequest(request)) return crossSiteRefusal();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  // `member` is resolved server-side from the email below — it is never taken
  // from the request. Login is phone (Twilio Verify) or email (login_otps) only.
  let code, member, email, phone;
  try {
    const body = await request.json();
    code = body.code;
    email = (body.email || '').trim().toLowerCase();
    phone = (body.phone || '').trim();
  } catch (e) {
    return new Response(JSON.stringify({ error: 'invalid_body' }), { status: 400, headers: corsHeaders() });
  }

  if (!code || (!member && !email && !phone)) {
    return new Response(JSON.stringify({ error: 'missing' }), { status: 400, headers: corsHeaders() });
  }

  // ---- Reviewer / demo login ----
  // A single pre-provisioned account can sign in with a fixed code, gated
  // entirely on two Cloudflare secrets: DEMO_LOGIN_EMAIL and DEMO_LOGIN_CODE.
  // With either secret unset this branch is inert, so it is not a general
  // backdoor — it only ever unlocks the one configured email, and the IP
  // cap still applies. Used to give App Review a way past the
  // invite-only login wall without a real SMS/email round-trip.
  const demoEmail = (env.DEMO_LOGIN_EMAIL || '').trim().toLowerCase();
  const demoCode = env.DEMO_LOGIN_CODE || '';
  if (demoEmail && demoCode && email && email === demoEmail) {
    const row = await env.DB.prepare(
      'SELECT member_slug FROM member_emails WHERE LOWER(email) = ? LIMIT 1'
    ).bind(demoEmail).first();
    if (row) {
      // This address is never mailed a code (auth/request-code.js), so the
      // fixed one is the only one to check here. No per-member cap: wrong
      // tries elsewhere must not shut the reviewer out.
      const attempt = await claimAttempt(env, { ip, maxPerIp: MAX_FAILS, account: row.member_slug });
      if (!attempt) return rateLimited();
      if (code !== demoCode) {
        return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
      }
      await releaseAttempt(env, attempt);
      // Restore the baseline if a previous visitor's hour is up, then arm
      // the next auto-reset for one hour from now.
      await noteDemoLogin(env, row.member_slug);
      return await issueSession(env, row.member_slug, {}, 'demo');
    }
    // Secret set but no matching member — fall through to the normal flow
    // rather than silently succeeding on a misconfiguration.
  }

  // ---- SMS path: validate the code through Twilio Verify ----
  if (phone) {
    const e164 = normalizePhone(phone);
    if (!e164) {
      return new Response(JSON.stringify({ error: 'invalid_phone' }), { status: 400, headers: corsHeaders() });
    }
    const row = await env.DB.prepare(
      'SELECT member_slug FROM member_phones WHERE phone = ? LIMIT 1'
    ).bind(e164).first();
    const attempt = await claimAttempt(env, {
      ip, maxPerIp: MAX_FAILS, account: row?.member_slug, maxPerAccount: MAX_MEMBER_FAILS,
    });
    if (!attempt) return rateLimited();
    if (!row) {
      return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
    }
    const check = await checkVerification(env, { to: e164, code });
    if (!check.ok || !check.approved) {
      return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
    }
    await releaseAttempt(env, attempt);
    return await issueSession(env, row.member_slug, {}, 'sms');
  }

  // ---- Email path: lookup our locally-stored OTP ----
  if (!member && email) {
    const row = await env.DB.prepare(
      'SELECT member_slug FROM member_emails WHERE LOWER(email) = ? LIMIT 1'
    ).bind(email).first();
    if (!row) {
      // Unknown email: the code may be a signup code (enroll_otps). If it
      // checks out, tell the client to collect a name and finish via
      // POST /auth/enroll — the code is NOT consumed here, so the two-step
      // stays within the code's 10-minute TTL. Wrong guesses count against the
      // email as well as the IP (_shared/signup-guard.js).
      const attempt = await claimSignupAttempt(env, { ip, maxPerIp: MAX_FAILS, email });
      if (!attempt) return rateLimited();
      const pending = await env.DB.prepare(
        `SELECT id FROM enroll_otps
           WHERE email = ? AND code = ? AND used_at IS NULL AND expires_at > ?
           ORDER BY created_at DESC LIMIT 1`
      ).bind(email, code, new Date().toISOString()).first().catch(() => null);
      if (pending) {
        await releaseAttempt(env, attempt);
        return new Response(JSON.stringify({ needs_name: true }), { status: 200, headers: corsHeaders() });
      }
      await signupAttemptFailed(env, email);
      return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
    }
    member = row.member_slug;
  }

  const attempt = await claimAttempt(env, {
    ip, maxPerIp: MAX_FAILS, account: member, maxPerAccount: MAX_MEMBER_FAILS,
  });
  if (!attempt) return rateLimited();

  const nowISO = new Date().toISOString();
  // Login codes only: account-delete codes live in the same table under
  // channel 'delete' and must not sign anyone in (security audit run-2).
  const otp = await env.DB.prepare(
    `SELECT id FROM login_otps
       WHERE member_slug = ? AND code = ? AND channel = 'email'
         AND used_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`
  ).bind(member, code, nowISO).first();

  if (!otp) {
    return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
  }

  // Consume the code atomically. Two requests can both observe the same
  // unused row above; without the used_at predicate each could mint a
  // session before the other writes. Only the request that changes the row
  // owns this OTP.
  const consumed = await env.DB.prepare(
    'UPDATE login_otps SET used_at = ? WHERE id = ? AND used_at IS NULL'
  ).bind(nowISO, otp.id).run();
  if (!consumed.meta?.changes) {
    return new Response(JSON.stringify({ error: 'invalid' }), { status: 401, headers: corsHeaders() });
  }
  await releaseAttempt(env, attempt);
  return await issueSession(env, member, {}, 'email');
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
