import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { b64url, bootstrapOwner, ORIGIN, type Who } from './helpers';

// When D1 fails (an outage, a quota hit), every caller still gets an answer in
// its own format, never the platform's bare error page: the REST API, /register
// and /mcp answer JSON {"error", "code": "unexpected"}, the consent page (a
// browser) answers an HTML error page. The cause goes to the Worker log only.

const down = new Proxy({} as D1Database, {
  get: () => () => {
    throw new Error('D1_ERROR: simulated outage');
  },
});

async function run(req: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as never, { ...env, DB: down } as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function expectJson500(res: Response) {
  expect(res.status).toBe(500);
  expect(res.headers.get('content-type')).toContain('application/json');
  const body = (await res.json()) as { error: string; code: string };
  expect(body.code).toBe('unexpected');
  expect(body.error).toEqual(expect.any(String));
  expect(JSON.stringify(body)).not.toContain('simulated');
}

let owner: Who;
let clientId = '';

beforeAll(async () => {
  owner = await bootstrapOwner('owner@failures.test');
  const reg = await SELF.fetch(`${ORIGIN}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.77' },
    body: JSON.stringify({ client_name: 'Arıza', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
  clientId = ((await reg.json()) as { client_id: string }).client_id;
});

describe('with D1 down', () => {
  it('the REST API answers JSON 500', async () => {
    await expectJson500(await run(new Request(`${ORIGIN}/api/tree`, { headers: { cookie: owner.cookie } })));
  });

  it('/register answers JSON 500 (its cap is checked before the provider)', async () => {
    await expectJson500(await run(new Request(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.78' },
      body: '{}',
    })));
  });

  it('/mcp answers JSON 500 for an access token', async () => {
    await expectJson500(await run(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ern_${'A'.repeat(43)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })));
  });

  it('the consent page answers an HTML error page, GET and POST', async () => {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const path = `/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${ORIGIN}/mcp` })}`;
    const responses = [
      await run(new Request(ORIGIN + path, { headers: { cookie: owner.cookie }, redirect: 'manual' })),
      await run(new Request(ORIGIN + path, {
        method: 'POST',
        headers: { cookie: owner.cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ handle: 'x', decision: 'approve' }),
        redirect: 'manual',
      })),
    ];
    for (const res of responses) {
      expect(res.status).toBe(500);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('ErNation');
      expect(html).not.toContain('simulated');
    }
  });
});
