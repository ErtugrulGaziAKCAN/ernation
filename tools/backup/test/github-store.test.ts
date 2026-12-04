import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitHubReleaseStore } from '../src/store/github';
import { badGateway, FAKE_REPO, FAKE_TOKEN, FakeGitHub, rateLimited } from './fake-github';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));

describe('GitHubReleaseStore', () => {
  let dir: string;
  let gh: FakeGitHub;
  let sleeps: number[];
  let store: GitHubReleaseStore;
  const NOW = Date.UTC(2026, 11, 4, 3, 50);

  const file = async (name: string, bytes: Buffer) => {
    const path = join(dir, name);
    await writeFile(path, bytes);
    return path;
  };

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'gh-'));
    gh = new FakeGitHub();
    sleeps = [];
    store = new GitHubReleaseStore(FAKE_REPO, FAKE_TOKEN, gh.fetch, { sleep: async (ms) => void sleeps.push(ms), now: () => NOW });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('put creates the release once and uploads with Content-Length', async () => {
    const a = randomBytes(3_000);
    const b = randomBytes(10);
    const first = await store.put('parca-2026-12-04', 'history-2026-12-04-1.ndjson.gz.age', await file('a', a));
    await store.put('parca-2026-12-04', 'files-2026-12-04-1.tar.age', await file('b', b));
    expect(first).toEqual({ set: 'parca-2026-12-04', name: 'history-2026-12-04-1.ndjson.gz.age', bytes: 3_000, sha256: createHash('sha256').update(a).digest('hex') });
    expect(gh.events).toEqual(['create parca-2026-12-04', 'upload parca-2026-12-04/history-2026-12-04-1.ndjson.gz.age', 'upload parca-2026-12-04/files-2026-12-04-1.tar.age']);
    const release = gh.release('parca-2026-12-04')!;
    // A prerelease that never becomes "latest", tagged on the default branch.
    expect(release).toMatchObject({ prerelease: true, draft: false, make_latest: 'false', target_commitish: 'main' });
    expect(Buffer.from(release.assets[0]!.bytes).equals(a)).toBe(true);
    const uploads = gh.requests.filter((r) => r.url.startsWith('https://uploads.github.com/'));
    expect(uploads.map((r) => [r.method, r.url, r.headers.get('content-length'), r.headers.get('content-type')])).toEqual([
      ['POST', `https://uploads.github.com/repos/${FAKE_REPO}/releases/${release.id}/assets?name=history-2026-12-04-1.ndjson.gz.age`, '3000', 'application/octet-stream'],
      ['POST', `https://uploads.github.com/repos/${FAKE_REPO}/releases/${release.id}/assets?name=files-2026-12-04-1.tar.age`, '10', 'application/octet-stream'],
    ]);
    // Every request carries the token as a bearer and the API version.
    for (const r of gh.requests) {
      expect(r.headers.get('authorization')).toBe(`Bearer ${FAKE_TOKEN}`);
      expect(r.headers.get('x-github-api-version')).toBe('2022-11-28');
    }

    // A second store (the next run) finds the release instead of creating it.
    const again = new GitHubReleaseStore(FAKE_REPO, FAKE_TOKEN, gh.fetch);
    await again.put('parca-2026-12-04', 'rooms.tar.age', await file('c', randomBytes(5)));
    expect(gh.events.filter((e) => e.startsWith('create'))).toEqual(['create parca-2026-12-04']);

    // get follows the redirect to the object host without the token and writes the bytes.
    const out = join(dir, 'out');
    await store.get('parca-2026-12-04', 'history-2026-12-04-1.ndjson.gz.age', out);
    expect((await readFile(out)).equals(a)).toBe(true);
    const objectAsk = gh.requests.find((r) => r.url.startsWith('https://objects.githubusercontent.test/'))!;
    expect(objectAsk.headers.get('authorization')).toBeNull();
    await expect(store.get('parca-2026-12-04', 'yok.age', out)).rejects.toMatchObject({ code: 'store_asset_missing' });
  });

  it('an upload left half done by a failed attempt is deleted and sent again', async () => {
    const bytes = randomBytes(100);
    const release = gh.seed('gece-2026-12-04', {});
    await store.listSets();
    // A 502 that leaves a "starter" asset with the same name behind, as GitHub does.
    gh.queue.push(() => {
      release.assets.push({ id: 999, name: 'd1.tar.gz.age', bytes: new Uint8Array(), state: 'starter' });
      return badGateway()();
    });
    const asset = await store.put('gece-2026-12-04', 'd1.tar.gz.age', await file('d1', bytes));
    expect(asset.bytes).toBe(100);
    expect(release.assets.map((a) => [a.name, a.state, a.bytes.length])).toEqual([['d1.tar.gz.age', 'uploaded', 100]]);
    expect(sleeps).toHaveLength(1);
  });

  it('deleteSet removes the release and its tag', async () => {
    gh.seed('gece-2026-12-01', { 'manifest.json.gz': randomBytes(10) });
    gh.seed('parca-2026-12-01', { 'files-2026-12-01-1.tar.age': randomBytes(10) });
    await store.deleteSet('gece-2026-12-01');
    expect(gh.release('gece-2026-12-01')).toBeUndefined();
    expect(gh.tags.has('gece-2026-12-01')).toBe(false);
    expect(gh.release('parca-2026-12-01')).toBeDefined();
    expect(gh.events).toEqual(['delete-release gece-2026-12-01', 'delete-tag gece-2026-12-01']);
    // A tag whose release is already gone (a run killed between the two deletes) is still removed; a set
    // that is fully gone is not an error.
    gh.tags.add('gece-2026-11-30');
    await store.deleteSet('gece-2026-11-30');
    expect(gh.tags.has('gece-2026-11-30')).toBe(false);
    await store.deleteSet('gece-2026-11-29');
    expect((await store.listSets()).map((s) => s.name)).toEqual(['parca-2026-12-01']);
  });

  it('listSets walks 3 pages', async () => {
    for (let i = 0; i < 250; i++) gh.seed(`parca-2026-01-01-${i + 1}`, { [`p${i}.age`]: randomBytes(i % 7) }, Date.UTC(2026, 0, 1) + i * 1000);
    // A draft and a release with a tag outside the store's names are not sets.
    gh.seed('gece-2026-12-03', {}).draft = true;
    gh.seed('v1 release', {});
    const sets = await store.listSets();
    expect(sets).toHaveLength(250);
    const pages = gh.requests.filter((r) => new URL(r.url).pathname === `/repos/${FAKE_REPO}/releases`).map((r) => new URL(r.url).searchParams);
    expect(pages.map((p) => [p.get('per_page'), p.get('page')])).toEqual([
      ['100', '1'],
      ['100', '2'],
      ['100', '3'],
    ]);
    const s = sets.find((x) => x.name === 'parca-2026-01-01-10')!;
    expect(s).toEqual({ name: 'parca-2026-01-01-10', created_at: Date.UTC(2026, 0, 1) + 9_000, assets: [{ name: 'p9.age', bytes: 2 }] });
    // A half-uploaded asset is not listed.
    gh.release('parca-2026-01-01-1')!.assets.push({ id: 5_000, name: 'yarim.age', bytes: new Uint8Array(3), state: 'starter' });
    expect((await store.listSets()).find((x) => x.name === 'parca-2026-01-01-1')!.assets.map((a) => a.name)).toEqual(['p0.age']);
  });

  it('a 429 with Retry-After 2 waits and retries', async () => {
    gh.queue.push(rateLimited(429, { 'retry-after': '2' }));
    expect(await store.listSets()).toEqual([]);
    expect(sleeps).toEqual([2_000]);

    // A 403 at the rate limit waits until x-ratelimit-reset.
    sleeps.length = 0;
    gh.queue.push(rateLimited(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(NOW / 1000) + 30) }));
    expect(await store.listSets()).toEqual([]);
    expect(sleeps).toEqual([31_000]);

    // Five tries, then the run fails with a code; a 403 that is not a rate limit fails at once.
    sleeps.length = 0;
    for (let i = 0; i < 5; i++) gh.queue.push(rateLimited(429, { 'retry-after': '1' }));
    await expect(store.listSets()).rejects.toMatchObject({ code: 'store_rate_limited' });
    expect(sleeps).toHaveLength(4);
    gh.queue.length = 0;
    gh.queue.push(() => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 }));
    await expect(store.listSets()).rejects.toMatchObject({ code: 'store_forbidden' });

    // A wait longer than 15 minutes is not waited for.
    sleeps.length = 0;
    gh.queue.push(rateLimited(429, { 'retry-after': '3600' }));
    await expect(store.listSets()).rejects.toMatchObject({ code: 'store_rate_limited' });
    expect(sleeps).toEqual([]);
  });

  it('errors never carry the token', async () => {
    const bad = new GitHubReleaseStore(FAKE_REPO, 'wrong-token-value', gh.fetch);
    const err = (await bad.listSets().catch((e: unknown) => e)) as Error;
    expect(err).toMatchObject({ code: 'store_refused' });
    expect(`${err.message} ${err.stack}`).not.toContain('wrong-token-value');
    expect(() => new GitHubReleaseStore('not a repo', FAKE_TOKEN)).toThrow('store_repo_invalid');
  });
});
