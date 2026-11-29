import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { beforeAll, describe, expect, it } from 'vitest';
import { CONSENT_COLORS } from '@ernation/shared';
import { b64url, bootstrapOwner, createTeamspace, newUser, ORIGIN, send, type Who } from './helpers';
import { ok, rpc } from './mcp-helpers';

// OAuth 2.1 for the Claude app's custom connector (Task 17): dynamic client
// registration, ErNation's own consent page behind the ErNation session, PKCE
// code exchange, then /mcp as the person who allowed it. A connection is an
// agent: no tokens, invites, roles or passwords (R11/R12). Revoking it in
// Settings › Connections, or disabling the account, ends it at once.

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

let owner: Who;
let member: Who;
let genel = '';

type Client = { client_id: string };

/** A fresh caller address per registration, so the per-address daily cap does not bite the other tests. */
const someIp = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID().slice(0, 8)}`;

async function register(name = 'Claude', ip = someIp(), origin = ORIGIN): Promise<Client> {
  const res = await SELF.fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Client;
}

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

const authorizePath = (client: Client, challenge: string, state = 'durum-123', origin = ORIGIN) =>
  `/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    resource: `${origin}/mcp`,
  })}`;

const cookiesFrom = (res: Response) =>
  res.headers.getSetCookie().map((c) => c.split(';')[0]!).filter((c) => !c.endsWith('='));

/** GET the consent page as `who`: its HTML, the form handle and the browser-binding cookie. */
async function consentPage(who: Who, path: string, origin = ORIGIN) {
  const res = await SELF.fetch(origin + path, { headers: { cookie: who.cookie }, redirect: 'manual' });
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '';
  return { res, html, handle, cookies: cookiesFrom(res) };
}

async function decide(who: Who, path: string, page: { handle: string; cookies: string[] }, decision: 'approve' | 'deny', origin = ORIGIN) {
  return SELF.fetch(origin + path, {
    method: 'POST',
    headers: { cookie: [who.cookie, ...page.cookies].join('; '), 'content-type': 'application/x-www-form-urlencoded', origin },
    body: new URLSearchParams({ handle: page.handle, decision }),
    redirect: 'manual',
  });
}

async function exchange(client: Client, code: string, verifier: string, origin = ORIGIN) {
  const res = await SELF.fetch(`${origin}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${origin}/mcp` }),
  });
  return { status: res.status, body: (await res.json()) as { access_token: string; refresh_token: string; error?: string } };
}

async function refresh(client: Client, refreshToken: string) {
  const res = await SELF.fetch(`${ORIGIN}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.client_id }),
  });
  return { status: res.status, body: (await res.json()) as { access_token?: string; error?: string } };
}

/** The whole flow for `who`: register, consent, allow, exchange. */
async function connect(who: Who, name = 'Claude', origin = ORIGIN) {
  const client = await register(name, someIp(), origin);
  const { verifier, challenge } = await pkce();
  const path = authorizePath(client, challenge, 'durum-123', origin);
  const page = await consentPage(who, path, origin);
  expect(page.res.status, page.res.headers.get('location') ?? '').toBe(200);
  const res = await decide(who, path, page, 'approve', origin);
  expect(res.status).toBe(302);
  const to = new URL(res.headers.get('location')!);
  const code = to.searchParams.get('code')!;
  const tokens = await exchange(client, code, verifier, origin);
  expect(tokens.status, JSON.stringify(tokens.body)).toBe(200);
  return { client, ...tokens.body };
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@oauth.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@oauth.test', 'member');
});

describe('discovery and registration', () => {
  it('publishes authorization server metadata with ErNation’s endpoints', async () => {
    const res = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      registration_endpoint: `${ORIGIN}/register`,
    });
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('registers a client dynamically', async () => {
    const client = await register('Claude');
    expect(client.client_id).toMatch(/\S{8,}/);
  });
});

describe('registration caps (KV writes are a daily quota)', () => {
  const tryRegister = (ip: string) =>
    SELF.fetch(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ client_name: 'Sel', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
    });
  const day = () => new Date().toISOString().slice(0, 10);
  const global = async () => Number(await env.DB.prepare(`SELECT n FROM register_quota WHERE day = ? AND key = 'all'`).bind(day()).first('n') ?? 0);

  it('one address gets 10 registrations a day; the rest are 429 and do not count toward everyone’s cap', async () => {
    const ip = '203.0.113.7';
    for (let i = 0; i < 10; i++) expect((await tryRegister(ip)).status).toBe(201);
    const before = await global();
    const refused = await tryRegister(ip);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(86_400);
    expect(((await refused.json()) as { error: string }).error).toBe('temporarily_unavailable');
    expect((await tryRegister(ip)).status).toBe(429);
    expect(await global()).toBe(before);
    // Nothing was stored in KV for the refused ones: another address still registers.
    expect((await tryRegister('203.0.113.8')).status).toBe(201);
  });

  it('everyone together gets 100 a day', async () => {
    await env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?1, 'all', 99) ON CONFLICT (day, key) DO UPDATE SET n = 99`).bind(day()).run();
    expect((await tryRegister('203.0.113.20')).status).toBe(201);
    const refused = await tryRegister('203.0.113.21');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
    // Existing connections keep working: only registration is capped. Reset for the other tests.
    await env.DB.prepare(`DELETE FROM register_quota WHERE key = 'all'`).run();
  });
});

describe('the consent page', () => {
  it('sends a signed-out person to the sign-in page and back', async () => {
    const client = await register();
    const path = authorizePath(client, (await pkce()).challenge);
    const res = await SELF.fetch(ORIGIN + path, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/login?next=${encodeURIComponent(path)}`);
  });

  it('shows the client name (escaped), where access goes and both choices in Turkish and English', async () => {
    const client = await register('<img src=x onerror=alert(1)> Ajan');
    const page = await consentPage(member, authorizePath(client, (await pkce()).challenge));
    expect(page.res.status).toBe(200);
    expect(page.res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.html).not.toContain('<img src=x');
    expect(page.html).toContain('&#60;img src=x onerror=alert(1)&#62; Ajan');
    expect(page.html).toContain('claude.ai');
    expect(page.html).toContain('İzin ver');
    expect(page.html).toContain('Reddet');
    expect(page.html).toContain('Allow');
    expect(page.html).toContain('Deny');
    expect(page.html).toContain('member@oauth.test');
    expect(page.handle).not.toBe('');
  });

  it('draws with the web app’s theme tokens, light and dark; Deny’s border is a 3:1 control colour', async () => {
    const client = await register();
    const { html } = await consentPage(member, authorizePath(client, (await pkce()).challenge));
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const [light, dark] = style.split('@media (prefers-color-scheme:dark)');
    for (const [role, value] of Object.entries(CONSENT_COLORS.light)) expect(light, role).toContain(`--${role}:${value};`);
    for (const [role, value] of Object.entries(CONSENT_COLORS.dark)) expect(dark, role).toContain(`--${role}:${value};`);
    // Only the token values: no other colour literal in the page's CSS.
    const literals = new Set(style.match(/#[0-9a-f]{6}\b/gi));
    const known = new Set([...Object.values(CONSENT_COLORS.light), ...Object.values(CONSENT_COLORS.dark)]);
    expect([...literals].filter((c) => !known.has(c))).toEqual([]);
    expect(style).toMatch(/button\{[^}]*border:1px solid var\(--control\)/);
  });

  it('the error pages are HTML with nosniff, also when the server fails', async () => {
    const bad = await consentPage(member, '/authorize?response_type=code');
    expect(bad.res.status).toBe(400);
    expect(bad.res.headers.get('content-type')).toContain('text/html');
    expect(bad.res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('Deny sends the client back with access_denied and stores no connection', async () => {
    const client = await register('Reddedilen');
    const path = authorizePath(client, (await pkce()).challenge, 'durum-red');
    const page = await consentPage(member, path);
    const res = await decide(member, path, page, 'deny');
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('location')!);
    expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
    expect(to.searchParams.get('error')).toBe('access_denied');
    expect(to.searchParams.get('state')).toBe('durum-red');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?').bind(client.client_id).first('n');
    expect(n).toBe(0);
  });

  it('refuses a decision posted from another site or without the session', async () => {
    const client = await register();
    const path = authorizePath(client, (await pkce()).challenge);
    const page = await consentPage(member, path);
    const cross = await SELF.fetch(ORIGIN + path, {
      method: 'POST',
      headers: { cookie: [member.cookie, ...page.cookies].join('; '), 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      body: new URLSearchParams({ handle: page.handle, decision: 'approve' }),
      redirect: 'manual',
    });
    expect(cross.status).toBe(403);
    const signedOut = await SELF.fetch(ORIGIN + path, {
      method: 'POST',
      headers: { cookie: page.cookies.join('; '), 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: new URLSearchParams({ handle: page.handle, decision: 'approve' }),
      redirect: 'manual',
    });
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('location')).toMatch(/^\/login\?next=/);
  });
});

describe('refused authorization requests', () => {
  async function registerConfidential(): Promise<Client> {
    const res = await SELF.fetch(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': someIp() },
      body: JSON.stringify({ client_name: 'Gizli istemci', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as Client;
  }
  const pathWith = (client: Client, extra: Record<string, string>) =>
    `/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', ...extra })}`;
  const noConsent = async (path: string) => {
    const res = await SELF.fetch(ORIGIN + path, { headers: { cookie: member.cookie }, redirect: 'manual' });
    const body = res.status === 200 ? await res.text() : '';
    expect(body).not.toContain('name="handle"');
    return res;
  };

  it('needs PKCE with S256 from every client: none and plain are refused, a confidential client included', async () => {
    for (const client of [await register(), await registerConfidential()]) {
      for (const extra of [{}, { code_challenge: 'a'.repeat(43), code_challenge_method: 'plain' }] as Record<string, string>[]) {
        const res = await noConsent(pathWith(client, extra));
        if (res.status === 302) {
          const to = new URL(res.headers.get('location')!);
          expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
          expect(to.searchParams.get('error')).toBe('invalid_request');
        } else {
          expect(res.status).toBe(400);
        }
      }
    }
  });

  it('a redirect URI the client did not register is shown as an error here, never redirected to', async () => {
    const client = await register();
    const res = await noConsent(pathWith(client, { redirect_uri: 'https://evil.example/cb', code_challenge: (await pkce()).challenge, code_challenge_method: 'S256' }));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  it('a decision without the browser-binding cookie, or with Origin: null, is refused', async () => {
    const client = await register();
    const path = authorizePath(client, (await pkce()).challenge);
    const page = await consentPage(member, path);
    const post = (cookies: string[], origin: string) =>
      SELF.fetch(ORIGIN + path, {
        method: 'POST',
        headers: { cookie: [member.cookie, ...cookies].join('; '), 'content-type': 'application/x-www-form-urlencoded', origin },
        body: new URLSearchParams({ handle: page.handle, decision: 'approve' }),
        redirect: 'manual',
      });
    const unbound = await post([], ORIGIN);
    expect(unbound.status).toBe(400);
    expect(await unbound.text()).toContain('süresi doldu');
    expect((await post(page.cookies, 'null')).status).toBe(403);
    // The page itself still works for its own browser.
    expect((await post(page.cookies, ORIGIN)).status).toBe(302);
  });

  it('scopes are ignored: the token carries none whatever the client asked', async () => {
    const client = await register();
    const { verifier, challenge } = await pkce();
    const path = `${authorizePath(client, challenge)}&scope=${encodeURIComponent('admin pages:write')}`;
    const page = await consentPage(member, path);
    expect(page.html).toContain('ErNation izin kapsamı (scope) kullanmaz');
    const res = await decide(member, path, page, 'approve');
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    const tokens = await exchange(client, code, verifier);
    expect(tokens.status).toBe(200);
    expect((tokens.body as { scope?: string }).scope ?? '').toBe('');
  });
});

describe('an OAuth connection', () => {
  it('runs MCP tools as the person who allowed it, and logs its writes with the client name', async () => {
    const { access_token } = await connect(member, 'Claude');
    const me = await ok(access_token, 'get-self');
    expect(me).toMatchObject({ id: member.id, email: 'member@oauth.test', connection: 'Claude — OAuth' });
    const grant = (await env.DB.prepare('SELECT id, client_name FROM oauth_grants WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(member.id)
      .first<{ id: string; client_name: string }>())!;
    expect(grant.client_name).toBe('Claude');
    const created = await ok(access_token, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'OAuth sayfası' }] });
    const row = await env.DB.prepare('SELECT actor_id, via FROM changes WHERE page_id = ? AND kind = ?').bind(created.pages[0].id, 'create').first();
    expect(row).toEqual({ actor_id: member.id, via: `o:${grant.id}` });
  });

  it('is an agent: no access tokens, invites, roles or passwords through the REST API', async () => {
    const { access_token } = await connect(member);
    const auth = { authorization: `Bearer ${access_token}` };
    const mint = await send('POST', '/api/tokens', null, { label: 'Kaçak' }, auth);
    expect(mint.status).toBe(403);
    expect(((await mint.json()) as { code: string }).code).toBe('connector_only');
    expect((await send('POST', '/auth/invite', null, { email: 'x@oauth.test', role: 'member' }, auth)).status).toBe(403);
    expect((await send('PATCH', `/api/users/${member.id}`, null, { role: 'owner' }, auth)).status).toBe(403);
    expect((await send('GET', '/api/tree', null, undefined, auth)).status).toBe(403);
  });

  it('is listed in Settings › Connections and revoking it ends it at once, refresh included', async () => {
    const { access_token, refresh_token, client } = await connect(member, 'Claude Desktop');
    expect((await rpc(access_token, 'tools/list')).status).toBe(200);
    const list = await send('GET', '/api/connections', member);
    expect(list.status).toBe(200);
    const apps = (await list.json()) as { id: string; name: string; created_at: number; last_used_at: number | null }[];
    const app = apps.find((a) => a.name === 'Claude Desktop')!;
    expect(app).toBeTruthy();
    // Someone else cannot see or revoke it; neither can a connection itself.
    expect(((await (await send('GET', '/api/connections', owner)).json()) as unknown[]).some((a: any) => a.id === app.id)).toBe(false);
    expect((await send('DELETE', `/api/connections/${app.id}`, owner)).status).toBe(404);
    expect((await send('GET', '/api/connections', null, undefined, { authorization: `Bearer ${access_token}` })).status).toBe(403);
    expect((await send('DELETE', `/api/connections/${app.id}`, member)).status).toBe(200);
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
    expect((await refresh(client, refresh_token)).status).toBe(400);
    expect(((await (await send('GET', '/api/connections', member)).json()) as { id: string }[]).some((a) => a.id === app.id)).toBe(false);
  });

  it('a connection kept alive only by refreshing stays listed, so it can always be revoked', async () => {
    const { refresh_token, client } = await connect(member, 'Yalnız yenileyen');
    const row = (await env.DB.prepare('SELECT id FROM oauth_grants WHERE client_id = ?').bind(client.client_id).first<{ id: string }>())!;
    // No tool call for 31 days (beyond the listing's idle window), then a refresh.
    const old = Date.now() - 31 * 86_400_000;
    await env.DB.prepare('UPDATE oauth_grants SET created_at = ?2, last_used_at = ?2 WHERE id = ?1').bind(row.id, old).run();
    expect((await refresh(client, refresh_token)).status).toBe(200);
    const apps = (await (await send('GET', '/api/connections', member)).json()) as { id: string }[];
    expect(apps.map((a) => a.id)).toContain(row.id);
  });

  it('a disabled account’s connection is refused at once', async () => {
    const leaving = await newUser(owner, 'leaving@oauth.test', 'member');
    const { access_token } = await connect(leaving);
    expect((await ok(access_token, 'get-self')).id).toBe(leaving.id);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), leaving.id).run();
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
  });

  it('works on every hostname of the Worker: the consent helpers are the request’s own provider', async () => {
    // The first hostname's provider has already served this isolate (the tests above); a second
    // hostname (a preview URL or custom domain) must bind its grants to its own /mcp.
    const other = 'https://second-host.ernation.test';
    expect((await consentPage(member, '/authorize?response_type=code', ORIGIN)).res.status).toBe(400);
    const { access_token } = await connect(member, 'Claude', other);
    const res = await SELF.fetch(`${other}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    // Its token is for the second hostname's /mcp only.
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
  });

  it('a token for another resource or a made-up one is refused', async () => {
    expect((await rpc('aaa:bbb:ccc', 'tools/list')).status).toBe(401);
    expect((await rpc('not-a-token', 'tools/list')).status).toBe(401);
  });
});

describe('KV use (spec §12: free plan 1,000 writes and 100,000 reads a day)', () => {
  it('counts KV operations per registration, authorization, refresh and /mcp call', async () => {
    const ops = { get: 0, put: 0, delete: 0, list: 0 };
    const kv = new Proxy(env.OAUTH_KV, {
      get(target, prop) {
        const v = Reflect.get(target, prop);
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          if (prop in ops) ops[prop as keyof typeof ops]++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const run = async (req: Request) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(req as never, { ...env, OAUTH_KV: kv, OAUTH_PROVIDER: undefined } as never, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const step = async <T>(f: () => Promise<T>) => {
      for (const k of Object.keys(ops)) ops[k as keyof typeof ops] = 0;
      const out = await f();
      return { out, ops: { ...ops } };
    };
    const reg = await step(async () => {
      const res = await run(new Request(`${ORIGIN}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': someIp() },
        body: JSON.stringify({ client_name: 'Ölçüm', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
      }));
      return (await res.json()) as Client;
    });
    const client = reg.out;
    const { verifier, challenge } = await pkce();
    const path = authorizePath(client, challenge);
    const consent = await step(async () => {
      const res = await run(new Request(ORIGIN + path, { headers: { cookie: member.cookie }, redirect: 'manual' }));
      const html = await res.text();
      return { handle: /name="handle" value="([^"]+)"/.exec(html)![1]!, cookies: cookiesFrom(res) };
    });
    const approve = await step(async () => {
      const res = await run(new Request(ORIGIN + path, {
        method: 'POST',
        headers: { cookie: [member.cookie, ...consent.out.cookies].join('; '), 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
        body: new URLSearchParams({ handle: consent.out.handle, decision: 'approve' }),
        redirect: 'manual',
      }));
      return new URL(res.headers.get('location')!).searchParams.get('code')!;
    });
    const token = await step(async () => {
      const res = await run(new Request(`${ORIGIN}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: approve.out, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
      }));
      return (await res.json()) as { access_token: string; refresh_token: string };
    });
    const mcp = await step(async () =>
      run(new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token.out.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })),
    );
    expect(mcp.out.status).toBe(200);
    const again = await step(async () => {
      const res = await run(new Request(`${ORIGIN}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.out.refresh_token, client_id: client.client_id }),
      }));
      expect(res.status).toBe(200);
    });
    const tokenOnly = await step(async () => {
      const t = await send('POST', '/api/tokens', member, { label: 'KV ölçümü' });
      const { token: ern } = (await t.json()) as { token: string };
      for (const k of Object.keys(ops)) ops[k as keyof typeof ops] = 0;
      return run(new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${ern}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }));
    });
    const table = { register: reg.ops, consentPage: consent.ops, approve: approve.ops, codeExchange: token.ops, mcpCallOAuth: mcp.ops, refresh: again.ops, mcpCallAccessToken: tokenOnly.ops };
    console.log('OAuth KV ops', JSON.stringify(table));
    const writes = (o: typeof ops) => o.put + o.delete;
    // One whole connection costs a handful of writes; a call costs no write at all.
    expect(writes(reg.ops) + writes(consent.ops) + writes(approve.ops) + writes(token.ops)).toBeLessThanOrEqual(10);
    expect(writes(again.ops)).toBeLessThanOrEqual(4);
    expect(writes(mcp.ops)).toBe(0);
    expect(tokenOnly.ops).toEqual({ get: 0, put: 0, delete: 0, list: 0 });
  });
});

describe('pending accounts', () => {
  it('an OAuth connection stops working once the account is pending', async () => {
    const person = await newUser(owner, 'pending-oauth@oauth.test', 'member');
    const { access_token } = await connect(person, 'Claude');
    expect((await rpc(access_token, 'tools/list')).status).toBe(200);
    await env.DB.prepare("UPDATE users SET status = 'pending' WHERE id = ?").bind(person.id).run();
    expect((await rpc(access_token, 'tools/list')).status).toBe(401);
  });
});
