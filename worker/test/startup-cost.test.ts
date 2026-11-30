import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { bootstrapOwner, mintToken, ORIGIN } from './helpers';

// Cold-start CPU (Plan 4 Task 0, rulings R31, P4-R46). Cloudflare counts a Worker's global-scope
// evaluation against the 1 s startup limit, not against the 10 ms CPU of a request, so everything a
// fresh isolate would otherwise do on its first request is done at global scope:
//  - the MCP connector's zod schemas and the SDK's `preloadSchemas` (Plan 3: ~20 ms in Node);
//  - one pass of the whole request path over /api/health (Hono's matcher compile, the OAuth
//    provider's setup, the first JSON Response): 5.5 ms in Node on the first request against 0.2 warm.
//
// Why these tests count work instead of timing it: workerd's timer in the test pool has 1 ms
// resolution and does not advance across microtasks, and process.cpuUsage is not implemented there,
// so a "first request costs about a warm one" assertion would always pass. The Node measurement is
// `node worker/scripts/first-request.mjs` (first vs warm CPU of /api/health and /api/tree; numbers in
// spec §12). The counters: `z.enum` (every tool schema's top level uses it), `preloadSchemas`, and
// the provider's `fetch` (one call is the warm-up pass).
const built = vi.hoisted(() => ({ zod: 0, preload: 0, provider: 0 }));

vi.mock('zod', async (importOriginal) => {
  const real = await importOriginal<typeof import('zod')>();
  return {
    ...real,
    z: {
      ...real.z,
      enum: (...a: Parameters<typeof real.z.enum>) => {
        built.zod++;
        return real.z.enum(...a);
      },
    },
  };
});
vi.mock('@modelcontextprotocol/server', async (importOriginal) => {
  const real = await importOriginal<typeof import('@modelcontextprotocol/server')>();
  return {
    ...real,
    preloadSchemas: (...a: Parameters<typeof real.preloadSchemas>) => {
      built.preload++;
      return real.preloadSchemas(...a);
    },
  };
});
vi.mock('@cloudflare/workers-oauth-provider', async (importOriginal) => {
  const real = await importOriginal<typeof import('@cloudflare/workers-oauth-provider')>();
  class Counting<E> extends real.OAuthProvider<E> {
    fetch(...a: Parameters<InstanceType<typeof real.OAuthProvider<E>>['fetch']>) {
      built.provider++;
      return super.fetch(...a);
    }
  }
  return { ...real, OAuthProvider: Counting };
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function freshWorker() {
  vi.resetModules();
  built.zod = built.preload = built.provider = 0;
  const worker = (await import('../src/index')).default;
  // The warm-up is async (provider, Hono and the Response resolve on microtasks); wait for it.
  await vi.waitFor(() => expect(built.provider).toBe(1));
  return worker;
}

it('importing the worker entry builds the MCP schemas once, at global scope', async () => {
  await freshWorker();
  expect(built.zod).toBeGreaterThan(0);
  expect(built.preload).toBe(1);
});

it('importing the worker entry runs one warm-up pass of the request path', async () => {
  await freshWorker();
  expect(built.provider).toBe(1);
});

it('GET /api/health and the first /mcp request build no schema again', async () => {
  const owner = await bootstrapOwner('owner@startup.test');
  const token = await mintToken(owner);
  const worker = await freshWorker();
  const atImport = { zod: built.zod, preload: built.preload };

  const health = await worker.fetch!(new Request(`${ORIGIN}/api/health`) as never, env, ctx);
  expect(health.status).toBe(200);
  expect({ zod: built.zod, preload: built.preload }).toEqual(atImport);

  const list = await worker.fetch!(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }) as never,
    env,
    ctx,
  );
  expect(list.status).toBe(200);
  expect(await list.text()).toContain('"search"');
  expect({ zod: built.zod, preload: built.preload }).toEqual(atImport);
});
