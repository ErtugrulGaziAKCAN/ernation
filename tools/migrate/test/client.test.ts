import { describe, expect, it } from 'vitest';
import { NotionClient } from '../src/notion/client';

// Plan 8 Task 6: the read-only Notion client. Every HTTP call is a fake: no test reaches api.notion.com.

const TOKEN = 'test-only-tok-7f3a'; // fake; kept under 24 characters for the gitleaks rules
const DS = '0b6f6c7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';

type Call = { url: string; init: RequestInit; at: number };

/**
 * A virtual clock: `sleep` parks the caller until the clock reaches its wake time, and `run` drives a
 * promise to completion by letting pending work settle, then waking the earliest sleeper. A fetch that
 * answers from a script of responses records the virtual time of each call.
 */
function harness(script: Array<Response | Error> = []) {
  let t = 0;
  const calls: Call[] = [];
  const slept: number[] = [];
  const timers: { wake: number; resolve: () => void }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {}, at: t });
    const next = script.shift() ?? json(200, { object: 'page', id: 'x' });
    if (next instanceof Error) throw next;
    return next;
  }) as typeof globalThis.fetch;
  const sleep = (ms: number) => {
    slept.push(ms);
    return new Promise<void>((resolve) => timers.push({ wake: t + ms, resolve }));
  };
  async function run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    while (!done) {
      await new Promise((r) => setImmediate(r));
      if (done) break;
      timers.sort((a, b) => a.wake - b.wake);
      const next = timers.shift();
      if (next) {
        t = Math.max(t, next.wake);
        next.resolve();
      }
    }
    return p;
  }
  const client = new NotionClient({ token: TOKEN, version: '2025-09-03', rps: 2.5, fetch, sleep, now: () => t });
  return { client, calls, slept, run };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A 200 whose body breaks after its first bytes, as a connection reset or a timeout mid-body does. */
function brokenBody(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"results": ['));
      c.error(new TypeError('terminated'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? 'no code';
  }
  return 'resolved';
}

describe('NotionClient', () => {
  it('PATCH /v1/pages/x, POST /v1/pages and DELETE /v1/blocks/x are refused before fetch', async () => {
    const { client, calls } = harness();
    expect(await codeOf(client.request('PATCH', '/v1/pages/x', { archived: true }))).toBe('notion_write_refused');
    expect(await codeOf(client.request('POST', '/v1/pages', { parent: {} }))).toBe('notion_write_refused');
    expect(await codeOf(client.request('DELETE', '/v1/blocks/x'))).toBe('notion_write_refused');
    // Writes dressed up as reads: other POST paths, a query on a non-id, a path that leaves api.notion.com.
    expect(await codeOf(client.request('POST', '/v1/comments', {}))).toBe('notion_write_refused');
    expect(await codeOf(client.request('POST', '/v1/data_sources/x/query', {}))).toBe('notion_write_refused');
    expect(await codeOf(client.request('POST', `/v1/data_sources/${DS}/query/../../pages`, {}))).toBe('notion_write_refused');
    expect(await codeOf(client.request('GET', '//evil.test/v1/users'))).toBe('notion_write_refused');
    expect(await codeOf(client.request('GET', '/v1/../v2/users'))).toBe('notion_write_refused');
    expect(await codeOf(client.request('get', '/v1/users'))).toBe('notion_write_refused');
    expect(calls).toHaveLength(0);
  });

  it('a percent-encoded property id is a read; dot segments and encoded separators are refused (Task 7)', async () => {
    const { client, calls, run } = harness();
    expect(await codeOf(client.request('GET', '/v1/pages/x/properties/%2e%2e/%2E%2E/users'))).toBe('notion_write_refused');
    expect(await codeOf(client.request('GET', '/v1/pages/%2e/properties'))).toBe('notion_write_refused');
    // Encoded separators, dots and control characters never reach Notion (M2).
    for (const p of ['/v1/a%2F%2E%2E%2F%2E%2E%2Foauth%2Ftoken', '/v1/%5C%2e%2e/x', '/v1/pages/x%00', '/v1/pages/x%1f', '/v1/pages/x/properties/a%2fb', '/v1/pages/x/..', '/v1/pages/./x']) {
      expect(await codeOf(client.request('GET', p)), p).toBe('notion_write_refused');
    }
    expect(calls).toHaveLength(0);
    await run(client.get('/v1/pages/abc/properties/%3AUPp'));
    await run(client.get('/v1/pages/abc/properties/a.b'));
    expect(calls.map((c) => c.url)).toEqual(['https://api.notion.com/v1/pages/abc/properties/%3AUPp', 'https://api.notion.com/v1/pages/abc/properties/a.b']);
  });

  it('the three reads reach api.notion.com', async () => {
    const { client, calls, run } = harness();
    await run(client.get('/v1/blocks/abc/children?page_size=100'));
    await run(client.query(DS.replace(/-/g, '').toUpperCase(), { page_size: 100 }));
    await run(client.search({ query: 'x' }));
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'GET https://api.notion.com/v1/blocks/abc/children?page_size=100',
      `POST https://api.notion.com/v1/data_sources/${DS}/query`,
      'POST https://api.notion.com/v1/search',
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ page_size: 100 });
  });

  it('429 waits Retry-After', async () => {
    const { client, calls, slept, run } = harness([json(429, { code: 'rate_limited' }, { 'retry-after': '3' })]);
    expect(await run(client.get('/v1/users/me'))).toEqual({ object: 'page', id: 'x' });
    expect(slept).toEqual([3000]);
    expect(calls).toHaveLength(2);
  });

  it('429 without Retry-After waits 1 s', async () => {
    const { client, slept, run } = harness([json(429, {})]);
    await run(client.get('/v1/users/me'));
    expect(slept).toEqual([1000]);
  });

  it('502 backs off 1, 2, 4 s then succeeds', async () => {
    const { client, calls, slept, run } = harness([json(502, {}), json(502, {}), new TypeError('fetch failed'), json(200, { ok: 1 })]);
    expect(await run(client.get('/v1/pages/p'))).toEqual({ ok: 1 });
    expect(slept).toEqual([1000, 2000, 4000]);
    expect(calls).toHaveLength(4);
  });

  it('six 503s throw notion_unavailable', async () => {
    const { client, calls, slept, run } = harness(Array.from({ length: 6 }, () => json(503, {})));
    expect(await codeOf(run(client.get('/v1/pages/p')))).toBe('notion_unavailable');
    expect(calls).toHaveLength(6);
    expect(slept).toEqual([1000, 2000, 4000, 8000, 16000]);
  });

  it('a 404 is not retried and carries the status and Notion code', async () => {
    const { client, calls } = harness([json(404, { object: 'error', code: 'object_not_found', message: 'Could not find page' })]);
    const err = await client.get('/v1/pages/p').catch((e: unknown) => e as { code: string; status: number; notionCode: string });
    expect(err).toMatchObject({ code: 'notion_http_error', status: 404, notionCode: 'object_not_found' });
    expect(calls).toHaveLength(1);
  });

  it('the rate limit spaces 10 calls at 2.5/s over ≥ 3.6 s of fake time', async () => {
    const { client, calls, run } = harness();
    await run(Promise.all(Array.from({ length: 10 }, (_, i) => client.get(`/v1/pages/p${i}`))));
    expect(calls).toHaveLength(10);
    const at = calls.map((c) => c.at);
    expect(at[9]! - at[0]!).toBeGreaterThanOrEqual(3600);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(400);
  });

  it('Notion-Version 2025-09-03 and the bearer header are sent; the token never appears in an error message', async () => {
    const { client, calls, run } = harness([
      json(401, { object: 'error', code: 'unauthorized', message: `API token is invalid: ${TOKEN}` }),
      ...Array.from({ length: 6 }, () => new TypeError('fetch failed', { cause: new Error(`connect failed with ${TOKEN}`) })),
      new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value.`),
    ]);
    const errors: unknown[] = [];
    await run(client.get('/v1/users/me')).catch((e: unknown) => errors.push(e));
    await run(client.search({})).catch((e: unknown) => errors.push(e));
    await run(client.get('/v1/users')).catch((e: unknown) => errors.push(e));
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('notion-version')).toBe('2025-09-03');
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(errors.map((e) => (e as { code: string }).code)).toEqual(['notion_http_error', 'notion_unavailable', 'notion_request_failed']);
    for (const e of errors) {
      const err = e as Error;
      const seen = [err.message, String(err), err.stack ?? '', JSON.stringify(err), JSON.stringify((err as { cause?: unknown }).cause ?? null)];
      for (const s of seen) expect(s).not.toContain(TOKEN);
    }
    expect(JSON.stringify(client)).not.toContain(TOKEN);
  });

  it('a body that breaks mid-stream backs off and retries like a network failure', async () => {
    const { client, calls, slept, run } = harness([brokenBody(), brokenBody(), json(200, { ok: 1 })]);
    expect(await run(client.get('/v1/blocks/b/children'))).toEqual({ ok: 1 });
    expect(slept).toEqual([1000, 2000]);
    expect(calls).toHaveLength(3);
  });

  it('a body that keeps breaking ends as notion_unavailable', async () => {
    const { client, calls, run } = harness(Array.from({ length: 6 }, () => brokenBody()));
    expect(await codeOf(run(client.get('/v1/blocks/b/children')))).toBe('notion_unavailable');
    expect(calls).toHaveLength(6);
  });

  it('a complete body that is not JSON is notion_bad_response, not retried', async () => {
    const { client, calls, run } = harness([new Response('<html>', { status: 200 })]);
    expect(await codeOf(run(client.get('/v1/pages/p')))).toBe('notion_bad_response');
    expect(calls).toHaveLength(1);
  });

  it("Cloudflare's 520–524 and 408 are retried", async () => {
    const { client, slept, run } = harness([json(520, {}), json(524, {}), json(408, {}), json(200, { ok: 1 })]);
    expect(await run(client.get('/v1/pages/p'))).toEqual({ ok: 1 });
    expect(slept).toEqual([1000, 2000, 4000]);
  });

  it('an error that is not a network failure is not retried', async () => {
    const { client, calls, slept, run } = harness([new RangeError('bad init')]);
    expect(await codeOf(run(client.get('/v1/pages/p')))).toBe('notion_request_failed');
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('a 429 pauses every caller until Retry-After has passed', async () => {
    const { client, calls, run } = harness([json(429, {}, { 'retry-after': '5' })]);
    await run(Promise.all(Array.from({ length: 4 }, (_, i) => client.get(`/v1/pages/p${i}`))));
    // The first call got the 429 at t=0; nothing else starts before t=5000.
    expect(calls[0]!.at).toBe(0);
    for (const c of calls.slice(1)) expect(c.at).toBeGreaterThanOrEqual(5000);
    expect(calls).toHaveLength(5);
  });

  it('a data-source query may carry filter_properties in its query string', async () => {
    const { client, calls, run } = harness();
    await run(client.request('POST', `/v1/data_sources/${DS}/query?filter_properties=title&filter_properties=a%3Bb`, {}));
    expect(calls[0]!.url).toBe(`https://api.notion.com/v1/data_sources/${DS}/query?filter_properties=title&filter_properties=a%3Bb`);
  });

  it('paginate refuses has_more without a cursor instead of stopping early', async () => {
    const { client } = harness();
    const pages = [{ results: [1], has_more: true, next_cursor: null }];
    const seen: number[] = [];
    const err = await (async () => {
      for await (const n of client.paginate<number>(async () => pages.shift()!)) seen.push(n);
    })().catch((e: unknown) => e as { code: string });
    expect(err).toMatchObject({ code: 'notion_bad_response' });
    expect(seen).toEqual([1]);
  });

  it('paginate follows next_cursor until has_more is false', async () => {
    const { client } = harness();
    const pages = [
      { results: [1, 2], has_more: true, next_cursor: 'c1' },
      { results: [3], has_more: true, next_cursor: 'c2' },
      { results: [4], has_more: false, next_cursor: null },
    ];
    const cursors: (string | undefined)[] = [];
    const seen: number[] = [];
    for await (const n of client.paginate<number>(async (cursor) => {
      cursors.push(cursor);
      return pages.shift()!;
    }))
      seen.push(n);
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(cursors).toEqual([undefined, 'c1', 'c2']);
  });
});
