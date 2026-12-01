'use strict';

// Google sign-in through the system browser (Plan 2 Task 7). Google refuses
// sign-in inside embedded app windows, so the app opens the flow in the
// browser with a random state of its own; the browser comes back with
// ernation://auth?code=<one-time code>&state=<that state>. The app redeems a
// code only when its state is one the app issued in the last 5 minutes, once:
// otherwise any web page could hand the app an attacker's code and sign it in
// to the attacker's account (login CSRF).
//
// A browser sign-in that failed (the Worker's Google callback refused it)
// comes back as ernation://auth?error=<refusal code>&state=<that state>: the
// app then shows the refusal on its sign-in page instead of waiting. It needs
// a pending state too, so no other page can drive the app's window.

const crypto = require('node:crypto');

const STATE_TTL_MS = 5 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes in base64url
const REFUSAL = /^[a-z-]{1,40}$/; // the Worker's Google refusal codes (shared/src/errors.ts GOOGLE_REFUSALS)

/**
 * { code, state } of an ernation://auth sign-in link, or { error, state } of a
 * failed one; else null (other hosts, paths, malformed values, or both a code and an error).
 */
function parseHandoff(value) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'ernation:' || url.hostname.toLowerCase() !== 'auth' || url.port || url.username || url.password) return null;
  if (url.pathname !== '' && url.pathname !== '/') return null;
  const codes = url.searchParams.getAll('code');
  const errors = url.searchParams.getAll('error');
  const states = url.searchParams.getAll('state');
  if (states.length !== 1 || !TOKEN.test(states[0])) return null;
  if (codes.length === 1 && errors.length === 0 && TOKEN.test(codes[0])) return { code: codes[0], state: states[0] };
  if (errors.length === 1 && codes.length === 0 && REFUSAL.test(errors[0])) return { error: errors[0], state: states[0] };
  return null;
}

/** The ernation:// argument of a launch or a second instance (Windows, Linux), else null. */
function handoffUrlIn(argv) {
  if (!Array.isArray(argv)) return null;
  return argv.find((a) => typeof a === 'string' && a.toLowerCase().startsWith('ernation:')) ?? null;
}

const newState = () => crypto.randomBytes(32).toString('base64url');

/**
 * The states of the sign-ins this app started. issue() makes a new one;
 * take(state) is true once for a pending, unexpired state (constant-time
 * compare) and forgets it. Only the newest `max` are kept.
 */
function createStateStore({ now = Date.now, random = newState, ttlMs = STATE_TTL_MS, max = 5 } = {}) {
  let pending = []; // { state, expiresAt }, oldest first

  const prune = () => {
    const t = now();
    pending = pending.filter((p) => p.expiresAt > t);
  };

  return {
    issue() {
      prune();
      const state = random();
      pending.push({ state, expiresAt: now() + ttlMs });
      if (pending.length > max) pending = pending.slice(pending.length - max);
      return state;
    },
    take(state) {
      prune();
      if (typeof state !== 'string' || !TOKEN.test(state)) return false;
      const given = Buffer.from(state);
      let found = -1;
      // Every pending state is compared, so the time taken says nothing about which one matched.
      pending.forEach((p, i) => {
        const mine = Buffer.from(p.state);
        if (mine.length === given.length && crypto.timingSafeEqual(mine, given)) found = i;
      });
      if (found < 0) return false;
      pending.splice(found, 1);
      return true;
    },
  };
}

/**
 * What to do with an ernation:// link: 'redeem' its code when the state is a
 * pending one of `store` (using it up); 'stale' for a well-formed code link
 * whose state is unknown, expired or used (the app says the sign-in timed out
 * and redeems nothing); 'failed' for a failed sign-in with a pending state
 * (using it up: the app shows the refusal); 'ignore' for anything else,
 * including a failed sign-in whose state is not pending.
 */
function handoffAction(url, store) {
  const handoff = parseHandoff(url);
  if (!handoff) return { kind: 'ignore' };
  if (handoff.error !== undefined) return store.take(handoff.state) ? { kind: 'failed', error: handoff.error } : { kind: 'ignore' };
  return store.take(handoff.state) ? { kind: 'redeem', code: handoff.code } : { kind: 'stale' };
}

/** The app's sign-in page showing a Google refusal (the web app has its text). */
const failedSignInPath = (error) => `/login?${new URLSearchParams({ error })}`;

module.exports = { STATE_TTL_MS, parseHandoff, handoffUrlIn, createStateStore, handoffAction, failedSignInPath };
