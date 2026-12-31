// A per-email limit on wrong signup codes.
//
// Member login codes already have a per-account failure cap on top of the
// per-IP one (auth/login.js MAX_MEMBER_FAILS), because the IP cap alone doesn't
// stop a guesser who rotates addresses. Signup codes (enroll_otps) had only the
// IP cap, so a distributed guesser could take a not-yet-registered email by
// guessing its code and enrolling first (security audit run-2).
//
// Attempts are counted in failed_logins (_shared/sign-in-attempts.js) under a
// key derived from the email (a hash, so the log holds no address). At the cap the email's live signup
// codes are spent, so a guess that would have matched one stops matching.

import { claimAttempt, accountAttemptCount } from './sign-in-attempts.js';

const MAX_SIGNUP_FAILS = 10;

async function keyFor(email) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`signup:${email}`));
  return 'signup:' + [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Counts one signup-code attempt against both the IP and the email. Null
// means a cap is reached; a good code releases the attempt.
export async function claimSignupAttempt(env, { ip, maxPerIp, email }) {
  return claimAttempt(env, { ip, maxPerIp, account: await keyFor(email), maxPerAccount: MAX_SIGNUP_FAILS });
}

// Call when a claimed attempt had the wrong code. At the cap, every live code
// for the email is spent.
export async function signupAttemptFailed(env, email) {
  if (await accountAttemptCount(env, await keyFor(email)) >= MAX_SIGNUP_FAILS) {
    await env.DB.prepare('UPDATE enroll_otps SET used_at = ? WHERE email = ? AND used_at IS NULL')
      .bind(new Date().toISOString(), email).run().catch(() => {});
  }
}
