'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSignIn } = require('../src/signin');
const { createStateStore, STATE_TTL_MS } = require('../src/handoff');

// The desktop app's Google sign-in (src/signin.js, wired by main.js): only the
// latest attempt can finish. Tekrar dene supersedes the earlier attempt and
// Vazgeç (or the page's timeout) drops it, in the shell and on the server
// (POST /auth/desktop/cancel); a hand-back for a superseded attempt never
// redeems, so the app never switches accounts.

const ORIGIN = 'https://app.example.test';
const CODE = 'C'.repeat(43);

function harness({ open = async () => {}, answer = async () => ({ status: 200 }) } = {}) {
  const opened = [];
  const posts = [];
  let seq = 0;
  let t = 1_000_000;
  const signIn = createSignIn({
    origin: ORIGIN,
    openExternal: async (url) => {
      opened.push(url);
      return open(url);
    },
    post: async (path, body) => {
      posts.push({ path, body });
      return answer(path, body);
    },
    store: createStateStore({ now: () => t, random: () => String(++seq).padStart(43, 's') }),
  });
  const stateOf = (i) => new URL(opened[i]).searchParams.get('dstate');
  /** An ernation:// link as the browser hands it over, and what the window then loads (null: nothing). */
  const receive = async (url) => {
    const action = signIn.accept(url);
    return action.kind === 'ignore' ? null : signIn.target(action);
  };
  const cancels = () => posts.filter((p) => p.path === '/auth/desktop/cancel').map((p) => p.body.state);
  const redeems = () => posts.filter((p) => p.path === '/auth/desktop/redeem').map((p) => p.body.code);
  return { signIn, opened, posts, stateOf, receive, cancels, redeems, advance: (ms) => (t += ms) };
}

test('start opens the Google flow in the browser with a fresh state and says this shell takes refusals (derror=1)', async () => {
  const h = harness();
  assert.equal(await h.signIn.start(), true);
  const url = new URL(h.opened[0]);
  assert.equal(url.origin + url.pathname, `${ORIGIN}/auth/google/start`);
  assert.deepEqual([...url.searchParams.keys()], ['desktop', 'dstate', 'derror', 'next']);
  assert.equal(url.searchParams.get('desktop'), '1');
  assert.equal(url.searchParams.get('derror'), '1');
  assert.equal(url.searchParams.get('next'), '/');
  assert.match(h.stateOf(0), /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(h.cancels(), []);
});

test('start answers false when the browser cannot be opened', async () => {
  const h = harness({ open: async () => { throw new Error('no browser'); } });
  assert.equal(await h.signIn.start(), false);
});

test('cancel, then finish in the browser: the app does not sign in (and the server was told)', async () => {
  const h = harness();
  await h.signIn.start();
  const s1 = h.stateOf(0);
  h.signIn.cancel();
  assert.deepEqual(h.cancels(), [s1]);
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${s1}`), null);
  assert.deepEqual(h.redeems(), []);
  // A second cancel has nothing left to tell.
  h.signIn.cancel();
  assert.deepEqual(h.cancels(), [s1]);
});

test('Tekrar dene, then finish the first tab: the first attempt never redeems; the latest one does', async () => {
  const h = harness();
  await h.signIn.start();
  await h.signIn.start();
  const [s1, s2] = [h.stateOf(0), h.stateOf(1)];
  assert.notEqual(s1, s2);
  assert.deepEqual(h.cancels(), [s1]);
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${s1}`), null);
  assert.deepEqual(h.redeems(), []);
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${s2}`), '/');
  assert.deepEqual(h.redeems(), [CODE]);
});

test('a refused browser sign-in loads the sign-in page with the refusal (the failed branch)', async () => {
  const h = harness();
  await h.signIn.start();
  assert.equal(await h.receive(`ernation://auth?error=google-hata&state=${h.stateOf(0)}`), '/login?error=google-hata');
  assert.deepEqual(h.redeems(), []);
  // Used up: a repeat does nothing.
  assert.equal(await h.receive(`ernation://auth?error=google-hata&state=${h.stateOf(0)}`), null);
});

test('a refusal for a cancelled attempt does nothing', async () => {
  const h = harness();
  await h.signIn.start();
  h.signIn.cancel();
  assert.equal(await h.receive(`ernation://auth?error=google-iptal&state=${h.stateOf(0)}`), null);
});

test('the redeem answer decides the page: 200 the app, 400 timed out, anything else (or no network) the generic refusal', async () => {
  for (const [answer, path] of [
    [async () => ({ status: 200 }), '/'],
    [async () => ({ status: 400 }), '/login?error=google-suresi-doldu'],
    [async () => ({ status: 500 }), '/login?error=google-hata'],
    [async () => { throw new Error('offline'); }, '/login?error=google-hata'],
  ]) {
    const h = harness({ answer });
    await h.signIn.start();
    assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${h.stateOf(0)}`), path);
  }
});

test('with no sign-in pending, any ernation:// link leaves the window alone (no page can drive it)', async () => {
  const h = harness();
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${'b'.repeat(43)}`), null);
  assert.equal(await h.receive(`ernation://auth?error=google-hata&state=${'b'.repeat(43)}`), null);
  assert.deepEqual(h.posts, []);
});

test('a failed cancel post is swallowed; the shell still refuses the attempt', async () => {
  const h = harness({ answer: async (path) => { if (path === '/auth/desktop/cancel') throw new Error('offline'); return { status: 200 }; } });
  await h.signIn.start();
  assert.doesNotThrow(() => h.signIn.cancel());
  await new Promise((r) => setImmediate(r));
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${h.stateOf(0)}`), null);
});

test('the page timed out (the state just expired): cancel still tells the server, and a late hand-back does nothing', async () => {
  const h = harness();
  await h.signIn.start();
  const s1 = h.stateOf(0);
  h.advance(STATE_TTL_MS);
  h.signIn.cancel();
  assert.deepEqual(h.cancels(), [s1]);
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${s1}`), null);
  assert.deepEqual(h.redeems(), []);
});

test('a password sign-in during the wait (the page cancels as the Google button goes away), then Google finishes: no switch', async () => {
  const h = harness();
  await h.signIn.start();
  const s1 = h.stateOf(0);
  // web/src/auth/AuthCard.tsx: the login page unmounts after the password sign-in and calls googleCancel.
  h.signIn.cancel();
  assert.deepEqual(h.cancels(), [s1]);
  assert.equal(await h.receive(`ernation://auth?code=${CODE}&state=${s1}`), null);
  assert.equal(await h.receive(`ernation://auth?error=google-hata&state=${s1}`), null);
  assert.deepEqual(h.redeems(), []);
});
