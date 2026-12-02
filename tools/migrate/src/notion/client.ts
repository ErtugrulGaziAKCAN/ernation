// The Notion REST client (Plan 8 Task 6). Notion is read-only for this tool (user rule): only `GET`,
// `POST /v1/search` and `POST /v1/data_sources/:id/query` leave the machine; anything else throws
// `notion_write_refused` before a request is made, and there is no write method to call. Requests are
// spaced by a token bucket at `rps` (no burst), 429s wait `Retry-After`, 5xx and network failures back
// off 1, 2, 4, 8, 16 s. The token stays in a private field and never reaches an error or a log line.
// The ids module only: the shared barrel would load Yjs and lib0 into the CLI for one function.
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError } from '../config';

export const NOTION_ORIGIN = 'https://api.notion.com';

/** Tries per call for 5xx and network failures; the waits between them. */
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000] as const;
/** Timeouts, server errors, and Cloudflare's edge failures in front of Notion (520–524). */
const RETRY_STATUSES = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
/** 429s in a row before a call gives up. */
const MAX_RATE_LIMITED = 10;
const REQUEST_TIMEOUT_MS = 60_000;
/** Notion's own error text, kept short in our messages. */
const MAX_NOTION_MESSAGE = 300;

/**
 * `/v1/…` with path segments of letters, digits, `_`, `-`, `.` and `%XX` (Notion's property ids arrive
 * percent-encoded, `%3AUPp`), and an optional query string. A path the URL parser would rewrite
 * (`.`, `..`) is refused in `allowedUrl`, and so are encoded separators, dots and control characters.
 */
const READ_PATH = /^\/v1(?:\/(?:[A-Za-z0-9_.-]|%[0-9A-Fa-f]{2})+)+\/?(?:\?[A-Za-z0-9_\-.~%=&+]*)?$/;
/** `%2F` (/), `%5C` (\\), `%2E` (.), `%00`–`%1F` and `%7F` in the path: never part of a Notion id (M2). */
const ENCODED_UNSAFE = /%(?:2[Ff]|5[Cc]|2[Ee]|[01][0-9A-Fa-f]|7[Ff])/;
/** The data-source query, with an optional query string (`filter_properties`). */
const QUERY_PATH = /^\/v1\/data_sources\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/query(?:\?[A-Za-z0-9_\-.~%=&+]*)?$/;

export type Page<T> = { results: T[]; has_more: boolean; next_cursor: string | null };

export type NotionClientOptions = {
  token: string;
  version: string;
  rps: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds clock for the rate limit; tests pass the fake clock their `sleep` advances. */
  now?: () => number;
};

export class NotionClient {
  readonly #token: string;
  readonly #version: string;
  readonly #intervalMs: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  /** When the next request may start. */
  #nextSlot = 0;
  /** No request starts before this: a 429 pauses every caller, not only the one that got it. */
  #pausedUntil = 0;

  constructor(o: NotionClientOptions) {
    if (!(o.rps > 0)) throw new MigrateError('config_invalid', 'rps sıfırdan büyük olmalı.');
    this.#token = o.token;
    this.#version = o.version;
    this.#intervalMs = 1000 / o.rps;
    this.#fetch = o.fetch ?? globalThis.fetch;
    this.#sleep = o.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = o.now ?? Date.now;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  async query<T>(dataSourceId: string, body: object): Promise<T> {
    const id = uuidOf(dataSourceId);
    if (!id) throw new MigrateError('notion_bad_id', 'Veri kaynağı kimliği bir Notion kimliği değil.');
    return this.request<T>('POST', `/v1/data_sources/${id}/query`, body);
  }

  search<T>(body: object): Promise<T> {
    return this.request<T>('POST', '/v1/search', body);
  }

  /** Every result of a paginated read: `first(cursor)` fetches one page, starting with no cursor. */
  async *paginate<T>(first: (cursor?: string) => Promise<Page<T>>): AsyncIterable<T> {
    let cursor: string | undefined;
    for (;;) {
      const page = await first(cursor);
      yield* page.results;
      if (!page.has_more) return;
      // Stopping here would silently drop the rest of the list.
      if (typeof page.next_cursor !== 'string' || page.next_cursor === '') throw new MigrateError('notion_bad_response', 'Notion devamı olduğunu söyledi ama sayfa imleci vermedi.');
      if (page.next_cursor === cursor) throw new MigrateError('notion_bad_response', 'Notion aynı sayfa imlecini iki kez döndürdü.');
      cursor = page.next_cursor;
    }
  }

  /**
   * The one gate every call passes. Only the three reads are allowed; any other method or path is
   * refused here, before the rate limit and before `fetch`.
   */
  async request<T>(method: string, path: string, body?: object): Promise<T> {
    const url = allowedUrl(method, path);
    if (!url) throw new MigrateError('notion_write_refused', `Notion salt okunur: ${String(method)} ${String(path)} isteği gönderilmedi.`);

    let failures = 0;
    let rateLimited = 0;
    /** Waits before the next try of a transient failure, or ends the call once the tries are used up. */
    const backOff = async (last: string) => {
      if (failures >= BACKOFF_MS.length) throw unavailable(method, path, last);
      await this.#sleep(BACKOFF_MS[failures++]!);
    };
    for (;;) {
      await this.#slot();
      let res: Response;
      try {
        res = await this.#fetch(url, {
          method,
          headers: this.#headers(method),
          body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: 'error',
        });
      } catch (e) {
        // Neither kind of error's message is repeated: it is not ours, and it could quote a header.
        if (!isTransient(e)) throw new MigrateError('notion_request_failed', `Notion ${method} ${path} isteği gönderilemedi (${errorClass(e)}).`);
        await backOff('ağ hatası');
        continue;
      }
      if (res.status === 429) {
        await discard(res);
        if (++rateLimited > MAX_RATE_LIMITED) throw new MigrateError('notion_rate_limited', `Notion ${method} ${path} için üst üste ${MAX_RATE_LIMITED} kez bekletti.`, { status: 429 });
        this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + retryAfterMs(res.headers.get('retry-after')));
        continue;
      }
      if (RETRY_STATUSES.has(res.status)) {
        await discard(res);
        await backOff(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw await this.#httpError(method, path, res);
      let text: string;
      try {
        text = await res.text();
      } catch {
        // The connection dropped or timed out while the body streamed: a network failure like any other.
        await backOff('yanıt okunurken ağ hatası');
        continue;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new MigrateError('notion_bad_response', `Notion ${method} ${path} yanıtı JSON değil.`, { status: res.status });
      }
    }
  }

  /**
   * Waits for this request's turn: one request every 1/rps seconds, no burst, none during a 429 pause.
   * The slot is taken only when it is due, so a pause that starts while a caller sleeps holds it too.
   */
  async #slot(): Promise<void> {
    for (;;) {
      const now = this.#now();
      const at = Math.max(now, this.#nextSlot, this.#pausedUntil);
      if (at <= now) {
        this.#nextSlot = now + this.#intervalMs;
        return;
      }
      await this.#sleep(at - now);
    }
  }

  #headers(method: string): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.#token}`,
      'Notion-Version': this.#version,
      Accept: 'application/json',
    };
    if (method === 'POST') h['Content-Type'] = 'application/json';
    return h;
  }

  async #httpError(method: string, path: string, res: Response): Promise<MigrateError> {
    let notionCode: string | undefined;
    let notionMessage = '';
    try {
      const b = (await res.json()) as { code?: unknown; message?: unknown };
      if (typeof b.code === 'string') notionCode = b.code;
      if (typeof b.message === 'string') notionMessage = this.#redact(b.message).slice(0, MAX_NOTION_MESSAGE);
    } catch {
      // Not JSON: the status says enough.
    }
    const detail = [notionCode, notionMessage].filter(Boolean).join(': ');
    return new MigrateError('notion_http_error', `Notion ${method} ${path}: HTTP ${res.status}${detail ? ` (${detail})` : ''}.`, {
      status: res.status,
      ...(notionCode ? { notionCode } : {}),
    });
  }

  #redact(s: string): string {
    return this.#token ? s.split(this.#token).join('[gizli]') : s;
  }

  /** Nothing about the client is serialisable: no token in a JSON dump or a log line. */
  toJSON(): Record<string, never> {
    return {};
  }
}

/** The request URL when `method path` is one of the three reads on api.notion.com; otherwise null. */
function allowedUrl(method: string, path: string): string | null {
  if (typeof path !== 'string') return null;
  if (method === 'GET') {
    if (!READ_PATH.test(path)) return null;
  } else if (method === 'POST') {
    if (path !== '/v1/search' && !QUERY_PATH.test(path)) return null;
  } else return null;
  const pathPart = path.split('?')[0]!;
  if (ENCODED_UNSAFE.test(pathPart)) return null;
  const url = new URL(NOTION_ORIGIN + path);
  // A dot segment is resolved by the parser: only the path exactly as written may go.
  if (url.pathname !== pathPart) return null;
  return url.origin === NOTION_ORIGIN && url.pathname.startsWith('/v1/') ? url.href : null;
}

/** Undici's connection failure (`TypeError: fetch failed`) and an aborted or timed-out request. */
function isTransient(e: unknown): boolean {
  if (e instanceof TypeError) return e.message === 'fetch failed';
  const name = (e as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function errorClass(e: unknown): string {
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'bilinmeyen hata';
}

/** Lets go of a response body that will not be read; a body that already broke is no concern. */
async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing to free.
  }
}

function unavailable(method: string, path: string, last: string): MigrateError {
  return new MigrateError('notion_unavailable', `Notion ${method} ${path} ${BACKOFF_MS.length + 1} denemede yanıt vermedi (son: ${last}).`);
}

function retryAfterMs(header: string | null): number {
  const s = header === null ? NaN : Number(header);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : 1000;
}
