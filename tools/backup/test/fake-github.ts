// An in-memory stand-in for the parts of GitHub's REST API the release store uses: the repository
// (default branch), releases (list with paging, by tag, create, delete), release assets (upload on
// uploads.github.com, list, delete, download through a redirect to an object host) and tag refs. A release
// is created with its tag, and deleting a release leaves the tag, as on GitHub. Nothing leaves the process.
export const FAKE_TOKEN = 'fake-github-token-for-tests';
/** GitHub's release `created_at` is the date of the commit the tag points to: here the backup repo's README commit. */
export const FAKE_COMMIT_DATE = Date.UTC(2026, 5, 1, 12, 0);
export const FAKE_REPO = 'sahip/yedek-deposu';

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const OBJECTS = 'https://objects.githubusercontent.test';

type FakeAsset = { id: number; name: string; bytes: Uint8Array; state: 'uploaded' | 'starter' };
type FakeRelease = {
  id: number;
  tag_name: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  make_latest: string | undefined;
  target_commitish: string;
  /** The target commit's date, as GitHub documents it (not when the release was made). */
  created_at: number;
  /** When the release was made (the fake's clock). */
  published_at: number;
  assets: FakeAsset[];
};

export class FakeGitHub {
  readonly repo: string;
  readonly releases: FakeRelease[] = [];
  readonly tags = new Set<string>();
  /** What happened, in order: `create <tag>`, `upload <tag>/<name>`, `delete-release <tag>`, `delete-tag <tag>`. */
  readonly events: string[] = [];
  /** Every request: method, URL and the headers the store sent. */
  readonly requests: { method: string; url: string; headers: Headers }[] = [];
  /** Answers sent before the real one, in order (a 429, a 502, …). */
  readonly queue: (() => Response)[] = [];
  /** When a release is made (its published_at, ms). */
  clock = Date.UTC(2026, 11, 2, 3, 47);
  /** The next upload is stored one byte short (and reported with that size), as a broken upload would be. */
  truncateNextUpload = false;
  #ids = 1;

  constructor(repo = FAKE_REPO) {
    this.repo = repo;
  }

  release(tag: string): FakeRelease | undefined {
    return this.releases.find((r) => r.tag_name === tag);
  }

  /** Adds a release with assets directly (no request). */
  seed(tag: string, assets: Record<string, Uint8Array>, publishedAt = this.clock): FakeRelease {
    const r = this.#create(tag, 'main', publishedAt);
    for (const [name, bytes] of Object.entries(assets)) r.assets.push({ id: this.#ids++, name, bytes, state: 'uploaded' });
    return r;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    this.requests.push({ method, url: url.href, headers });
    const body = init?.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : null;
    if (url.origin === OBJECTS) {
      // The signed object URL takes no token (GitHub's redirect target is another host).
      if (headers.has('authorization')) return json({ message: 'token sent to the object host' }, 400);
      const asset = this.releases.flatMap((r) => r.assets).find((a) => `/${a.id}` === url.pathname);
      return asset ? new Response(asset.bytes) : json({ message: 'Not Found' }, 404);
    }
    const queued = this.queue.shift();
    if (queued) return queued();
    if (headers.get('authorization') !== `Bearer ${FAKE_TOKEN}`) return json({ message: 'Bad credentials' }, 401);
    const base = `/repos/${this.repo}`;
    const path = url.pathname;
    if (url.origin === UPLOADS) {
      const m = new RegExp(`^${base}/releases/(\\d+)/assets$`).exec(path);
      const release = m ? this.releases.find((r) => r.id === Number(m[1])) : undefined;
      if (method !== 'POST' || !release) return json({ message: 'Not Found' }, 404);
      const name = url.searchParams.get('name') ?? '';
      const length = headers.get('content-length');
      if (length === null || Number(length) !== (body?.length ?? 0)) return json({ message: 'Content-Length does not match the body' }, 400);
      if (release.assets.some((a) => a.name === name)) return json({ message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'already_exists', field: 'name' }] }, 422);
      let stored = body ?? new Uint8Array();
      if (this.truncateNextUpload) {
        this.truncateNextUpload = false;
        stored = stored.slice(0, -1);
      }
      const asset: FakeAsset = { id: this.#ids++, name, bytes: stored, state: 'uploaded' };
      release.assets.push(asset);
      this.events.push(`upload ${release.tag_name}/${name}`);
      return json(assetJson(asset), 201);
    }
    if (url.origin !== API) return json({ message: 'Not Found' }, 404);
    if (method === 'GET' && path === base) return json({ full_name: this.repo, private: true, default_branch: 'main' });
    if (method === 'GET' && path === `${base}/releases`) {
      const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 30), 100);
      const page = Number(url.searchParams.get('page') ?? 1);
      const newestFirst = [...this.releases].reverse();
      return json(newestFirst.slice((page - 1) * perPage, page * perPage).map(releaseJson));
    }
    if (method === 'POST' && path === `${base}/releases`) {
      const b = JSON.parse(new TextDecoder().decode(body ?? new Uint8Array())) as Record<string, unknown>;
      const tag = String(b.tag_name);
      if (this.release(tag)) return json({ message: 'Validation Failed', errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }] }, 422);
      const r = this.#create(tag, String(b.target_commitish ?? 'main'), this.clock);
      r.name = String(b.name ?? tag);
      r.prerelease = b.prerelease === true;
      r.draft = b.draft === true;
      r.make_latest = typeof b.make_latest === 'string' ? b.make_latest : undefined;
      this.events.push(`create ${tag}`);
      return json(releaseJson(r), 201);
    }
    let m = new RegExp(`^${base}/releases/tags/(.+)$`).exec(path);
    if (m && method === 'GET') {
      const r = this.release(decodeURIComponent(m[1]!));
      return r ? json(releaseJson(r)) : json({ message: 'Not Found' }, 404);
    }
    m = new RegExp(`^${base}/releases/assets/(\\d+)$`).exec(path);
    if (m) {
      const owner = this.releases.find((r) => r.assets.some((a) => a.id === Number(m![1])));
      const asset = owner?.assets.find((a) => a.id === Number(m![1]));
      if (!owner || !asset) return json({ message: 'Not Found' }, 404);
      if (method === 'DELETE') {
        owner.assets.splice(owner.assets.indexOf(asset), 1);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && headers.get('accept') === 'application/octet-stream') return new Response(null, { status: 302, headers: { location: `${OBJECTS}/${asset.id}` } });
      if (method === 'GET') return json(assetJson(asset));
    }
    m = new RegExp(`^${base}/releases/(\\d+)/assets$`).exec(path);
    if (m && method === 'GET') {
      const r = this.releases.find((x) => x.id === Number(m![1]));
      return r ? json(r.assets.map(assetJson)) : json({ message: 'Not Found' }, 404);
    }
    m = new RegExp(`^${base}/releases/(\\d+)$`).exec(path);
    if (m && method === 'DELETE') {
      const r = this.releases.find((x) => x.id === Number(m![1]));
      if (!r) return json({ message: 'Not Found' }, 404);
      this.releases.splice(this.releases.indexOf(r), 1);
      this.events.push(`delete-release ${r.tag_name}`);
      return new Response(null, { status: 204 });
    }
    m = new RegExp(`^${base}/git/refs/tags/(.+)$`).exec(path);
    if (m && method === 'DELETE') {
      const tag = decodeURIComponent(m[1]!);
      if (!this.tags.delete(tag)) return json({ message: 'Reference does not exist' }, 422);
      this.events.push(`delete-tag ${tag}`);
      return new Response(null, { status: 204 });
    }
    return json({ message: 'Not Found' }, 404);
  };

  #create(tag: string, target: string, publishedAt: number): FakeRelease {
    const r: FakeRelease = {
      id: this.#ids++,
      tag_name: tag,
      name: tag,
      draft: false,
      prerelease: true,
      make_latest: 'false',
      target_commitish: target,
      created_at: FAKE_COMMIT_DATE,
      published_at: publishedAt,
      assets: [],
    };
    this.releases.push(r);
    this.tags.add(tag);
    return r;
  }
}

function releaseJson(r: FakeRelease) {
  return {
    id: r.id,
    tag_name: r.tag_name,
    name: r.name,
    draft: r.draft,
    prerelease: r.prerelease,
    target_commitish: r.target_commitish,
    created_at: new Date(r.created_at).toISOString(),
    published_at: r.draft ? null : new Date(r.published_at).toISOString(),
    upload_url: `${UPLOADS}/repos/x/y/releases/${r.id}/assets{?name,label}`,
    assets: r.assets.map(assetJson),
  };
}

function assetJson(a: FakeAsset) {
  return { id: a.id, name: a.name, size: a.bytes.length, state: a.state, content_type: 'application/octet-stream' };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A rate-limit answer: 429 (or 403) with `Retry-After` seconds or an `x-ratelimit-reset` epoch second. */
export function rateLimited(status: 403 | 429, headers: Record<string, string>): () => Response {
  return () => json({ message: 'API rate limit exceeded' }, status, headers);
}

/** A 502 from GitHub's edge. */
export function badGateway(): () => Response {
  return () => new Response('<html>502</html>', { status: 502 });
}
