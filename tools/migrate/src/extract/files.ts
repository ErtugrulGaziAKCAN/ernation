// Files (Plan 8 Task 7): every Notion-hosted file (`type: 'file'` — media blocks, files properties,
// file icons and covers, comment attachments) is downloaded while its signed URL (about an hour) is
// fresh. The body streams to a temporary file in `files/` while it is hashed, then becomes
// `files/<sha256 of the bytes>`; nothing is held in memory whole. `files/index.json` maps the source
// key (sha256 of the URL without its query, stable across fresh signatures) to `{ sha, size, name, mime }`.
//
// - A stalled transfer is cut after `idleTimeoutMs` without a chunk (not a total timeout: a large file
//   on a slow line still finishes).
// - A file over `maxFileMb` is not downloaded (P8-R66): `Content-Length` is checked before the body is
//   read and the streamed bytes again while it is read; the index records `{ too_large, size }`
//   (`size` from `Content-Length`, else the bytes seen before the cut — a lower bound).
// - A 400/403 re-reads the owning block, page or comment once for a fresh URL (once per owner, M7).
//   A file that still fails is `{ failed: code }` and fails its owner's files unit (never the page).
// - Only Notion's file hosts are fetched (M8), redirects included (checked before each hop, N6), and
//   never with the Notion token.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MigrateError } from '../config';
import { writePrivate } from './walk';

export const FILE_INDEX = 'index.json';
const MB = 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Hosts Notion serves its files from (a suffix matches the host or any subdomain): S3 for signed
 * uploads, Notion's own file and static hosts. Unverified against the live workspace; a refused host
 * is `file_host_refused` and named in the index.
 */
export const NOTION_FILE_HOSTS: readonly string[] = ['amazonaws.com', 'notion.so', 'notion-static.com', 'notionusercontent.com', 'notion.site'];

export type FileEntry =
  | { sha: string; size: number; name: string; mime: string }
  | { too_large: true; size: number; name: string; mime: string }
  | { failed: string; name: string };

/** An object that holds file URLs, and how to read it again for fresh URLs. */
export type FileOwner = { value: unknown; refresh: () => Promise<unknown> };

export type FileRef = { url: string; name: string };

export type FileStoreOptions = { fetchFile: typeof fetch; maxFileMb: number; hosts: readonly string[]; idleTimeoutMs?: number };

export class FileStore {
  readonly #dir: string;
  readonly #fetch: typeof fetch;
  readonly #maxBytes: number;
  readonly #hosts: readonly string[];
  readonly #idleMs: number;
  readonly #index: Record<string, FileEntry>;
  readonly #inflight = new Map<string, Promise<void>>();
  #saving: Promise<void> = Promise.resolve();
  downloaded = 0;
  bytes = 0;

  private constructor(dir: string, o: FileStoreOptions, index: Record<string, FileEntry>) {
    this.#dir = dir;
    this.#fetch = o.fetchFile;
    this.#maxBytes = o.maxFileMb * MB;
    this.#hosts = o.hosts;
    this.#idleMs = o.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#index = index;
  }

  static async open(dir: string, o: FileStoreOptions): Promise<FileStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let index: Record<string, FileEntry> = {};
    try {
      index = JSON.parse(await readFile(join(dir, FILE_INDEX), 'utf8')) as Record<string, FileEntry>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return new FileStore(dir, o, index);
  }

  entry(sourceKey: string): FileEntry | undefined {
    return this.#index[sourceKey];
  }

  /** Downloads every file the owners hold; tries them all, then fails if any failed. */
  async downloadAll(owners: readonly FileOwner[]): Promise<void> {
    const failed: string[] = [];
    for (const owner of owners) {
      // One re-read per owner, however many of its files expired (M7).
      let again: Promise<unknown> | undefined;
      const refresh = () => (again ??= owner.refresh());
      for (const ref of collectFiles(owner.value)) {
        try {
          await this.download(ref, refresh);
        } catch (e) {
          if (!(e instanceof MigrateError)) throw e;
          failed.push(e.code);
        }
      }
    }
    if (failed.length) throw new MigrateError('file_failed', `${failed.length} dosya indirilemedi (${[...new Set(failed)].join(', ')}).`);
  }

  async download(ref: FileRef, refresh: () => Promise<unknown>): Promise<void> {
    const key = sourceKeyOf(ref.url);
    const have = this.#index[key];
    if (have && 'sha' in have && existsSync(join(this.#dir, have.sha))) return;
    if (have && 'too_large' in have && have.size > this.#maxBytes) return;
    let running = this.#inflight.get(key);
    if (!running) {
      running = this.#download(key, ref, refresh).finally(() => this.#inflight.delete(key));
      this.#inflight.set(key, running);
    }
    return running;
  }

  async #download(key: string, ref: FileRef, refresh: () => Promise<unknown>): Promise<void> {
    let res = await this.#get(ref.url);
    if (res instanceof Response && (res.status === 400 || res.status === 403)) {
      // The signed URL expired: read the owner again, once, for a fresh one.
      await discard(res);
      let fresh: string | null;
      try {
        fresh = findFileUrl(await refresh(), key);
      } catch (e) {
        if (e instanceof MigrateError) return this.#fail(key, ref, e.code);
        throw e;
      }
      if (fresh === null) return this.#fail(key, ref, 'file_url_missing');
      res = await this.#get(fresh);
    }
    if (typeof res === 'string') return this.#fail(key, ref, res);
    if (!res.ok) {
      await discard(res);
      return this.#fail(key, ref, `file_http_${res.status}`);
    }
    const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim() || 'application/octet-stream';
    const length = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(length) && length > this.#maxBytes) {
      await discard(res);
      return this.#record(key, { too_large: true, size: length, name: ref.name, mime });
    }
    const got = await this.#stream(res);
    if (typeof got === 'string') return this.#fail(key, ref, got);
    if ('tooLarge' in got) return this.#record(key, { too_large: true, size: got.tooLarge, name: ref.name, mime });
    this.downloaded++;
    this.bytes += got.size;
    return this.#record(key, { sha: got.sha, size: got.size, name: ref.name, mime });
  }

  /**
   * The body into a temporary file, hashed on the way, then renamed to its sha. Each chunk must arrive
   * within the idle timeout; past `maxFileMb` the transfer stops and nothing is kept.
   */
  async #stream(res: Response): Promise<{ sha: string; size: number } | { tooLarge: number } | string> {
    const tmp = join(this.#dir, `.${randomUUID()}.part`);
    const hash = createHash('sha256');
    const fh = await open(tmp, 'w', 0o600);
    let size = 0;
    let outcome: { sha: string; size: number } | { tooLarge: number } | string;
    const reader = res.body?.getReader();
    try {
      for (;;) {
        if (!reader) break;
        const chunk = await withIdleTimeout(reader.read(), this.#idleMs);
        if (chunk === 'idle') {
          void reader.cancel().catch(() => undefined);
          throw new MigrateError('file_stalled', 'stalled');
        }
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > this.#maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new TooLarge(size);
        }
        hash.update(chunk.value);
        await fh.write(chunk.value);
      }
      outcome = { sha: hash.digest('hex'), size };
    } catch (e) {
      if (e instanceof TooLarge) outcome = { tooLarge: e.size };
      else if (e instanceof MigrateError) outcome = e.code;
      else outcome = 'file_unreachable';
    } finally {
      await fh.close();
    }
    if (typeof outcome !== 'object' || !('sha' in outcome)) {
      await rm(tmp, { force: true });
      return outcome;
    }
    const path = join(this.#dir, outcome.sha);
    if (existsSync(path)) await rm(tmp, { force: true });
    else {
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    }
    return outcome;
  }

  /**
   * The response, or an error code when the URL or host is refused or the host cannot be reached.
   * Redirects are followed by hand (N6): each target is checked against the allowed hosts before it is
   * requested, and at most `MAX_REDIRECTS` are followed.
   */
  async #get(url: string): Promise<Response | string> {
    let target = this.#allowed(url);
    for (let hop = 0; ; hop++) {
      if (typeof target === 'string') return target;
      let res: Response;
      // The timeout covers waiting for the response only; the body has its own per-chunk timeout, so
      // the signal is never left to cut a long transfer short.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.#idleMs);
      try {
        res = await this.#fetch(target.href, { method: 'GET', redirect: 'manual', signal: ctrl.signal });
      } catch {
        return 'file_unreachable';
      } finally {
        clearTimeout(timer);
      }
      if (!REDIRECTS.has(res.status)) return res;
      await discard(res);
      const location = res.headers.get('location');
      if (location === null || hop >= MAX_REDIRECTS) return location === null ? `file_http_${res.status}` : 'file_too_many_redirects';
      let next: string;
      try {
        next = new URL(location, target).href;
      } catch {
        return 'file_url_refused';
      }
      target = this.#allowed(next);
    }
  }

  #allowed(url: string): URL | string {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return 'file_url_refused';
    }
    if (u.protocol !== 'https:') return 'file_url_refused';
    const host = u.hostname.toLowerCase();
    return this.#hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? u : 'file_host_refused';
  }

  async #record(key: string, entry: FileEntry): Promise<void> {
    this.#index[key] = entry;
    await this.#save();
  }

  async #fail(key: string, ref: FileRef, code: string): Promise<never> {
    await this.#record(key, { failed: code, name: ref.name });
    throw new MigrateError(code, `${ref.name} dosyası indirilemedi (${code}).`);
  }

  #save(): Promise<void> {
    const write = this.#saving.then(() => writePrivate(join(this.#dir, FILE_INDEX), `${JSON.stringify(this.#index)}\n`));
    this.#saving = write.catch(() => undefined);
    return write;
  }
}

class TooLarge {
  constructor(readonly size: number) {}
}

function withIdleTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'idle'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<'idle'>((resolve) => {
    timer = setTimeout(() => resolve('idle'), ms);
  });
  return Promise.race([p, idle]).finally(() => clearTimeout(timer));
}

/**
 * sha256 of the URL without its query: the same file under a fresh signature has the same key. The
 * same rule as Task 9's `fileSourceKey` (M4); the two are merged into one at integration.
 */
export function sourceKeyOf(url: string): string {
  const q = url.indexOf('?');
  return createHash('sha256')
    .update(q < 0 ? url : url.slice(0, q))
    .digest('hex');
}

/** Every Notion-hosted file URL inside `value`: objects carrying `file: { url }` that are not external links. */
export function collectFiles(value: unknown): FileRef[] {
  const out: FileRef[] = [];
  const visit = (v: unknown) => {
    if (Array.isArray(v)) {
      v.forEach(visit);
      return;
    }
    if (typeof v !== 'object' || v === null) return;
    const o = v as Record<string, unknown>;
    const file = o.file as { url?: unknown } | undefined;
    if (o.type !== 'external' && typeof file === 'object' && file !== null && typeof file.url === 'string') {
      out.push({ url: file.url, name: typeof o.name === 'string' && o.name !== '' ? o.name : nameFromUrl(file.url) });
    }
    for (const child of Object.values(o)) visit(child);
  };
  visit(value);
  return out;
}

function findFileUrl(value: unknown, key: string): string | null {
  return collectFiles(value).find((f) => sourceKeyOf(f.url) === key)?.url ?? null;
}

function nameFromUrl(url: string): string {
  try {
    const last = new URL(url).pathname.split('/').pop() ?? '';
    return decodeURIComponent(last) || 'dosya';
  } catch {
    return 'dosya';
  }
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing to free.
  }
}
