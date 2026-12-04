// An in-memory Notion REST API over the invented workspace (Plan 8 Task 7). It answers the reads the
// extract makes the way Notion does — paginated lists with `has_more`/`next_cursor` (small pages, so
// every list really paginates), trashed objects left out of listings, 404 for unknown ids, 400
// `invalid_request_url` for unknown endpoints — and can be told to send a 429, fail a path, or let a
// file URL expire. Its clock is virtual (`drive`), so rate limits cost no real time.
import { NotionClient } from '../src/notion/client';
import type { NotionBlock } from '../src/notion/types';
import type { FakeWorkspace } from './fixtures/workspace';

export const FAKE_TOKEN = 'fake-notion-tok'; // fake; under 24 characters for the gitleaks rules

export type Req = { method: string; path: string; search: URLSearchParams; body?: Record<string, unknown>; at: number };

type Fault = { status: number; code: string; times: number; headers?: Record<string, string> };

/**
 * `partialViews`: the views list answers each view as `{ object, id }` only (as the real API did in
 * the Task 11 rehearsal) and `GET /v1/views/:id` gives the whole view.
 */
export function fakeNotion(ws: FakeWorkspace, o: { pageSize?: number; viewsEndpoint?: boolean; partialViews?: boolean; me?: Record<string, unknown> } = {}) {
  const pageSize = o.pageSize ?? 2;
  const log: Req[] = [];
  const fileLog: { url: string; status: number }[] = [];
  const faults = new Map<string, Fault>();
  const expired = new Set<string>();
  const clock = { t: 0 };

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const error = (status: number, code: string) => json(status, { object: 'error', status, code, message: `fake ${code}` });
  const notFound = () => error(404, 'object_not_found');

  function list<T>(items: T[], cursor: string | null | undefined, size: unknown) {
    const start = cursor ? Number(cursor.slice(1)) : 0;
    const n = Math.min(typeof size === 'number' ? size : Number(size ?? 100) || 100, pageSize);
    const results = items.slice(start, start + n);
    const more = start + n < items.length;
    return { object: 'list', results, has_more: more, next_cursor: more ? `c${start + n}` : null };
  }

  /** A single object read again: its signed file URLs come back fresh. */
  const fresh = <T>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('sig=1', 'sig=2')) as T;

  function route(method: string, path: string, q: URLSearchParams, body: Record<string, unknown> | undefined): Response {
    let m: RegExpMatchArray | null;
    // The integration itself (Task 12's preflight): an internal integration is a bot owned by the workspace.
    if (method === 'GET' && path === '/v1/users/me') return json(200, o.me ?? { object: 'user', id: 'b0700000-0000-4000-8000-000000000001', type: 'bot', name: 'Deneme taşıma botu', bot: { owner: { type: 'workspace', workspace: true } } });
    if (method === 'GET' && path === '/v1/users') return json(200, list(ws.users, q.get('start_cursor'), q.get('page_size')));
    if (method === 'GET' && (m = path.match(/^\/v1\/(pages|databases|data_sources|blocks)\/([^/]+)$/)) && ws.outsideTrashed?.has(m[2]!)) {
      return json(200, { object: m[1] === 'data_sources' ? 'data_source' : m[1]!.slice(0, -1), id: m[2], in_trash: true });
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/pages\/([^/]+)$/))) {
      const p = ws.pages.get(m[1]!);
      return p ? json(200, fresh(p)) : notFound();
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/pages\/([^/]+)\/properties\/([^/]+)$/))) {
      const item = ws.propertyItems.get(`${m[1]}/${decodeURIComponent(m[2]!)}`);
      if (!item) return notFound();
      if (!Array.isArray(item)) return json(200, item);
      const start = q.get('start_cursor') ? Number(q.get('start_cursor')!.slice(1)) : 0;
      // `served_from` marks which page the aggregate came with (the extract keeps the last one).
      return json(200, { ...list(item, q.get('start_cursor'), q.get('page_size')), type: 'property_item', property_item: { id: item[0]?.id, type: item[0]?.type, next_url: null, served_from: start } });
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/databases\/([^/]+)$/))) {
      const d = ws.databases.get(m[1]!);
      return d ? json(200, fresh(d)) : notFound();
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/data_sources\/([^/]+)$/))) {
      const d = ws.dataSources.get(m[1]!);
      return d ? json(200, d) : notFound();
    }
    if (method === 'POST' && (m = path.match(/^\/v1\/data_sources\/([^/]+)\/query$/))) {
      if (!ws.dataSources.has(m[1]!)) return notFound();
      // A data source of a database in the trash or deleted is not served (as Notion answers).
      const owner = [...ws.databases.values()].find((d) => d.data_sources.some((x) => x.id === m![1]));
      if (!owner || owner.in_trash) return notFound();
      const since = (body?.filter as { last_edited_time?: { on_or_after?: string } } | undefined)?.last_edited_time?.on_or_after;
      const rows = [...ws.pages.values()].filter(
        (p) => p.parent.type === 'data_source_id' && p.parent.data_source_id === m![1] && !p.in_trash && (!since || p.last_edited_time >= since),
      );
      return json(200, list(rows, body?.start_cursor as string | undefined, body?.page_size));
    }
    if (method === 'POST' && path === '/v1/search') {
      // Pages (rows included) and databases, newest edit first, as `sort: last_edited_time descending` asks.
      const all = [...[...ws.pages.values()].filter((p) => !p.in_trash), ...[...ws.databases.values()].filter((d) => !d.in_trash)].sort((a, b) =>
        a.last_edited_time < b.last_edited_time ? 1 : a.last_edited_time > b.last_edited_time ? -1 : 0,
      );
      return json(200, list(all, body?.start_cursor as string | undefined, body?.page_size));
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/blocks\/([^/]+)\/children$/))) {
      const ids = ws.children.get(m[1]!);
      if (!ids) return ws.blocks.has(m[1]!) || ws.pages.has(m[1]!) ? json(200, list([], null, 100)) : notFound();
      const items = ids.map((i) => ws.blocks.get(i)!).filter((b: NotionBlock) => !b.in_trash);
      return json(200, list(items, q.get('start_cursor'), q.get('page_size')));
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/blocks\/([^/]+)$/))) {
      const b = ws.blocks.get(m[1]!);
      return b ? json(200, fresh(b)) : notFound();
    }
    if (method === 'GET' && path === '/v1/comments') {
      const target = q.get('block_id');
      const found = ws.comments.filter((c) => (c.parent.type === 'page_id' ? c.parent.page_id : c.parent.block_id) === target);
      return json(200, list(found, q.get('start_cursor'), q.get('page_size')));
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/comments\/([^/]+)$/))) {
      const c = ws.comments.find((x) => x.id === m![1]);
      return c ? json(200, fresh(c)) : notFound();
    }
    if (method === 'GET' && path === '/v1/views' && o.viewsEndpoint) {
      const views = ws.views.get(q.get('database_id') ?? '');
      const shown = o.partialViews ? views?.map((v) => ({ object: 'view', id: (v as { id: string }).id })) : views;
      return shown ? json(200, list(shown, q.get('start_cursor'), q.get('page_size'))) : notFound();
    }
    if (method === 'GET' && o.viewsEndpoint && (m = path.match(/^\/v1\/views\/([^/]+)$/))) {
      const v = [...ws.views.values()].flat().find((x) => (x as { id?: string }).id === m![1]);
      return v ? json(200, fresh(v)) : notFound();
    }
    return error(400, 'invalid_request_url');
  }

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://api.notion.com') throw new Error('the fake only plays api.notion.com');
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${FAKE_TOKEN}`) return error(401, 'unauthorized');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = url.pathname;
    log.push({ method, path, search: url.searchParams, ...(body ? { body } : {}), at: clock.t });
    const full = `${path}?${url.searchParams.toString()}`;
    const fault = faults.get(path) ?? [...faults.entries()].find(([k]) => k.includes('?') && full.startsWith(k))?.[1];
    if (fault && fault.times > 0) {
      fault.times--;
      return fault.status === 429 ? new Response('{}', { status: 429, headers: fault.headers }) : error(fault.status, fault.code);
    }
    return route(method, path, url.searchParams, body);
  }) as typeof globalThis.fetch;

  /** The file host: no credentials expected; an expired signature answers 403. */
  const fetchFile = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (new Headers(init?.headers).has('authorization')) throw new Error('the Notion token must never reach the file host');
    const bare = `${url.origin}${url.pathname}`;
    const file = ws.files.get(bare);
    const status = !file ? 404 : expired.has(bare) && url.searchParams.get('sig') === '1' ? 403 : 200;
    fileLog.push({ url: url.href, status });
    if (status !== 200) return new Response('denied', { status });
    return new Response(file!.bytes, { status: 200, headers: { 'content-type': `${file!.mime}; charset=binary`, 'content-length': String(file!.bytes.length) } });
  }) as typeof globalThis.fetch;

  // Virtual time: `sleep` parks its caller until `drive` moves the clock to its wake time; `drive`
  // lets pending work settle first, so each request is logged at the time its slot came due.
  const slept: number[] = [];
  const timers: { wake: number; resolve: () => void }[] = [];
  const sleep = (ms: number) => {
    slept.push(ms);
    return new Promise<void>((resolve) => timers.push({ wake: clock.t + ms, resolve }));
  };
  async function drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    while (!done) {
      await new Promise((r) => setImmediate(r));
      if (done || timers.length === 0) continue;
      timers.sort((a, b) => a.wake - b.wake);
      const next = timers.shift()!;
      clock.t = Math.max(clock.t, next.wake);
      next.resolve();
    }
    return p;
  }

  return {
    log,
    fileLog,
    clock,
    slept,
    drive,
    fetch,
    fetchFile,
    client: (rps = 2.5) => new NotionClient({ token: FAKE_TOKEN, version: '2025-09-03', rps, fetch, sleep, now: () => clock.t }),
    /** The next `times` requests to `path` (or to `path?query…` when the key holds a `?`) fail with `status`. */
    fail(path: string, status: number, code: string, times = Number.POSITIVE_INFINITY) {
      faults.set(path, { status, code, times });
    },
    heal(path: string) {
      faults.delete(path);
    },
    rateLimitOnce(path: string, retryAfterSeconds: number) {
      faults.set(path, { status: 429, code: 'rate_limited', times: 1, headers: { 'retry-after': String(retryAfterSeconds) } });
    },
    /** The file's first signed URL (`sig=1`) has expired; a re-read of its owner gives `sig=2`. */
    expire(bareUrl: string) {
      expired.add(bareUrl);
    },
  };
}

export type FakeNotion = ReturnType<typeof fakeNotion>;

/** `METHOD /path?query` of a logged request, for readable assertions. */
export function line(r: Req): string {
  const q = r.search.toString();
  return `${r.method} ${r.path}${q ? `?${q}` : ''}`;
}
