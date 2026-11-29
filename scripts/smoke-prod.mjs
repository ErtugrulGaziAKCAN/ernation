#!/usr/bin/env node
// Production smoke test (Plan 1 Task 14, R24). Read-mostly: it checks the
// live Worker from outside, like a browser would, and changes only one thing:
// a throwaway member joins with an invite link the owner made for it, reads
// the tree, and is then disabled by the owner in the app (the script waits
// and checks that the member's session stops working).
//
// It never reads local files, secrets or environment credentials: the only
// input is the owner's single-use invite link, and the member's password is
// random bytes that leave this process only as the KDF output the app expects.
//
// Usage:
//   node scripts/smoke-prod.mjs [--base https://ernation.chairman-atlas.workers.dev] [--invite '<link>'] [--no-member]
// Without --invite it asks for the link (or skips the member part with --no-member).
// Run `npx wrangler tail ernation --format json` beside it to see CPU per request.
import { randomBytes, webcrypto } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const base = new URL(opt('--base') ?? 'https://ernation.chairman-atlas.workers.dev').origin;
const wantMember = !args.includes('--no-member');
const WAIT_DISABLE_MS = 10 * 60_000;

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'GEÇTİ ' : 'KALDI '} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** A request with timing; `cookie` is the member's session cookie when signed in. */
async function call(method, path, { body, cookie, redirect = 'manual' } = {}) {
  const t0 = performance.now();
  const res = await fetch(base + path, {
    method,
    redirect,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      accept: 'application/json, text/html',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, status: res.status, text, json, ms };
}

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** The browser's password KDF (shared/src/kdf.ts): PBKDF2-SHA256, 600,000 rounds, 32 bytes. */
async function deriveKey(password, saltB64) {
  const material = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await webcrypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(saltB64, 'base64url'), iterations: 600_000 },
    material,
    256,
  );
  return b64url(new Uint8Array(bits));
}

const cookieFrom = (res) => {
  const m = /(?:^|,\s*)ern_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '');
  return m && m[1] ? `ern_session=${m[1]}` : null;
};

async function signedOut() {
  const h = await call('GET', '/api/health');
  check('GET /api/health 200 {ok:true}', h.status === 200 && h.json?.ok === true, `${h.ms} ms, sürüm ${h.json?.version ?? '?'}`);
  for (const path of ['/api/tree', '/api/changes?since=0', '/auth/me', '/api/users', '/api/trash']) {
    const r = await call('GET', path);
    check(`oturumsuz GET ${path} 401`, r.status === 401 && typeof r.json?.error === 'string', `${r.status}, ${r.ms} ms`);
  }
  const nf = await call('GET', '/api/olmayan-uc');
  check('GET /api/olmayan-uc 404 JSON', nf.status === 404 && typeof nf.json?.error === 'string', `${nf.status}`);
  const login = await call('GET', '/login');
  const html = login.status === 200 && /<div id="root">/.test(login.text);
  check('GET /login sayfası yükleniyor', html, `${login.status}, ${login.ms} ms`);
  const h2 = login.res.headers;
  check('güvenlik başlıkları (frame-ancestors, nosniff, referrer)',
    /frame-ancestors 'none'/.test(h2.get('content-security-policy') ?? '') &&
      h2.get('x-content-type-options') === 'nosniff' &&
      h2.get('referrer-policy') === 'strict-origin-when-cross-origin',
    `${h2.get('content-security-policy') ?? 'CSP yok'}`);
  const g = await call('GET', '/auth/google/callback?state=x&code=y');
  check('süresi dolmuş Google akışı girişe yönlendiriyor', g.status === 302 && /\/login\?error=google-suresi-doldu/.test(g.res.headers.get('location') ?? ''), `${g.status}`);
}

async function member(invite) {
  const url = new URL(invite);
  if (url.origin !== base) throw new Error(`Davet bağlantısı ${url.origin} için; --base ${base}`);
  const token = url.hash.slice(1);
  const password = b64url(randomBytes(24));
  const salt = b64url(randomBytes(16));
  const name = `Smoke ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
  const join = await call('POST', '/auth/join', { body: { token, name, key: await deriveKey(password, salt), salt } });
  let cookie = cookieFrom(join.res);
  check('davetle katılım 200 + oturum çerezi', join.status === 200 && !!cookie, `${join.status}, ${join.ms} ms ${join.json?.error ?? ''}`);
  if (!cookie) return;
  const me = await call('GET', '/auth/me', { cookie });
  const email = me.json?.user?.email;
  check('GET /auth/me 200', me.status === 200 && !!email, `${me.ms} ms, rol ${me.json?.user?.role ?? '?'}`);

  // Sign out, then in again with the same password: the login path (KDF salt, key check, session).
  await call('POST', '/auth/logout', { body: {}, cookie });
  const s = await call('GET', `/auth/salt?email=${encodeURIComponent(email)}`);
  const login = await call('POST', '/auth/login', { body: { email, key: await deriveKey(password, s.json?.salt ?? salt) } });
  cookie = cookieFrom(login.res);
  check('şifreyle giriş 200', login.status === 200 && !!cookie, `${login.status}, ${login.ms} ms`);
  if (!cookie) return;

  const tree = await call('GET', '/api/tree', { cookie });
  const t = tree.json;
  check('GET /api/tree 200', tree.status === 200 && Array.isArray(t?.pages) && Array.isArray(t?.teamspaces) && typeof t?.seq === 'number',
    `${tree.ms} ms, ${t?.pages?.length ?? '?'} sayfa, ${t?.teamspaces?.length ?? '?'} teamspace`);
  const ch = await call('GET', `/api/changes?since=${t?.seq ?? 0}`, { cookie });
  check('GET /api/changes boşta 200', ch.status === 200 && Array.isArray(ch.json?.changes), `${ch.ms} ms, ${ch.json?.changes?.length ?? '?'} değişiklik`);

  console.log(`\nŞimdi sahip olarak uygulamada Ayarlar › Kişiler'den "${name}" (${email}) kişisini devre dışı bırakın.`);
  console.log('Betik bunu bekliyor ve kişinin oturumunun kapandığını denetleyecek (en çok 10 dk)…');
  const until = Date.now() + WAIT_DISABLE_MS;
  let status = 200;
  while (Date.now() < until) {
    status = (await call('GET', '/auth/me', { cookie })).status;
    if (status === 401) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  check('devre dışı bırakılan kişinin oturumu 401', status === 401, `${status}`);
  if (status === 401) {
    const again = await call('POST', '/auth/login', { body: { email, key: await deriveKey(password, s.json?.salt ?? salt) } });
    check('devre dışı kişi yeniden giremiyor', again.status === 401, `${again.status}`);
  }
}

console.log(`ErNation canlı duman testi: ${base}\n`);
await signedOut();
if (wantMember) {
  let invite = opt('--invite');
  if (!invite) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    invite = (await rl.question("\nSahibin bu test için oluşturduğu üye davet bağlantısı (boş: atla): ")).trim();
    rl.close();
  }
  if (invite) await member(invite);
  else console.log('Üye adımları atlandı.');
}
console.log(`\n${results.length - failed}/${results.length} denetim geçti.`);
process.exit(failed ? 1 : 0);
