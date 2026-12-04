import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { apiCapability, apiCapabilityRow } from '../src/v1/api-capability';
import { bootstrapOwner, createTeamspace, insertPage, ORIGIN, send, type Who } from './helpers';
import { SELF } from 'cloudflare:test';

// The capabilities an access token needs on /api (Plan 7 Task 1, P7-R18/F11): one table, first
// match wins; requireUser refuses a token lacking one with 403 capability_missing.

describe('apiCapability: one case per row of the table', () => {
  const page = 'b3f1c2d4-1111-4222-8333-944455556666';
  it.each([
    ['DELETE', '/api/tokens/0c3c5b8e-6f7a-4b1c-9d2e-3f4a5b6c7d8e', []],
    ['POST', '/api/search', ['read_content']],
    ['POST', `/api/databases/${page}/query`, ['read_content']],
    ['POST', `/api/databases/${page}/rows/read`, ['read_content']],
    ['POST', '/api/pages/previews', ['read_content']],
    ['POST', '/api/pages/titles', ['read_content']],
    ['GET', '/api/users', ['read_content', 'read_user_info']],
    ['HEAD', '/api/users/manage', ['read_content', 'read_user_info']],
    ['GET', `/api/pages/${page}/threads`, ['read_content', 'read_comments']],
    ['HEAD', `/api/pages/${page}/threads/t1`, ['read_content', 'read_comments']],
    ['POST', `/api/pages/${page}/threads`, ['insert_comments']],
    ['PATCH', `/api/pages/${page}/threads/t1`, ['insert_comments']],
    ['PUT', `/api/pages/${page}/threads/t1/comments/c1`, ['insert_comments']],
    ['DELETE', `/api/pages/${page}/threads/t1`, ['insert_comments']],
    ['GET', '/api/changes', ['read_content']],
    ['HEAD', `/api/pages/${page}`, ['read_content']],
    ['POST', '/api/pages', ['update_content', 'insert_content']],
    ['PATCH', `/api/pages/${page}`, ['update_content', 'insert_content']],
    ['DELETE', `/api/pages/${page}`, ['update_content', 'insert_content']],
  ] as const)('%s %s', (method, path, caps) => {
    expect(apiCapability(method, path)).toEqual(caps);
  });

  it('Plan 6 routes not merged here yet have their rows: the Inbox needs read_comments, backlinks read_content (P7-R51)', () => {
    expect(apiCapability('GET', '/api/inbox')).toEqual(['read_content', 'read_comments']);
    expect(apiCapability('GET', '/api/inbox/count')).toEqual(['read_content']);
    expect(apiCapability('POST', '/api/inbox/read')).toEqual(['update_content', 'insert_content']);
    expect(apiCapability('POST', '/api/inbox/archive')).toEqual(['update_content', 'insert_content']);
    expect(apiCapability('GET', `/api/pages/${page}/backlinks`)).toEqual(['read_content']);
    expect(apiCapability('GET', `/api/rooms/${page}`)).toEqual(['read_content']);
    expect(apiCapability('GET', '/api/invites')).toEqual(['read_content', 'read_user_info']);
  });

  it('every mounted /api route has its own row: none falls to a default', () => {
    const routes = app.routes.filter((r) => r.path.startsWith('/api/') && r.method !== 'ALL');
    expect(routes.length).toBeGreaterThan(80);
    const missing = routes
      .map((r) => ({ name: `${r.method} ${r.path}`, row: apiCapabilityRow(r.method, r.path.replace(/:[^/]+/g, 'x1').replace(/\/\*$/, '')) }))
      .filter((r) => r.row === null)
      .map((r) => r.name);
    expect(missing).toEqual([]);
  });

  it('a trailing slash and a lower-case method read the same; look-alike paths fall to the general rows', () => {
    expect(apiCapability('post', '/api/search/')).toEqual(['read_content']);
    expect(apiCapability('GET', '/api/usersX')).toEqual(['read_content']);
    expect(apiCapability('POST', '/api/searches')).toEqual(['update_content', 'insert_content']);
    expect(apiCapability('POST', `/api/databases/${page}/query/x`)).toEqual(['update_content', 'insert_content']);
    expect(apiCapability('POST', '/api/tokens')).toEqual(['update_content', 'insert_content']);
    expect(apiCapability('GET', `/api/pages/${page}/threadsX`)).toEqual(['read_content']);
  });
});

describe('the gate on /api', () => {
  let owner: Who;
  let page = '';

  beforeAll(async () => {
    owner = await bootstrapOwner('owner@capability.test');
    const ts = await createTeamspace(owner, 'Yetenek alanı', 'open');
    page = await insertPage({ title: 'Yetenek sayfası', createdBy: owner.id, teamspace: ts });
  });

  async function tokenWith(capabilities: string[]): Promise<string> {
    const res = await send('POST', '/api/tokens', owner, { label: capabilities.join('+'), capabilities });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }
  const as = (token: string, method: string, path: string, body?: unknown) =>
    SELF.fetch(ORIGIN + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const missing = (capability: string) => ({ error: `Bu erişim anahtarının bu işlem için yeteneği yok (${capability}).`, code: 'capability_missing', params: { capability } });

  it('an insert-only token: POST /api/pages → 403 capability_missing', async () => {
    const token = await tokenWith(['insert_content']);
    const res = await as(token, 'POST', '/api/pages', { title: 'Eklenemez', parent: { kind: 'private', id: owner.id } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(missing('update_content'));
  });

  it('an update-only token: PATCH /api/pages/:id → 403 capability_missing', async () => {
    const token = await tokenWith(['update_content']);
    const res = await as(token, 'PATCH', `/api/pages/${page}`, { title: 'Değişmez' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(missing('insert_content'));
  });

  it('a read_content token: GET /api/users → 403 capability_missing {capability: read_user_info}', async () => {
    const token = await tokenWith(['read_content']);
    const res = await as(token, 'GET', '/api/users');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(missing('read_user_info'));
    // With read_user_info it reads the list.
    expect((await as(await tokenWith(['read_content', 'read_user_info']), 'GET', '/api/users')).status).toBe(200);
  });

  it('a read_content token reads through the POST reads: previews and rows/read (ruling on review m6)', async () => {
    const token = await tokenWith(['read_content']);
    const previews = await as(token, 'POST', '/api/pages/previews', { ids: [page] });
    expect(previews.status).toBe(200);
    // rows/read passes the gate: an id that is no database answers the route's own 404, not capability_missing.
    const rows = await as(token, 'POST', `/api/databases/${page}/rows/read`, { ids: [crypto.randomUUID()] });
    expect(((await rows.json()) as { code: string }).code).not.toBe('capability_missing');
  });

  it('GET /api/pages/:id/threads without read_comments → 403', async () => {
    const token = await tokenWith(['read_content']);
    const res = await as(token, 'GET', `/api/pages/${page}/threads/${crypto.randomUUID()}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(missing('read_comments'));
  });

  it('a thread write with only insert_comments passes the gate (agents write threads since Plan 7 Task 6, P7-R19)', async () => {
    const token = await tokenWith(['insert_comments']);
    const res = await as(token, 'POST', `/api/pages/${page}/threads`, { body: 'Yorum' });
    // Past the gate: the route reads the body (no initialComment).
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    // Without it the gate refuses first.
    const none = await as(await tokenWith(['read_content', 'read_comments']), 'POST', `/api/pages/${page}/threads`, { body: 'Yorum' });
    expect(await none.json()).toEqual(missing('insert_comments'));
  });

  // P7-R51: people's emails only with read_user_email, on every route that names people.
  describe('emails need read_user_email', () => {
    const json = async (res: Response) => {
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, any>;
    };
    let noEmail = '';
    let withEmail = '';
    beforeAll(async () => {
      noEmail = await tokenWith(['read_content', 'read_user_info']);
      withEmail = await tokenWith(['read_content', 'read_user_info', 'read_user_email']);
    });

    it('GET /api/users and /api/users/manage', async () => {
      for (const path of ['/api/users', '/api/users/manage']) {
        const hidden = await json(await as(noEmail, 'GET', path));
        expect(hidden.users.length).toBeGreaterThan(0);
        for (const u of hidden.users) expect(u, path).not.toHaveProperty('email');
        expect((await json(await as(withEmail, 'GET', path))).users.map((u: { email: string }) => u.email)).toContain('owner@capability.test');
      }
    });

    it('GET /api/teamspaces/:id (members)', async () => {
      const ts = (await json(await as(noEmail, 'GET', '/api/teamspaces'))).teamspaces[0].id as string;
      const hidden = await json(await as(noEmail, 'GET', `/api/teamspaces/${ts}`));
      expect(hidden.members.length).toBeGreaterThan(0);
      for (const m of hidden.members) expect(m).not.toHaveProperty('email');
      expect((await json(await as(withEmail, 'GET', `/api/teamspaces/${ts}`))).members.map((m: { email: string }) => m.email)).toContain('owner@capability.test');
    });

    it('GET /api/pages/:id/share (pending invites)', async () => {
      expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: 'davetli@capability.test', level: 'view' })).status).toBe(200);
      expect((await json(await as(noEmail, 'GET', `/api/pages/${page}/share`))).pending).toEqual([{ id: expect.any(String), level: 'view' }]);
      expect((await json(await as(withEmail, 'GET', `/api/pages/${page}/share`))).pending).toEqual([{ id: expect.any(String), email: 'davetli@capability.test', level: 'view' }]);
    });

    it('GET /api/invites (and it needs read_user_info)', async () => {
      const hidden = await json(await as(noEmail, 'GET', '/api/invites'));
      expect(hidden.invites.length).toBeGreaterThan(0);
      for (const i of hidden.invites) expect(i).not.toHaveProperty('email');
      expect((await json(await as(withEmail, 'GET', '/api/invites'))).invites.map((i: { email: string }) => i.email)).toContain('davetli@capability.test');
      expect(await (await as(await tokenWith(['read_content']), 'GET', '/api/invites')).json()).toEqual(missing('read_user_info'));
    });

    it('GET /auth/me (the token\'s own person)', async () => {
      expect((await json(await as(noEmail, 'GET', '/auth/me'))).user).not.toHaveProperty('email');
      expect((await json(await as(withEmail, 'GET', '/auth/me'))).user.email).toBe('owner@capability.test');
    });
  });

  it('the web session holds every capability', async () => {
    expect((await send('GET', '/api/users', owner)).status).toBe(200);
    expect((await send('PATCH', `/api/pages/${page}`, owner, { title: 'Oturumla değişti' })).status).toBe(200);
  });
});
