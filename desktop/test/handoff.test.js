'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHandoff, handoffUrlIn, createStateStore, handoffAction, failedSignInPath, STATE_TTL_MS } = require('../src/handoff');

const CODE = 'A'.repeat(21) + '-_' + 'z'.repeat(20); // 43 base64url characters
const STATE = 'b'.repeat(43);

test('parseHandoff returns the code and state of ernation://auth', () => {
  assert.deepEqual(parseHandoff(`ernation://auth?code=${CODE}&state=${STATE}`), { code: CODE, state: STATE });
  assert.deepEqual(parseHandoff(`ernation://auth/?state=${STATE}&code=${CODE}`), { code: CODE, state: STATE });
  assert.deepEqual(parseHandoff(`ERNATION://AUTH?code=${CODE}&state=${STATE}`), { code: CODE, state: STATE });
});

test('parseHandoff: any other scheme, host or path, or a malformed code or state → null', () => {
  for (const bad of [
    `ernation://other?code=${CODE}&state=${STATE}`,
    `ernation://auth/x?code=${CODE}&state=${STATE}`,
    `ernation://user@auth?code=${CODE}&state=${STATE}`,
    `ernation://auth:1?code=${CODE}&state=${STATE}`,
    `https://auth?code=${CODE}&state=${STATE}`,
    `ernation:auth?code=${CODE}&state=${STATE}`,
    `ernation://auth?code=${CODE}`,
    `ernation://auth?state=${STATE}`,
    'ernation://auth?code=abc&state=abc',
    `ernation://auth?code=${CODE}x&state=${STATE}`,
    `ernation://auth?code=${CODE.slice(1)}+&state=${STATE}`,
    `ernation://auth?code=${CODE}&code=${CODE}&state=${STATE}`,
    `ernation://auth?code=${CODE}&state=${STATE}&state=${STATE}`,
    'not a url',
    '',
    undefined,
    42,
  ]) {
    assert.equal(parseHandoff(bad), null, String(bad));
  }
});

test('handoffUrlIn finds the ernation:// argument of a launch or second instance', () => {
  const url = `ernation://auth?code=${CODE}&state=${STATE}`;
  assert.equal(handoffUrlIn(['C:\\ErNation\\ErNation.exe', '--allow-file-access-from-files', url]), url);
  assert.equal(handoffUrlIn(['/usr/bin/electron', '.', 'ERNATION://auth?x']), 'ERNATION://auth?x');
  assert.equal(handoffUrlIn(['ErNation.exe']), null);
  assert.equal(handoffUrlIn(undefined), null);
});

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}
let seq = 0;
const random = () => String(++seq).padStart(43, 'r');

test('createStateStore: an issued state is 43 base64url characters from 32 random bytes', () => {
  const store = createStateStore();
  const a = store.issue();
  const b = store.issue();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
});

test('createStateStore: a pending state matches once, then never again', () => {
  const c = clock();
  const store = createStateStore({ now: c.now, random });
  const s = store.issue();
  assert.equal(store.take(s), true);
  assert.equal(store.take(s), false);
});

test('createStateStore: an unknown, malformed or expired state does not match', () => {
  const c = clock();
  const store = createStateStore({ now: c.now, random });
  const s = store.issue();
  assert.equal(store.take('x'.repeat(43)), false);
  assert.equal(store.take(''), false);
  assert.equal(store.take(undefined), false);
  assert.equal(store.take(s.slice(1)), false);
  // A wrong guess does not use up the real state.
  c.advance(STATE_TTL_MS - 1);
  assert.equal(store.take(s), true);

  const late = store.issue();
  c.advance(STATE_TTL_MS);
  assert.equal(store.take(late), false);
});

test('createStateStore: the state lives for 5 minutes', () => {
  assert.equal(STATE_TTL_MS, 5 * 60 * 1000);
});

test('createStateStore: two sign-ins started in a row both work, each once; only the newest few are kept', () => {
  const c = clock();
  const store = createStateStore({ now: c.now, random, max: 3 });
  const first = store.issue();
  const second = store.issue();
  assert.equal(store.take(second), true);
  assert.equal(store.take(first), true);
  const issued = [store.issue(), store.issue(), store.issue(), store.issue()];
  assert.equal(store.take(issued[0]), false); // pushed out by the fourth
  assert.equal(store.take(issued[3]), true);
});

test('handoffAction: a link with a state this app issued is redeemed, once', () => {
  const store = createStateStore({ now: clock().now, random });
  const state = store.issue();
  const url = `ernation://auth?code=${CODE}&state=${state}`;
  assert.deepEqual(handoffAction(url, store), { kind: 'redeem', code: CODE });
  // Used: the sign-in page says it timed out, and nothing is redeemed.
  assert.deepEqual(handoffAction(url, store), { kind: 'stale' });
});

test('handoffAction: a well-formed link with an unknown or expired state is stale, never redeemed', () => {
  const c = clock();
  const store = createStateStore({ now: c.now, random });
  assert.deepEqual(handoffAction(`ernation://auth?code=${CODE}&state=${STATE}`, store), { kind: 'stale' });
  const late = store.issue();
  c.advance(STATE_TTL_MS);
  assert.deepEqual(handoffAction(`ernation://auth?code=${CODE}&state=${late}`, store), { kind: 'stale' });
});

test('handoffAction: anything that is not an ernation://auth link is ignored', () => {
  const store = createStateStore({ now: clock().now, random });
  const state = store.issue();
  for (const bad of [`ernation://other?code=${CODE}&state=${state}`, 'ernation://auth?code=abc', 'https://example.com', undefined]) {
    assert.deepEqual(handoffAction(bad, store), { kind: 'ignore' }, String(bad));
  }
  // An ignored link does not use up the state.
  assert.deepEqual(handoffAction(`ernation://auth?code=${CODE}&state=${state}`, store), { kind: 'redeem', code: CODE });
});

// A browser sign-in that failed (the Worker's Google callback refused it) hands
// the app ernation://auth?error=<code>&state=<its state>: the app shows that
// refusal on its sign-in page instead of waiting.

test('parseHandoff returns the error and state of a failed sign-in link', () => {
  assert.deepEqual(parseHandoff(`ernation://auth?error=google-hata&state=${STATE}`), { error: 'google-hata', state: STATE });
  assert.deepEqual(parseHandoff(`ernation://auth/?state=${STATE}&error=kayit-kapali`), { error: 'kayit-kapali', state: STATE });
  for (const bad of [
    `ernation://auth?error=google-hata`, // no state
    `ernation://auth?error=&state=${STATE}`,
    `ernation://auth?error=Google_Hata&state=${STATE}`, // only the Worker's lowercase slugs
    `ernation://auth?error=__proto__&state=${STATE}`,
    `ernation://auth?error=${'a'.repeat(41)}&state=${STATE}`,
    `ernation://auth?error=google-hata%0A&state=${STATE}`,
    `ernation://auth?error=a&error=b&state=${STATE}`,
    `ernation://auth?error=google-hata&code=${CODE}&state=${STATE}`, // a code and an error: neither
    `ernation://auth?error=google-hata&state=abc`,
    `ernation://other?error=google-hata&state=${STATE}`,
  ]) {
    assert.equal(parseHandoff(bad), null, bad);
  }
});

test('handoffAction: a failed sign-in with a state this app issued is shown, once; any other is ignored', () => {
  const store = createStateStore({ now: clock().now, random });
  const state = store.issue();
  const url = `ernation://auth?error=google-hata&state=${state}`;
  assert.deepEqual(handoffAction(url, store), { kind: 'failed', error: 'google-hata' });
  // The state is used up: a repeat, or a page that guesses, changes nothing in the app.
  assert.deepEqual(handoffAction(url, store), { kind: 'ignore' });
  assert.deepEqual(handoffAction(`ernation://auth?error=google-hata&state=${STATE}`, store), { kind: 'ignore' });
  // A used-up state also refuses a later code.
  assert.deepEqual(handoffAction(`ernation://auth?code=${CODE}&state=${state}`, store), { kind: 'stale' });
});

test('handoffAction: a failed sign-in after the state expired is ignored (the page already said the wait ran out)', () => {
  const c = clock();
  const store = createStateStore({ now: c.now, random });
  const state = store.issue();
  c.advance(STATE_TTL_MS);
  assert.deepEqual(handoffAction(`ernation://auth?error=google-iptal&state=${state}`, store), { kind: 'ignore' });
});

test('failedSignInPath: the sign-in page with the refusal, its code encoded', () => {
  assert.equal(failedSignInPath('google-hata'), '/login?error=google-hata');
  assert.equal(failedSignInPath('kayit-kapali'), '/login?error=kayit-kapali');
});
