// Files (Plan 8 Task 7): every Notion-hosted file (`type: 'file'` — media blocks, files properties,
// file icons and covers, comment attachments) is downloaded as soon as its signed URL is read (they
// expire in about an hour) into `files/<sha256 of the bytes>`. `files/index.json` maps the source key
// (sha256 of the URL without its query, stable across fresh signed URLs) to `{ sha, size, name, mime }`.
// A 400/403 from the file host re-fetches the owning block, page or comment once for a fresh URL; a
// file that still fails is marked `failed` and fails its owner, so the next run retries it. Files over
// `maxFileMb` are kept but flagged `too_large` (preflight lists them, F52). The Notion token never goes
// to the file host: downloads use a plain fetch without credentials.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MigrateError } from '../config';
import { writePrivate } from './walk';

export const FILE_INDEX = 'index.json';
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MB = 1024 * 1024;

export type FileEntry = { sha: string; size: number; name: string; mime: string; too_large?: true } | { failed: string; name: string };

/** An object that holds file URLs, and how to read it again for fresh URLs. */
export type FileOwner = { value: unknown; refresh: () => Promise<unknown> };

export type FileRef = { url: string; name: string };

export class FileStore {
  readonly #dir: string;
  readonly #fetch: typeof fetch;
  readonly #maxBytes: number;
  readonly #index: Record<string, FileEntry>;
  readonly #inflight = new Map<string, Promise<void>>();
  #saving: Promise<void> = Promise.resolve();
  downloaded = 0;
  bytes = 0;

  private constructor(dir: string, fetchFile: typeof fetch, maxFileMb: number, index: Record<string, FileEntry>) {
    this.#dir = dir;
    this.#fetch = fetchFile;
    this.#maxBytes = maxFileMb * MB;
    this.#index = index;
  }

  static async open(dir: string, o: { fetchFile: typeof fetch; maxFileMb: number }): Promise<FileStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let index: Record<string, FileEntry> = {};
    try {
      index = JSON.parse(await readFile(join(dir, FILE_INDEX), 'utf8')) as Record<string, FileEntry>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return new FileStore(dir, o.fetchFile, o.maxFileMb, index);
  }

  entry(sourceKey: string): FileEntry | undefined {
    return this.#index[sourceKey];
  }

  /** Downloads every file the owners hold; tries them all, then fails if any failed. */
  async downloadAll(owners: readonly FileOwner[]): Promise<void> {
    const failed: string[] = [];
    for (const owner of owners) {
      for (const ref of collectFiles(owner.value)) {
        try {
          await this.download(ref, owner.refresh);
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
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch {
      return this.#fail(key, ref, 'file_unreachable');
    }
    const sha = createHash('sha256').update(bytes).digest('hex');
    const path = join(this.#dir, sha);
    if (!existsSync(path)) await writePrivate(path, bytes);
    const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim() || 'application/octet-stream';
    const entry: FileEntry = { sha, size: bytes.length, name: ref.name, mime };
    if (bytes.length > this.#maxBytes) entry.too_large = true;
    this.#index[key] = entry;
    this.downloaded++;
    this.bytes += bytes.length;
    await this.#save();
  }

  /** The response, or an error code when the URL is refused or the host cannot be reached. */
  async #get(url: string): Promise<Response | string> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return 'file_url_refused';
    }
    if (u.protocol !== 'https:') return 'file_url_refused';
    try {
      return await this.#fetch(u.href, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    } catch {
      return 'file_unreachable';
    }
  }

  async #fail(key: string, ref: FileRef, code: string): Promise<never> {
    this.#index[key] = { failed: code, name: ref.name };
    await this.#save();
    throw new MigrateError(code, `${ref.name} dosyası indirilemedi (${code}).`);
  }

  #save(): Promise<void> {
    const write = this.#saving.then(() => writePrivate(join(this.#dir, FILE_INDEX), `${JSON.stringify(this.#index)}\n`));
    this.#saving = write.catch(() => undefined);
    return write;
  }
}

/** sha256 of the URL without its query and fragment: the same file under a fresh signature has the same key. */
export function sourceKeyOf(url: string): string {
  const bare = url.split('#')[0]!.split('?')[0]!;
  return createHash('sha256').update(bare).digest('hex');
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
