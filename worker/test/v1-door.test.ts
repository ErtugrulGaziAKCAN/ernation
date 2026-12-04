import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { beforeAll, describe, expect, it } from 'vitest';
import { fail } from '../src/auth/http';
import type { AppEnv } from '../src/env';
import worker from '../src/index';
import { v1Door } from '../src/v1/door';
import { v1OnError } from '../src/v1/errors';
import { b64url, bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// The /v1 door (Plan 7 Task 1; spec §7, §8): integration tokens only, Notion-Version, Notion's
// error object with the ErNation code, /v1/users over the list-users set, and the rate limit.

const V = '2025-09-03';
let owner: Who;
let member: Who;
let guest: Who;
let off: Who;
let pendingId = '';

async function mint(who: Who, label: string, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label, ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** A /v1 call with the token and Notion-Version (pass `version: null` to leave the header out). */
function v1(path: string, token: string | null, opts: { version?: string | null; headers?: Record<string, string> } = {}) {
  const version = opts.version === undefined ? V : opts.version;
  return SELF.fetch(ORIGIN + path, {
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(version !== null ? { 'notion-version': version } : {}),
      ...opts.headers,
    },
  });
}

type NotionErr = { object: string; status: number; code: string; message: string; request_id: string; ernation_code: string };
async function notionError(res: Response, status: number, code: string, ernation: string): Promise<NotionErr> {
  expect(res.status).toBe(status);
  expect(res.headers.get('notion-version')).toBe(V);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = (await res.json()) as NotionErr;
  expect(body).toEqual({ object: 'error', status, code, message: expect.any(String), request_id: expect.any(String), ernation_code: ernation });
  return body;
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@v1.test');
  member = await newUser(owner, 'member@v1.test', 'member');
  guest = await newUser(owner, 'guest@v1.test', 'guest');
  off = await newUser(owner, 'off@v1.test', 'member');
  await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), off.id).run();
  // A sign-up waiting for approval.
  pendingId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, name, role, status, created_at) VALUES (?, 'pending@v1.test', 'Bekleyen', 'member', 'pending', ?)`)
    .bind(pendingId, Date.now()).run();
});

describe('Notion-Version and the credential', () => {
  it('no Notion-Version → 400 missing_version; 2022-06-28 → 400 unsupported_version', async () => {
    const token = await mint(owner, 'Sürüm');
    const none = await notionError(await v1('/v1/users/me', token, { version: null }), 400, 'missing_version', 'missing_version');
    expect(none.message).toBe('Notion-Version başlığı gerekli.');
    await notionError(await v1('/v1/users/me', token, { version: '2022-06-28' }), 400, 'validation_error', 'unsupported_version');
    await notionError(await v1('/v1/users/me', token, { version: 'latest' }), 400, 'validation_error', 'unsupported_version');
    // Only a real day: month 13 or day 45 is no version.
    await notionError(await v1('/v1/users/me', token, { version: '2025-13-45' }), 400, 'validation_error', 'unsupported_version');
    await notionError(await v1('/v1/users/me', token, { version: '2026-02-30' }), 400, 'validation_error', 'unsupported_version');
    // A later version is accepted (answers stay in 2025-09-03's shapes).
    const later = await v1('/v1/users/me', token, { version: '2026-03-11' });
    expect(later.status).toBe(200);
    expect(later.headers.get('notion-version')).toBe(V);
    expect(later.headers.get('cache-control')).toBe('no-store');
  });

  it('no token, a session cookie only and a revoked token each → 401 unauthorized with ernation_code session_required', async () => {
    await notionError(await v1('/v1/users/me', null), 401, 'unauthorized', 'session_required');
    await notionError(await v1('/v1/users/me', null, { headers: { cookie: owner.cookie } }), 401, 'unauthorized', 'session_required');
    const token = await mint(owner, 'İptal');
    expect((await v1('/v1/users/me', token)).status).toBe(200);
    await env.DB.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ?').bind(Date.now(), await sha256Hex(token)).run();
    await notionError(await v1('/v1/users/me', token), 401, 'unauthorized', 'session_required');
    const unknown = `ern_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    await notionError(await v1('/v1/users/me', unknown), 401, 'unauthorized', 'session_required');
  });

  it('an OAuth-shaped bearer → 401 unauthorized with ernation_code connector_only', async () => {
    const res = await SELF.fetch(`${ORIGIN}/v1/users/me`, { headers: { authorization: `Bearer ${owner.id}:grant:secret`, 'notion-version': V } });
    await notionError(res, 401, 'unauthorized', 'connector_only');
  });

  it("a disabled member's token → 401 unauthorized (ernation_code session_required)", async () => {
    const leaving = await newUser(owner, 'leaving@v1.test', 'member');
    const token = await mint(leaving, 'Ayrılan');
    expect((await v1('/v1/users/me', token)).status).toBe(200);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), leaving.id).run();
    await notionError(await v1('/v1/users/me', token), 401, 'unauthorized', 'session_required');
  });

  it("a pending account's token → 403 restricted_resource (ernation_code account_pending)", async () => {
    const later = await newUser(owner, 'later-pending@v1.test', 'member');
    const token = await mint(later, 'Bekleyen');
    await env.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(later.id).run();
    await notionError(await v1('/v1/users/me', token), 403, 'restricted_resource', 'account_pending');
  });

  it('an unknown /v1 path → 404 invalid_request_url', async () => {
    const token = await mint(owner, 'Adres');
    const body = await notionError(await v1('/v1/nothing/here', token), 404, 'invalid_request_url', 'invalid_request_url');
    expect(body.message).toBe('Böyle bir API adresi yok.');
    await notionError(await v1('/v1', token), 404, 'invalid_request_url', 'invalid_request_url');
  });
});

describe('the error object', () => {
  // A route stub behind the real door and error handler.
  const stub = new Hono<AppEnv>();
  stub.onError(v1OnError);
  stub.use('*', v1Door);
  stub.get('/import', () => {
    throw new HTTPException(423, { res: new Response(JSON.stringify({ error: 'İçe aktarma sürüyor.', code: 'import_locked' }), { status: 423 }) });
  });
  stub.get('/locked', () => fail(409, 'page_locked'));
  stub.get('/limited', () => fail(429, 'rate_limited', { headers: { 'retry-after': '17' } }));
  stub.get('/boom', () => {
    throw new Error('secret cause');
  });
  const call = async (path: string) => stub.request(path, { headers: { authorization: `Bearer ${await mint(owner, 'Stub')}`, 'notion-version': V } }, env);

  it("a 423 import_locked from a route → {code: 'restricted_resource', status: 403, ernation_code: 'import_locked'} (Plan 8 F36, P7-R45)", async () => {
    await notionError(await call('/import'), 403, 'restricted_resource', 'import_locked');
  });

  it('a 409 page_locked → conflict_error with ernation_code page_locked', async () => {
    const body = await notionError(await call('/locked'), 409, 'conflict_error', 'page_locked');
    expect(body.message).toBe('Sayfa kilitli; önce kilidi açın.');
  });

  it('a 429 keeps its Retry-After; an unexpected error is a 500 that does not leak its cause', async () => {
    const limited = await call('/limited');
    expect(limited.headers.get('retry-after')).toBe('17');
    await notionError(limited, 429, 'rate_limited', 'rate_limited');
    const boom = await call('/boom');
    const text = await boom.clone().text();
    expect(text).not.toContain('secret cause');
    await notionError(boom, 500, 'internal_server_error', 'unexpected');
  });
});

describe('/v1/users', () => {
  type U = { object: string; id: string; type: string; name: string; avatar_url: null; person: { email?: string } };
  type List = { object: string; results: U[]; next_cursor: string | null; has_more: boolean; type: string; user: object };

  it('GET /v1/users/me with token "Atlas sunucusu" → type bot, name "Atlas sunucusu", bot.workspace_name = the workspace name', async () => {
    expect((await send('PATCH', '/api/workspace', owner, { name: 'Yetenek Çalışma Alanı' })).status).toBe(200);
    const token = await mint(member, 'Atlas sunucusu', ['read_content']);
    const id = (await env.DB.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(token)).first<{ id: string }>())!.id;
    const res = await v1('/v1/users/me', token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      object: 'user',
      id,
      type: 'bot',
      name: 'Atlas sunucusu',
      avatar_url: null,
      bot: {
        owner: { type: 'user', user: { object: 'user', id: member.id } }, workspace_name: 'Yetenek Çalışma Alanı',
        // Task 9c: the workspace's id (migration 0038) and the largest single upload (v1-shapes.test.ts).
        workspace_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        workspace_limits: { max_file_upload_size_in_bytes: expect.any(Number) },
      },
    });
  });

  it('GET /v1/users lists exactly the listable people; person.email only with read_user_email; without read_user_info → 403 restricted_resource', async () => {
    const all = (await (await v1('/v1/users', await mint(owner, 'Kişiler'))).json()) as List;
    expect(all).toMatchObject({ object: 'list', next_cursor: null, has_more: false, type: 'user', user: {} });
    const ids = all.results.map((u) => u.id);
    const listable = await env.DB.prepare(`SELECT id FROM users WHERE disabled_at IS NULL AND status = 'active' ORDER BY id`).all<{ id: string }>();
    expect(ids).toEqual(listable.results.map((r) => r.id));
    expect(ids).toEqual(expect.arrayContaining([owner.id, member.id, guest.id]));
    expect(ids).not.toContain(off.id);
    expect(ids).not.toContain(pendingId);
    const m = all.results.find((u) => u.id === member.id)!;
    expect(m).toEqual({ object: 'user', id: member.id, type: 'person', name: 'Kişi member@v1.test', avatar_url: null, person: { email: 'member@v1.test' } });

    const noEmail = (await (await v1('/v1/users', await mint(owner, 'E-postasız', ['read_content', 'read_user_info']))).json()) as List;
    expect(noEmail.results.map((u) => u.id)).toEqual(ids);
    for (const u of noEmail.results) expect(u.person).toEqual({});
    expect(JSON.stringify(noEmail)).not.toContain('"email"');

    const noInfo = await mint(owner, 'Bilgisiz', ['read_content']);
    const refused = await notionError(await v1('/v1/users', noInfo), 403, 'restricted_resource', 'capability_missing');
    expect(refused.message).toBe('Bu erişim anahtarının bu işlem için yeteneği yok (read_user_info).');
    await notionError(await v1(`/v1/users/${member.id}`, noInfo), 403, 'restricted_resource', 'capability_missing');
    // users/me needs no capability.
    expect((await v1('/v1/users/me', await mint(owner, 'Yalnız ekleme', ['insert_content']))).status).toBe(200);
  });

  it('pages by start_cursor and page_size without repeating or skipping anyone', async () => {
    const token = await mint(owner, 'Sayfalı');
    const whole = ((await (await v1('/v1/users', token)).json()) as List).results.map((u) => u.id);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = (await (await v1(`/v1/users?page_size=2${cursor ? `&start_cursor=${cursor}` : ''}`, token)).json()) as List;
      expect(page.results.length).toBeLessThanOrEqual(2);
      seen.push(...page.results.map((u) => u.id));
      expect(page.has_more).toBe(page.next_cursor !== null);
      if (!page.has_more) break;
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(whole);
    for (const q of ['page_size=0', 'page_size=101', 'page_size=x', 'start_cursor=nope']) {
      await notionError(await v1(`/v1/users?${q}`, token), 400, 'validation_error', 'invalid_request');
    }
  });

  it("a guest's token lists only itself and the people on pages shared with it", async () => {
    const ts = await createTeamspace(owner, 'Misafir alanı', 'open');
    const shared = await insertPage({ title: 'Misafirle paylaşılan', createdBy: owner.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${shared}/share`, owner, { principal: `u:${guest.id}`, level: 'view' })).status).toBe(200);
    expect((await send('PUT', `/api/pages/${shared}/share`, owner, { principal: `u:${member.id}`, level: 'edit' })).status).toBe(200);
    const token = await mint(guest, 'Misafir anahtarı');
    const list = (await (await v1('/v1/users', token)).json()) as List;
    expect(list.results.map((u) => u.id).sort()).toEqual([guest.id, member.id].sort());
    expect((await v1(`/v1/users/${member.id}`, token)).status).toBe(200);
    await notionError(await v1(`/v1/users/${owner.id}`, token), 404, 'object_not_found', 'person_not_found');
  });

  it('GET /v1/users/<disabled or pending id> → 404 object_not_found, identical to an unknown id', async () => {
    const token = await mint(owner, 'Tekil');
    const one = await v1(`/v1/users/${member.id}`, token);
    expect(one.status).toBe(200);
    expect(((await one.json()) as U).person).toEqual({ email: 'member@v1.test' });
    // Notion's 32-hex form names the same person.
    expect((await v1(`/v1/users/${member.id.replace(/-/g, '')}`, token)).status).toBe(200);
    const strip = ({ request_id: _, ...rest }: NotionErr) => rest;
    const unknown = strip(await notionError(await v1(`/v1/users/${crypto.randomUUID()}`, token), 404, 'object_not_found', 'person_not_found'));
    expect(strip(await notionError(await v1(`/v1/users/${off.id}`, token), 404, 'object_not_found', 'person_not_found'))).toEqual(unknown);
    expect(strip(await notionError(await v1(`/v1/users/${pendingId}`, token), 404, 'object_not_found', 'person_not_found'))).toEqual(unknown);
    expect(strip(await notionError(await v1('/v1/users/not-an-id', token), 404, 'object_not_found', 'person_not_found'))).toEqual(unknown);
  });
});

describe('the rate limit', () => {
  /** A counting stand-in for the API_LIMIT binding: the first `limit` calls pass. */
  function counter(limit = 180) {
    let n = 0;
    const keys: string[] = [];
    return { keys, binding: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: n++ < limit }) } };
  }
  async function run(req: Request, limiter: { limit: (o: { key: string }) => Promise<{ success: boolean }> }): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch!(req as never, { ...env, API_LIMIT: limiter } as never, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('the 181st call in a minute → 429 rate_limited with Retry-After 60', async () => {
    const token = await mint(owner, 'Sınırlı');
    const c = counter();
    const req = () => new Request(`${ORIGIN}/v1/users/me`, { headers: { authorization: `Bearer ${token}`, 'notion-version': V } });
    for (let i = 0; i < 180; i++) expect((await run(req(), c.binding)).status).toBe(200);
    const over = await run(req(), c.binding);
    expect(over.headers.get('retry-after')).toBe('60');
    const body = await notionError(over, 429, 'rate_limited', 'rate_limited');
    expect(body.message).toBe('Çok fazla istek. Bir dakika sonra yeniden deneyin.');
    // One counter per token: `t:` and 32 hex digits of its SHA-256, never the token.
    expect(new Set(c.keys)).toEqual(new Set([`t:${(await sha256Hex(token)).slice(0, 32)}`]));
    // /api and /mcp share the counter; outside /v1 the answer is ErNation's JSON.
    const api = await run(new Request(`${ORIGIN}/api/changes`, { headers: { authorization: `Bearer ${token}` } }), c.binding);
    expect(api.status).toBe(429);
    expect(api.headers.get('retry-after')).toBe('60');
    expect(await api.json()).toEqual({ error: 'Çok fazla istek. Bir dakika sonra yeniden deneyin.', code: 'rate_limited' });
    const mcp = await run(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' }), c.binding);
    expect(mcp.status).toBe(429);
  });

  it('a percent-encoded path is counted as the path Hono routes (/%61pi/changes is /api/changes)', async () => {
    const token = await mint(owner, 'Kodlu yol');
    const c = counter(0);
    const api = await run(new Request(`${ORIGIN}/%61pi/changes`, { headers: { authorization: `Bearer ${token}` } }), c.binding);
    expect(api.status).toBe(429);
    expect(await api.json()).toMatchObject({ code: 'rate_limited' });
    const v1 = await run(new Request(`${ORIGIN}/%76%31/users/me`, { headers: { authorization: `Bearer ${token}`, 'notion-version': V } }), c.binding);
    await notionError(v1, 429, 'rate_limited', 'rate_limited');
    expect(c.keys).toEqual([`t:${(await sha256Hex(token)).slice(0, 32)}`, `t:${(await sha256Hex(token)).slice(0, 32)}`]);
    // With room left, the same encoded path reaches the route.
    expect((await run(new Request(`${ORIGIN}/%61pi/changes`, { headers: { authorization: `Bearer ${token}` } }), counter().binding)).status).toBe(200);
  });

  it('made-up tokens share one bucket per client address; once spent, that address is refused before any D1 read (review m1)', async () => {
    const counts = new Map<string, number>();
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { success: n <= (key.startsWith('bad:') ? 3 : 180) };
      },
    };
    const madeUp = () => `ern_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const from = (ip: string, token: string, db: D1Database = env.DB, path = '/v1/users/me', version: string | null = V) => {
      const ctx = createExecutionContext();
      const req = new Request(`${ORIGIN}${path}`, {
        headers: { authorization: `Bearer ${token}`, ...(version ? { 'notion-version': version } : {}), 'cf-connecting-ip': ip },
      });
      return worker.fetch!(req as never, { ...env, DB: db, API_LIMIT: limiter } as never, ctx).then(async (r) => (await waitOnExecutionContext(ctx), r));
    };
    const good = await mint(owner, 'Aynı adresten');
    expect((await from('203.0.113.7', good)).status).toBe(200); // seen proving someone here
    // Answers that never authenticate the token prove nothing (rereview-2 m1): health, a 404, a /v1 400.
    const fake = madeUp();
    expect((await from('203.0.113.7', fake, env.DB, '/api/health')).status).toBe(200);
    expect((await from('203.0.113.7', fake, env.DB, '/api/nothing-here')).status).toBe(404);
    expect((await from('203.0.113.7', fake, env.DB, '/v1/users/me', null)).status).toBe(400);
    for (let i = 0; i < 3; i++) await notionError(await from('203.0.113.7', madeUp()), 401, 'unauthorized', 'session_required');
    expect(keys.filter((k) => k === 'bad:203.0.113.7')).toHaveLength(3);
    // The fourth failure spends the bucket: 429, and the address is refused for a minute.
    await notionError(await from('203.0.113.7', madeUp()), 429, 'rate_limited', 'rate_limited');
    const counted = countingDb(env.DB);
    const refused = await from('203.0.113.7', madeUp(), counted.db);
    await notionError(refused, 429, 'rate_limited', 'rate_limited');
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(counted.calls()).toBe(0);
    // The made-up token those free answers saw is refused before D1 too.
    await notionError(await from('203.0.113.7', fake, counted.db), 429, 'rate_limited', 'rate_limited');
    expect(counted.calls()).toBe(0);
    // A token this isolate saw prove someone still works from that address; other addresses are untouched.
    expect((await from('203.0.113.7', good)).status).toBe(200);
    await notionError(await from('198.51.100.9', madeUp()), 401, 'unauthorized', 'session_required');
  });

  it('an OAuth connection is counted by its userId:grantId', async () => {
    const c = counter(0);
    const res = await run(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: 'Bearer u1:g1:secret' }, body: '{}' }), c.binding);
    expect(res.status).toBe(429);
    expect(c.keys).toEqual(['u1:g1']);
  });

  it('a web session is never rate limited', async () => {
    const c = counter(0);
    expect((await run(new Request(`${ORIGIN}/api/users`, { headers: { cookie: owner.cookie } }), c.binding)).status).toBe(200);
    expect((await run(new Request(`${ORIGIN}/api/health`), c.binding)).status).toBe(200);
    expect(c.keys).toEqual([]);
  });
});
