// A BackupStore on the releases of a private GitHub repository (`<yedek-deposu>`): one release per set,
// tagged with the set's name (a prerelease that never becomes "latest", tagged on the default branch,
// created on the set's first upload); one release asset per part (< 2 GiB each, PART_LIMIT_BYTES keeps them
// under 1.9 GiB). Uploads stream the file with its Content-Length; downloads follow GitHub's redirect to
// the object host without the token. Deleting a set deletes its release and its tag.
//
// Rate limits: a 403 or 429 with `Retry-After` or `x-ratelimit-reset` waits that long (at most 15 minutes);
// a 5xx or a network failure waits 2, 4, 8, 16 s. Five tries in all, then the run fails with a code. The
// token is sent only as the bearer and is never put in an error or a log line.
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Asset } from '@ernation/shared/backup';
import { assertUploadable } from '../crypt';
import { hashFile } from './dir';
import { STORE_NAME, type BackupStore, type SetInfo } from './types';

export class StoreError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(code: string, status?: number) {
    super(code);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

export type GitHubStoreOptions = { sleep?: (ms: number) => Promise<void>; now?: () => number };

type ReleaseAsset = { id: number; name: string; size: number; state: string };
/**
 * `created_at` is the target commit's date (GitHub's documented meaning): `SetInfo.created_at` takes
 * `published_at`, and retention reads neither (its grace counts from the date in the set's name).
 */
type Release = { id: number; tag_name: string; draft: boolean; created_at: string; published_at?: string | null; assets: ReleaseAsset[] };

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const TRIES = 5;
const BACKOFF_MS = [2_000, 4_000, 8_000, 16_000];
/** A rate-limit wait longer than this fails the run instead (the workflow has 90 minutes). */
const MAX_WAIT_MS = 15 * 60_000;
const PER_PAGE = 100;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class GitHubReleaseStore implements BackupStore {
  readonly repo: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  /** Releases seen by tag (from a listing, a lookup or a create). */
  readonly #releases = new Map<string, Release>();
  #defaultBranch: string | null = null;

  constructor(repo: string, token: string, fetchFn: typeof fetch = globalThis.fetch, options: GitHubStoreOptions = {}) {
    if (!REPO.test(repo)) throw new StoreError('store_repo_invalid');
    this.repo = repo;
    this.#token = token;
    this.#fetch = fetchFn;
    this.#sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.#now = options.now ?? Date.now;
  }

  async listSets(): Promise<SetInfo[]> {
    const sets: SetInfo[] = [];
    for (let page = 1; ; page++) {
      const releases = await this.#json<Release[]>('GET', `/releases?per_page=${PER_PAGE}&page=${page}`);
      if (!Array.isArray(releases)) throw new StoreError('store_answer_invalid');
      for (const r of releases) {
        if (r.draft || !STORE_NAME.test(r.tag_name)) continue;
        this.#releases.set(r.tag_name, r);
        sets.push(setInfo(r));
      }
      if (releases.length < PER_PAGE) break;
    }
    return sets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async findSet(set: string): Promise<SetInfo | null> {
    if (!STORE_NAME.test(set)) return null;
    const res = await this.#send('GET', `${API}/repos/${this.repo}/releases/tags/${encodeURIComponent(set)}`, { passStatus: [404] });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const r = this.#remember((await res.json()) as Release);
    return r.draft ? null : setInfo(r);
  }

  async put(set: string, name: string, file: string): Promise<Asset> {
    checkName(set);
    checkName(name);
    try {
      await assertUploadable(name, file);
    } catch {
      throw new StoreError('store_not_ciphertext');
    }
    const { bytes, sha256 } = await hashFile(file);
    const release = (await this.#release(set, true))!;
    const url = `${UPLOADS}/repos/${this.repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`;
    for (let attempt = 1; ; attempt++) {
      const res = await this.#send('POST', url, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes) },
        body: () => Readable.toWeb(createReadStream(file)) as unknown as ReadableStream,
        // A 422 is an asset of that name left by an earlier attempt (GitHub keeps a half-done upload).
        passStatus: [422],
      });
      if (res.status === 422 && attempt < TRIES) {
        await res.body?.cancel();
        await this.#removeAsset(release.id, name);
        continue;
      }
      if (!res.ok) throw new StoreError(res.status === 422 ? 'store_asset_exists' : 'store_refused', res.status);
      const uploaded = (await res.json()) as ReleaseAsset;
      if (uploaded.size !== bytes) {
        // Never leave a truncated part (or manifest) behind: a later run would take it as stored.
        await this.#removeAsset(release.id, name, release);
        throw new StoreError('store_size_mismatch');
      }
      release.assets = [...release.assets.filter((a) => a.name !== name), uploaded];
      return { set, name, bytes, sha256 };
    }
  }

  async get(set: string, name: string, toFile: string): Promise<void> {
    const release = await this.#release(checkName(set), false);
    const asset = release?.assets.find((a) => a.name === name && a.state === 'uploaded');
    if (!asset) throw new StoreError('store_asset_missing');
    const res = await this.#send('GET', `${API}/repos/${this.repo}/releases/assets/${asset.id}`, { headers: { accept: 'application/octet-stream' }, redirect: true });
    try {
      await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), createWriteStream(toFile));
    } catch {
      await rm(toFile, { force: true });
      throw new StoreError('store_unavailable');
    }
    const got = await hashFile(toFile);
    if (got.bytes !== asset.size) {
      await rm(toFile, { force: true });
      throw new StoreError('store_size_mismatch');
    }
  }

  async deleteSet(set: string): Promise<void> {
    const release = await this.#release(checkName(set), false);
    if (release) {
      const res = await this.#send('DELETE', `${API}/repos/${this.repo}/releases/${release.id}`, { passStatus: [404] });
      await res.body?.cancel();
      this.#releases.delete(set);
    }
    // The tag stays when only the release is deleted; a tag already gone answers 422 (or 404).
    const res = await this.#send('DELETE', `${API}/repos/${this.repo}/git/refs/tags/${encodeURIComponent(set)}`, { passStatus: [404, 422] });
    await res.body?.cancel();
  }

  async deleteAsset(set: string, name: string): Promise<void> {
    const release = await this.#release(checkName(set), false);
    if (release) await this.#removeAsset(release.id, checkName(name), release);
  }

  /** The release of `set`: from the cache, by tag, or (create) a new prerelease on the default branch. */
  async #release(set: string, create: boolean): Promise<Release | null> {
    const cached = this.#releases.get(set);
    if (cached) return cached;
    const found = await this.#send('GET', `${API}/repos/${this.repo}/releases/tags/${encodeURIComponent(set)}`, { passStatus: [404] });
    if (found.ok) return this.#remember((await found.json()) as Release);
    await found.body?.cancel();
    if (!create) return null;
    this.#defaultBranch ??= ((await this.#json<{ default_branch?: string }>('GET', '')).default_branch ?? null);
    if (!this.#defaultBranch) throw new StoreError('store_answer_invalid');
    const res = await this.#send('POST', `${API}/repos/${this.repo}/releases`, {
      headers: { 'content-type': 'application/json' },
      body: () => JSON.stringify({ tag_name: set, name: set, target_commitish: this.#defaultBranch, prerelease: true, make_latest: 'false', draft: false }),
    });
    return this.#remember((await res.json()) as Release);
  }

  #remember(r: Release): Release {
    if (typeof r?.id !== 'number' || !Array.isArray(r.assets)) throw new StoreError('store_answer_invalid');
    this.#releases.set(r.tag_name, r);
    return r;
  }

  /** Deletes the asset `name` of a release (looked up fresh: a half-done upload is not in a listing). */
  async #removeAsset(releaseId: number, name: string, release?: Release): Promise<void> {
    const assets = await this.#json<ReleaseAsset[]>('GET', `/releases/${releaseId}/assets?per_page=${PER_PAGE}`);
    for (const a of assets.filter((x) => x.name === name)) {
      const res = await this.#send('DELETE', `${API}/repos/${this.repo}/releases/assets/${a.id}`, { passStatus: [404] });
      await res.body?.cancel();
    }
    if (release) release.assets = release.assets.filter((a) => a.name !== name);
  }

  async #json<T>(method: string, path: string): Promise<T> {
    const res = await this.#send(method, `${API}/repos/${this.repo}${path}`);
    try {
      return (await res.json()) as T;
    } catch {
      throw new StoreError('store_answer_invalid', res.status);
    }
  }

  /**
   * One request with the retry rules above. Answers in `passStatus` come back to the caller; any other
   * 4xx fails at once. `body` is a factory: a stream can be sent only once. `redirect`: a 302 is followed
   * by hand to its Location without the token.
   */
  async #send(
    method: string,
    url: string,
    opts: { headers?: Record<string, string>; body?: () => RequestInit['body']; passStatus?: number[]; redirect?: boolean } = {},
  ): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      let res: Response | null = null;
      try {
        const body = opts.body?.();
        res = await this.#fetch(url, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'ernation-backup',
            ...opts.headers,
            authorization: `Bearer ${this.#token}`,
          },
          ...(body === undefined ? {} : { body, duplex: 'half' }),
          redirect: 'manual',
        } as RequestInit);
        if (opts.redirect && res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel();
          if (!location) throw new StoreError('store_answer_invalid', res.status);
          res = await this.#fetch(location, { method: 'GET', headers: { accept: 'application/octet-stream', 'user-agent': 'ernation-backup' } });
        }
      } catch (e) {
        if (e instanceof StoreError) throw e;
        res = null;
      }
      if (res && (res.ok || opts.passStatus?.includes(res.status))) return res;
      const wait = res ? await this.#waitFor(res, attempt) : BACKOFF_MS[attempt - 1]!;
      if (wait === null || attempt >= TRIES || wait > MAX_WAIT_MS) {
        const status = res?.status;
        throw new StoreError(
          status === undefined || status >= 500 ? 'store_unavailable' : status === 429 || wait !== null ? 'store_rate_limited' : status === 403 ? 'store_forbidden' : 'store_refused',
          status,
        );
      }
      await this.#sleep(wait);
    }
  }

  /** How long to wait before trying again after `res`, or null when it is not worth another try. */
  async #waitFor(res: Response, attempt: number): Promise<number | null> {
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 500) return BACKOFF_MS[attempt - 1] ?? null;
    if (res.status !== 403 && res.status !== 429) return null;
    const retryAfter = Number(res.headers.get('retry-after'));
    if (res.headers.has('retry-after') && Number.isFinite(retryAfter) && retryAfter >= 0) return retryAfter * 1000;
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (res.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset)) return Math.max(0, reset * 1000 - this.#now()) + 1000;
    // A secondary rate limit without a hint: GitHub asks for at least a minute.
    return res.status === 429 ? 60_000 : null;
  }
}

function setInfo(r: Release): SetInfo {
  return {
    name: r.tag_name,
    created_at: Date.parse(r.published_at ?? r.created_at),
    assets: r.assets.filter((a) => a.state === 'uploaded').map((a) => ({ name: a.name, bytes: a.size })),
  };
}

function checkName(name: string): string {
  if (!STORE_NAME.test(name)) throw new StoreError('store_name_invalid');
  return name;
}
