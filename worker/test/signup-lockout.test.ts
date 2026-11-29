import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOwner, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { rpc } from './mcp-helpers';

let owner: Who;
beforeAll(async () => {
  owner = await bootstrapOwner('owner-lock@example.com');
});

async function pendingUser(): Promise<Who> {
  const guest = await newUser(owner, 'wait@example.com', 'guest');
  await env.DB.prepare("UPDATE users SET status = 'pending' WHERE id = ?").bind(guest.id).run();
  return guest;
}

describe('pending accounts', () => {
  it('pending account is locked out of every app endpoint', async () => {
    const who = await pendingUser();
    const calls: [string, string, unknown?][] = [
      ['GET', '/api/tree'],
      ['GET', '/api/users'],
      ['GET', '/api/users/manage'],
      ['POST', '/api/pages', { title: 'x' }],
      ['POST', '/api/tokens', { label: 'x' }],
      ['GET', '/api/teamspaces'],
      ['GET', '/api/changes?since=0'],
    ];
    for (const [m, p, b] of calls) {
      const res = await send(m, p, who, b);
      expect(res.status, `${m} ${p}`).toBe(403);
      expect(((await res.json()) as { code: string }).code, `${m} ${p}`).toBe('account_pending');
    }
    const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
    const reg = await SELF.fetch(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: `${ORIGIN}/mcp` });
    const auth = await send('GET', `/authorize?${query}`, who);
    expect(auth.status).toBe(403);
    expect(auth.headers.get('content-type')).toContain('text/html');

    const me = await send('GET', '/auth/me', who);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { status: string } }).user.status).toBe('pending');
    expect((await send('POST', '/auth/logout-all', who, {})).status).toBe(200);
    expect((await send('POST', '/auth/logout', who, {})).status).toBe(200);
  });

  it('a token minted before the account became pending stops working', async () => {
    const guest = await newUser(owner, 'tok@example.com', 'member');
    const token = await mintToken(guest);
    const ok = await send('GET', '/api/tree', null, undefined, { authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    await env.DB.prepare("UPDATE users SET status = 'pending' WHERE id = ?").bind(guest.id).run();
    const res = await send('GET', '/api/tree', null, undefined, { authorization: `Bearer ${token}` });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('account_pending');
  });

  it('a pending account is refused on /mcp with its access token', async () => {
    const person = await newUser(owner, 'mcp@example.com', 'member');
    const token = await mintToken(person);
    expect((await rpc(token, 'tools/list')).status).toBe(200);
    await env.DB.prepare("UPDATE users SET status = 'pending' WHERE id = ?").bind(person.id).run();
    expect((await rpc(token, 'tools/list')).status).toBe(401);
  });
});
