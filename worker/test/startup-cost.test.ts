import { env } from 'cloudflare:test';
import { beforeEach, expect, it, vi } from 'vitest';
import { bootstrapOwner, mintToken, ORIGIN } from './helpers';

// Cold-start CPU (Plan 4 Task 0, ruling R31): the first request a fresh isolate serves pays for every
// module top level in the bundle (wrangler bundles dynamic import() into the same file, but esbuild
// wraps those modules, which run only on the first import()). Measured with scripts/startup-profile.mjs,
// the heavy top levels were the MCP connector's: zod tool schemas and the SDK's `preloadSchemas`.
// Nothing outside /mcp may build them. `z.enum` (every tool schema's top level uses it) and
// `preloadSchemas` are spied: each count is "how many times this isolate paid for it".
const built = vi.hoisted(() => ({ zod: 0, preload: 0 }));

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

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function freshWorker() {
  vi.resetModules();
  built.zod = 0;
  built.preload = 0;
  return (await import('../src/index')).default;
}

beforeEach(() => {
  built.zod = 0;
  built.preload = 0;
});

it('importing the worker entry builds no MCP schema or tool table', async () => {
  await freshWorker();
  expect(built).toEqual({ zod: 0, preload: 0 });
});

it('GET /api/health does not build them either', async () => {
  const worker = await freshWorker();
  const res = await worker.fetch!(new Request(`${ORIGIN}/api/health`) as never, env, ctx);
  expect(res.status).toBe(200);
  expect(built).toEqual({ zod: 0, preload: 0 });
});

it('the first /mcp request builds them once', async () => {
  const owner = await bootstrapOwner('owner@startup.test');
  const token = await mintToken(owner);
  const worker = await freshWorker();
  const list = () =>
    worker.fetch!(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }) as never,
      env,
      ctx,
    );
  const first = await list();
  expect(first.status).toBe(200);
  expect(await first.text()).toContain('"search"');
  expect(built.zod).toBeGreaterThan(0);
  expect(built.preload).toBe(1);
  const once = { ...built };
  expect((await list()).status).toBe(200);
  expect(built).toEqual(once);
});
