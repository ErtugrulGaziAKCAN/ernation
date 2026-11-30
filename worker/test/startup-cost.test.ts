import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { bootstrapOwner, mintToken, ORIGIN } from './helpers';

// Cold-start CPU (Plan 4 Task 0, rulings R31, P4-R46, P4-R58). Cloudflare counts a Worker's global-scope
// evaluation against the 1 s startup limit, not against the 10 ms CPU of a request, so work a fresh
// isolate would otherwise do on its first request is done at global scope, as pure computation only
// (workerd refuses a Response, fetch, crypto randomness or a timer there: "Disallowed operation called
// within global scope"; the test pool does not, so it cannot prove that; `wrangler dev` does, see the
// report):
//  - the MCP connector's zod schemas and the SDK's `preloadSchemas` (Plan 3: ~20 ms in Node);
//  - Hono's route matcher (built by the first match: SmartRouter picks RegExpRouter, which compiles
//    its regexes then) and the OAuth provider's setup (constructor).
//
// Why these tests count work instead of timing it: workerd's timer in the test pool has 1 ms
// resolution and does not advance across microtasks, and process.cpuUsage is not implemented there.
// The Node measurement is `node worker/scripts/first-request.mjs` (first vs warm CPU; spec §12).
// The counters: `z.enum` (every tool schema's top level uses it), `preloadSchemas`, the app's SmartRouter state (`activeRouter` exists only after the first match built the matcher) and the OAuthProvider constructor.
const built = vi.hoisted(() => ({ zod: 0, preload: 0, provider: 0, apps: [] as unknown[] }));

// SmartRouter's `activeRouter` throws until the first match has picked and built a router.
const matcherBuilt = () => {
  try {
    return (built.apps.at(-1) as { router: { activeRouter: unknown } }).router.activeRouter !== undefined;
  } catch {
    return false;
  }
};

vi.mock('hono', async (importOriginal) => {
  const real = await importOriginal<typeof import('hono')>();
  class Recording<E extends object> extends real.Hono<E> {
    constructor(...a: ConstructorParameters<typeof real.Hono<E>>) {
      super(...a);
      built.apps.push(this);
    }
  }
  return { ...real, Hono: Recording };
});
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
    constructor(...a: ConstructorParameters<typeof real.OAuthProvider<E>>) {
      super(...a);
      built.provider++;
    }
  }
  return { ...real, OAuthProvider: Counting };
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function freshWorker() {
  vi.resetModules();
  built.zod = built.preload = built.provider = 0;
  built.apps = [];
  return (await import('../src/index')).default;
}

it('importing the worker entry builds the MCP schemas once, at global scope', async () => {
  await freshWorker();
  expect(built.zod).toBeGreaterThan(0);
  expect(built.preload).toBe(1);
});

it('importing the worker entry builds Hono\'s route matcher and the OAuth provider', async () => {
  await freshWorker();
  expect(matcherBuilt()).toBe(true);
  expect(built.provider).toBe(1);
});

it('the first /api/health and the first /mcp request build none of it again', async () => {
  const owner = await bootstrapOwner('owner@startup.test');
  const token = await mintToken(owner);
  const worker = await freshWorker();
  const atImport = { ...built };
  expect(matcherBuilt()).toBe(true);

  const health = await worker.fetch!(new Request(`${ORIGIN}/api/health`) as never, env, ctx);
  expect(health.status).toBe(200);
  expect(built.zod).toBe(atImport.zod);
  expect(built.preload).toBe(atImport.preload);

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
  expect(built.zod).toBe(atImport.zod);
  expect(built.preload).toBe(atImport.preload);
});
