import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { decodeBase64url, fromBase64url, randomToken, sha256, textEqual, toBase64url } from './crypto';
import type { GoogleRefusal } from '@ernation/shared';
import { claimTargetSql } from '../import/users';
import { cleanName, normalizeEmail, type Role } from './http';
import { ACTIVE_USERS, BOOTSTRAP, claimInviteForNewUser } from './invites';
import { authPage, cancelledPage, cancelLookup, desktopRefusal, setDesktopFlowCookie } from './desktop';
import { newSession, setSessionCookie } from './session';
import { createPendingUser } from './signup';

// Google sign-in (spec §7): OpenID Connect authorization code flow with PKCE
// S256, state and nonce. Only an email that already has an account, or has a
// live invite, gets in; everything else goes back to /login?error=<code>.

export const google = new Hono<AppEnv>();

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

const OAUTH_COOKIE = 'ern_oauth';
const OAUTH_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/auth/google';
const OAUTH_MAX_AGE_S = 600;
/** Google's signing keys are re-read from the JWKS endpoint at most once an hour (meta.google_jwks). */
const JWKS_MS = 3_600_000;
const JWKS_META = 'google_jwks';
const MAX_NEXT = 1024;
const MAX_CODE = 2048;
const MAX_ID_TOKEN = 8192;
const MAX_TOKEN_RESPONSE = 16_384;
/** An `iat` this far in the future is still accepted (clock skew), in seconds. */
const IAT_SKEW_S = 300;

/** Short Turkish codes the login page turns into messages (src/errors.ts lists them). */
type Refusal = GoogleRefusal;

/**
 * `next` when it is a path on this origin, else "/". Only printable ASCII, one
 * leading "/" not followed by "/" or "\", and no "\" anywhere (browsers read it
 * as "/"), so "//evil", "/\evil" and absolute URLs cannot leave the site.
 */
export function safeNext(v: unknown): string {
  if (typeof v !== 'string' || v.length > MAX_NEXT) return '/';
  if (!/^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(v)) return '/';
  const base = 'https://ernation.invalid';
  return new URL(v, base).origin === base ? v : '/';
}

const enc = new TextEncoder();
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const redirectUri = (c: Context) => `${new URL(c.req.url).origin}/auth/google/callback`;

/**
 * `dstate` is set when the desktop app started the flow (start?desktop=1): its
 * own random state, which the browser hands back to the app with the one-time
 * code (auth/desktop.ts), so the app only redeems a code it asked for.
 */
type Flow = { state: string; nonce: string; verifier: string; next: string; dstate: string | null; errorLink: boolean };

/**
 * The ern_oauth cookie: state.nonce.verifier.base64url(next), plus .dstate for
 * the desktop app, plus .e when that shell takes refusals over ernation:// (start?derror=1).
 */
function readFlow(raw: string | undefined): Flow | null {
  const parts = raw?.split('.');
  if (!parts || parts.length < 4 || parts.length > 6) return null;
  const [state, nonce, verifier, next, dstate, e] = parts as [string, string, string, string, string | undefined, string | undefined];
  if (!fromBase64url(state, 32) || !fromBase64url(nonce, 32) || !fromBase64url(verifier, 32)) return null;
  if (dstate !== undefined && !fromBase64url(dstate, 32)) return null;
  if (e !== undefined && e !== 'e') return null;
  const nextBytes = decodeBase64url(next, Math.ceil((MAX_NEXT * 4) / 3));
  if (!nextBytes) return null;
  let text: string;
  try {
    text = utf8Strict.decode(nextBytes);
  } catch {
    return null;
  }
  return { state, nonce, verifier, next: safeNext(text), dstate: dstate ?? null, errorLink: e === 'e' };
}

google.get('/start', async (c) => {
  c.header('Cache-Control', 'no-store');
  const clientId = c.env.GOOGLE_CLIENT_ID;
  if (!clientId || !c.env.GOOGLE_CLIENT_SECRET) return c.redirect('/login?error=google-kapali', 302);
  // The desktop app's own state: 32 random bytes in base64url, or the request is not the app's.
  const dstate = c.req.query('desktop') === '1' ? (c.req.query('dstate') ?? '') : null;
  // This runs in the system browser: a sign-in page with a message, not raw JSON.
  if (dstate !== null && !fromBase64url(dstate, 32)) return c.redirect('/login?error=google-hata', 302);
  // A shell that shows refusals itself says so (desktop/src/signin.js); older shells send nothing.
  const errorLink = dstate !== null && c.req.query('derror') === '1';
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const next = safeNext(c.req.query('next'));
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(c),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: toBase64url(await sha256(verifier)),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  const value = `${state}.${nonce}.${verifier}.${toBase64url(enc.encode(next))}${dstate ? `.${dstate}` : ''}${errorLink ? '.e' : ''}`;
  c.header('Set-Cookie', `${OAUTH_COOKIE}=${value}; ${OAUTH_ATTRS}; Max-Age=${OAUTH_MAX_AGE_S}`, { append: true });
  return c.redirect(`${AUTH_URL}?${q}`, 302);
});

type UserRow = {
  id: string; email: string; name: string; role: Role; google_sub: string | null; disabled_at: number | null;
  status: 'active' | 'pending'; signup_via: 'password' | 'google' | null;
};

google.get('/callback', async (c) => {
  c.header('Cache-Control', 'no-store');
  // The flow cookie is single-use: every answer from here clears it.
  c.header('Set-Cookie', `${OAUTH_COOKIE}=; ${OAUTH_ATTRS}; Max-Age=0`, { append: true });
  const flow = readFlow(getCookie(c, OAUTH_COOKIE));
  // A desktop flow of a shell that asked for it hands the refusal back to the waiting app
  // (auth/desktop.ts); any other flow shows it on the sign-in page.
  const refuse = (code: Refusal) =>
    flow?.dstate && flow.errorLink ? desktopRefusal(c, code, flow.dstate) : c.redirect(`/login?error=${code}`, 302);
  // No readable flow cookie: its 10 minutes ran out (or it never came back); start over from sign-in.
  if (!flow) return refuse('google-suresi-doldu');
  const state = c.req.query('state');
  // A live flow whose state does not match is not ours to continue (CSRF, or a stale tab after a
  // newer sign-in started in this browser): a 400 page, handed to no one.
  if (!state || !(await textEqual(state, flow.state))) {
    return authPage(c, 400, {
      tr: 'Bu Google girişi artık geçerli değil: yerine yenisi başlatıldı ya da süresi doldu. Yeniden dene.',
      en: 'This Google sign-in is no longer valid: a newer one was started, or it expired. Try again.',
      href: '/login',
      link: { tr: 'Giriş yap', en: 'Log in' },
    });
  }
  if (c.req.query('error') !== undefined) return refuse('google-iptal');
  const clientId = c.env.GOOGLE_CLIENT_ID;
  const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return refuse('google-kapali');
  const code = c.req.query('code');
  if (!code || code.length > MAX_CODE) return refuse('google-hata');

  const idToken = await exchangeCode(code, flow.verifier, clientId, clientSecret, redirectUri(c));
  const jwt = idToken ? parseJwt(idToken) : null;
  // The email is read before the signature check only to batch the lookups;
  // nothing is decided on it until verifyIdToken has passed.
  const email = jwt ? normalizeEmail(jwt.claims.email) : null;
  if (!jwt || !email) return refuse('google-hata');

  const db = c.env.DB;
  const now = Date.now();
  const [jwksRow, userRes, placeholderRes, inviteRes, cancelRes] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT value FROM meta WHERE key = ?').bind(JWKS_META),
    db.prepare('SELECT id, email, name, role, google_sub, disabled_at, status, signup_via FROM users WHERE email = ?').bind(email),
    // The imported row this email claims (Notion import): a placeholder, or an unverified pending
    // request of one, which a verified sign-in with a live invite takes over.
    db.prepare(claimTargetSql('?1')).bind(email),
    // Several live invites for one email: the widest role wins (a later guest
    // invite must not downgrade a pending member invite), then the newest.
    db.prepare(
      `SELECT token_hash, page_id, role FROM invites
       WHERE email = ?1 AND used_at IS NULL AND expires_at > ?2
         AND (created_by <> ?3 OR NOT EXISTS (${ACTIVE_USERS}))
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'membership_admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,
                expires_at DESC, token_hash
       LIMIT 1`,
    ).bind(email, now, BOOTSTRAP),
    // A desktop attempt the app gave up on (Vazgeç, Tekrar dene, its wait ran out) signs nothing in.
    ...(flow.dstate ? [await cancelLookup(db, flow.dstate, now)] : []),
  ]);
  if (cancelRes?.results.length) return cancelledPage(c);
  const claims = await verifyIdToken(db, jwt, jwksRow?.results[0]?.value, clientId, flow.nonce, now);
  if (!claims) return refuse('google-hata');
  // Only a literal true: a string "true" or a missing claim is not verified.
  if (claims.email_verified !== true) return refuse('eposta-dogrulanmamis');
  const sub = claims.sub as string;

  const user = userRes?.results[0] as UserRow | undefined;
  const inv = inviteRes?.results[0] as { token_hash: string; page_id: string | null; role: Role } | undefined;
  const placeholderId = (placeholderRes?.results[0] as { id: string } | undefined)?.id ?? null;
  let sessionToken: string;
  // An unverified pending request of an imported row, with a live invite: the verified Google owner
  // claims it as the invite's account (below), not as the pending takeover.
  if (user && !(inv && user.id === placeholderId)) {
    if (user.disabled_at !== null) return refuse('hesap-kapali');
    // Account takeover guard: once linked, only that Google account signs in.
    if (user.google_sub !== null && user.google_sub !== sub) return refuse('google-hesap-farkli');
    const session = await newSession(db, user.id, 'web', now);
    // R11: a pending password request for this email, made by anyone who typed it
    // in, is not proof of the address; the verified Google owner takes the row
    // over: the password goes, every earlier session ends, the Google name stays.
    const takeover = user.status === 'pending' && user.google_sub === null && user.signup_via === 'password';
    const link = takeover
      ? [
          db.prepare(
            `UPDATE users SET google_sub = ?2, pw_hash = NULL, pw_salt = NULL, signup_via = 'google', name = ?3
             WHERE id = ?1 AND status = 'pending' AND google_sub IS NULL AND signup_via = 'password'`,
          ).bind(user.id, sub, cleanName(claims.name) ?? user.name),
          db.prepare('DELETE FROM sessions WHERE user_id = ?1 AND (SELECT google_sub FROM users WHERE id = ?1) = ?2').bind(user.id, sub),
        ]
      : [
          db.prepare('UPDATE users SET google_sub = ?2 WHERE id = ?1 AND google_sub IS NULL').bind(user.id, sub),
          db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?').bind(user.id, now),
        ];
    let inserted: D1Result | undefined;
    try {
      [, , inserted] = await db.batch([
        ...link,
        // The session exists only if, after the link, the account is still enabled and linked to this sub.
        db.prepare(
          `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client)
           SELECT ?1, ?2, ?3, ?4, ?3, 'web'
           WHERE EXISTS (SELECT 1 FROM users WHERE id = ?2 AND google_sub = ?5 AND disabled_at IS NULL)`,
        ).bind(session.hash, user.id, now, session.expiresAt, sub),
      ]);
    } catch (e) {
      // The sub is already linked to another account.
      if (String(e).includes('UNIQUE')) return refuse('google-hesap-farkli');
      throw e;
    }
    if (inserted?.meta.changes !== 1) return refuse('google-hesap-farkli');
    sessionToken = session.token;
  } else {
    const name = cleanName(claims.name) ?? cleanName(email.slice(0, email.indexOf('@'))) ?? email;
    if (!inv) {
      // No account and no invite: self sign-up, a pending account (spec §7); a placeholder
      // waiting for the email becomes that pending request (createPendingUser).
      const p = await createPendingUser(
        db,
        { email, name, pwSalt: null, pwHash: null, googleSub: sub, via: 'google' },
        c.req.header('CF-Connecting-IP') ?? 'unknown',
        now,
      );
      if (!p.ok) return refuse(p.reason === 'closed' ? 'kayit-kapali' : p.reason === 'limited' ? 'kayit-sinirli' : 'google-hesap-farkli');
      sessionToken = p.sessionToken;
    } else {
      const r = await claimInviteForNewUser(
        db,
        { hash: inv.token_hash, email, role: inv.role, pageId: inv.page_id, placeholderId },
        { name, pwSalt: null, pwHash: null, googleSub: sub },
        now,
      );
      if (!r.ok) return refuse(r.reason === 'sub_taken' ? 'google-hesap-farkli' : 'davet-kullanilmis');
      sessionToken = r.sessionToken;
    }
  }
  setSessionCookie(c, sessionToken);
  // From the desktop app: this browser session hands the app a one-time code (auth/desktop.ts),
  // once, within 2 minutes (the ern_desktop cookie binds /handoff to this callback).
  if (flow.dstate) {
    setDesktopFlowCookie(c, flow.dstate);
    return c.redirect(`/auth/desktop/handoff?dstate=${flow.dstate}`, 302);
  }
  return c.redirect(flow.next, 302);
});

/**
 * Google's short `error` code of a failed answer (e.g. invalid_grant), for the
 * Worker log: never the body itself, which may echo request details.
 */
async function googleError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (text.length > MAX_TOKEN_RESPONSE) return '-';
    const e = (JSON.parse(text) as { error?: unknown }).error;
    return typeof e === 'string' && /^[a-z_]{1,64}$/.test(e) ? e : '-';
  } catch {
    return '-';
  }
}

/** Trade the code (with the PKCE verifier) for Google's ID token; null on any failure. */
async function exchangeCode(code: string, verifier: string, clientId: string, clientSecret: string, redirect: string): Promise<string | null> {
  try {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirect,
      }).toString(),
    });
    if (!res.ok) {
      console.error(`google token endpoint: HTTP ${res.status} ${await googleError(res)}`);
      return null;
    }
    const text = await res.text();
    if (text.length > MAX_TOKEN_RESPONSE) return null;
    const body = JSON.parse(text) as { id_token?: unknown };
    return typeof body.id_token === 'string' ? body.id_token : null;
  } catch (e) {
    console.error(`google token endpoint: ${(e as Error).name}`);
    return null;
  }
}

type Jwt = { kid: string; claims: Record<string, unknown>; input: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> };

/** Split and decode a compact JWS; only RS256 with a key id is accepted. */
function parseJwt(token: string): Jwt | null {
  if (token.length > MAX_ID_TOKEN) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const json = (part: string): Record<string, unknown> | null => {
    const bytes = decodeBase64url(part, MAX_ID_TOKEN);
    if (!bytes) return null;
    try {
      const v: unknown = JSON.parse(utf8Strict.decode(bytes));
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const header = json(h);
  const claims = json(p);
  const signature = decodeBase64url(s, MAX_ID_TOKEN);
  if (!header || !claims || !signature) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  return { kid: header.kid, claims, input: enc.encode(`${h}.${p}`) as Uint8Array<ArrayBuffer>, signature };
}

type Jwk = { kid: string; n: string; e: string };

function cachedKeys(value: unknown, now: number): Jwk[] | null {
  if (typeof value !== 'string') return null;
  try {
    const v = JSON.parse(value) as { fetched_at?: unknown; keys?: unknown };
    if (typeof v.fetched_at !== 'number' || v.fetched_at > now || now - v.fetched_at >= JWKS_MS) return null;
    return Array.isArray(v.keys) ? (v.keys as Jwk[]) : null;
  } catch {
    return null;
  }
}

/** Fetch Google's RS256 signing keys and cache them in meta with fetched_at; null on failure. */
async function fetchKeys(db: D1Database, now: number): Promise<Jwk[] | null> {
  let keys: Jwk[];
  try {
    const res = await fetch(JWKS_URL, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      console.error(`google jwks: HTTP ${res.status} ${await googleError(res)}`);
      return null;
    }
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) return null;
    keys = (body.keys as Record<string, unknown>[])
      .filter((k) => k && k.kty === 'RSA' && (k.alg === undefined || k.alg === 'RS256') && (k.use === undefined || k.use === 'sig'))
      .filter((k) => typeof k.kid === 'string' && typeof k.n === 'string' && typeof k.e === 'string')
      .map((k) => ({ kid: k.kid as string, n: k.n as string, e: k.e as string }));
  } catch (e) {
    console.error(`google jwks: ${(e as Error).name}`);
    return null;
  }
  if (!keys.length) return null;
  await db
    .prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(JWKS_META, JSON.stringify({ fetched_at: now, keys }))
    .run();
  return keys;
}

/**
 * The ID token's claims when its RS256 signature is Google's and iss, aud, azp,
 * exp, iat, nonce and sub are right; else null. email_verified is left to the
 * caller (it has its own refusal).
 */
async function verifyIdToken(
  db: D1Database,
  jwt: Jwt,
  cached: unknown,
  clientId: string,
  nonce: string,
  now: number,
): Promise<Record<string, unknown> | null> {
  let keys = cachedKeys(cached, now);
  let fresh = false;
  if (!keys) {
    keys = await fetchKeys(db, now);
    fresh = true;
  }
  let jwk = keys?.find((k) => k.kid === jwt.kid);
  // Google rotated its keys inside the cache hour: read them once more.
  if (!jwk && !fresh) jwk = (await fetchKeys(db, now))?.find((k) => k.kid === jwt.kid);
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, jwt.signature, jwt.input))) return null;
  } catch {
    return null;
  }
  const c = jwt.claims;
  const nowS = now / 1000;
  if (!ISSUERS.includes(c.iss as string)) return null;
  if (c.aud !== clientId) return null;
  if (c.azp !== undefined && c.azp !== clientId) return null;
  if (typeof c.exp !== 'number' || c.exp <= nowS) return null;
  if (typeof c.iat !== 'number' || c.iat > nowS + IAT_SKEW_S) return null;
  if (typeof c.sub !== 'string' || c.sub.length === 0 || c.sub.length > 255) return null;
  if (typeof c.nonce !== 'string' || !(await textEqual(c.nonce, nonce))) return null;
  return c;
}
