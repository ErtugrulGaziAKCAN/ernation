'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm, readdir, readFile, symlink, utimes, stat } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const {
  REPO, compareVersions, selectUpdate, verifyDownload, checkUpdate, downloadUpdate, downloadBackoffMs, bundlePath, pruneUpdateLeftovers,
} = require('../src/updates');

const contents = Buffer.from('test release package');
const digest = `sha256:${createHash('sha256').update(contents).digest('hex')}`;
const asset = { digest, size: contents.length, state: 'uploaded' };
const DL = 'https://github.com/ErtugrulGaziAKCAN/ernation/releases/download/v1.10.0/';
const win = { ...asset, name: 'ErNation-1.10.0-win-x64.exe', browser_download_url: `${DL}ErNation-1.10.0-win-x64.exe` };
const winZip = { ...asset, name: 'ErNation-1.10.0-win-x64.zip', browser_download_url: `${DL}ErNation-1.10.0-win-x64.zip` };
const mac = { ...asset, name: 'ErNation-1.10.0-mac-universal.zip', browser_download_url: `${DL}ErNation-1.10.0-mac-universal.zip` };
const release = { tag_name: 'v1.10.0', body: 'Intro\n## Değişiklikler\n- one\n- two\n', assets: [win, winZip, mac] };

const ASSET_HOST_URL = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc';

/** A download answer as fetch gives it after following redirects (`url` is the final address). */
function answer(body, { status = 200, url = ASSET_HOST_URL } = {}) {
  const response = new Response(body, { status });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

/** A body that sends `chunks` one by one, `gapMs` apart, then ends (or hangs when `hang`). */
function slowBody(chunks, gapMs, { hang = false } = {}) {
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      await new Promise((r) => setTimeout(r, gapMs));
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else if (hang) await new Promise(() => {});
      else controller.close();
    },
  });
}

const updateDirs = async () => (await readdir(tmpdir())).filter((n) => n.startsWith('ernation-update-'));

test('the repo is the public ErNation repo', () => {
  assert.equal(REPO, 'ErtugrulGaziAKCAN/ernation');
});

test('compareVersions orders numerically and refuses junk', () => {
  assert.ok(compareVersions('1.10.0', '1.9.5') > 0);
  assert.ok(compareVersions('0.1.0', '0.1.1') < 0);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.throws(() => compareVersions('1.0', '1.0.0'));
  assert.throws(() => compareVersions('01.0.0', '1.0.0'));
});

test('selectUpdate picks the right asset per platform', () => {
  const w = selectUpdate(release, '1.2.0', 'win32', 'x64');
  assert.equal(w.name, win.name);
  assert.equal(w.url, win.browser_download_url);
  assert.equal(w.version, '1.10.0');
  assert.equal(w.tag, 'v1.10.0');
  assert.equal(w.digest, digest);
  assert.equal(w.size, contents.length);
  assert.equal(w.notes, '- one\n- two');
  assert.equal(selectUpdate(release, '1.2.0', 'darwin', 'arm64').name, mac.name);
  assert.equal(selectUpdate(release, '1.2.0', 'darwin', 'x64').name, mac.name);
  assert.equal(selectUpdate(release, '1.2.0', 'linux', 'x64'), null);
  assert.equal(selectUpdate(release, '1.2.0', 'win32', 'arm64'), null);
});

test('selectUpdate skips drafts, prereleases, bad tags and releases that are not newer', () => {
  assert.equal(selectUpdate(release, '1.10.0', 'win32', 'x64'), null);
  assert.equal(selectUpdate(release, '2.0.0', 'win32', 'x64'), null);
  assert.equal(selectUpdate({ ...release, prerelease: true }, '1.2.0', 'win32', 'x64'), null);
  assert.equal(selectUpdate({ ...release, draft: true }, '1.2.0', 'win32', 'x64'), null);
  assert.equal(selectUpdate({ ...release, tag_name: 'v1.10.0/other' }, '1.2.0', 'win32', 'x64'), null);
  assert.equal(selectUpdate({ ...release, tag_name: '1.10.0' }, '1.2.0', 'win32', 'x64'), null);
});

test('selectUpdate refuses a missing asset, a duplicate, a missing digest or size, or an unfinished upload', () => {
  assert.throws(() => selectUpdate({ ...release, assets: [mac] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [win, win] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, digest: null }] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, digest: 'sha256:abc' }] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, size: 0 }] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, state: 'starter' }] }, '1.2.0', 'win32', 'x64'));
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, browser_download_url: 'https://example.test/win.exe' }] }, '1.2.0', 'win32', 'x64'));
});

test('selectUpdate pins the download to this repo\'s release of that version', () => {
  const at = (url) => () => selectUpdate({ ...release, assets: [{ ...win, browser_download_url: url }] }, '1.2.0', 'win32', 'x64');
  assert.throws(at(`http://github.com/ErtugrulGaziAKCAN/ernation/releases/download/v1.10.0/${win.name}`));
  assert.throws(at(`https://github.com/someone/ernation/releases/download/v1.10.0/${win.name}`));
  assert.throws(at(`https://github.com/ErtugrulGaziAKCAN/ernation/releases/download/v1.9.0/${win.name}`));
  assert.throws(at(`https://github.com.evil.test/ErtugrulGaziAKCAN/ernation/releases/download/v1.10.0/${win.name}`));
  assert.equal(at(`${DL}${win.name}`)().url, `${DL}${win.name}`);
});

test('verifyDownload rejects a size or hash mismatch', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ernation-verify-test-'));
  const file = path.join(directory, win.name);
  try {
    await writeFile(file, contents);
    await verifyDownload(file, win);
    await assert.rejects(verifyDownload(file, { ...win, size: 1 }), /size/);
    await writeFile(file, Buffer.alloc(contents.length, 0x31));
    await assert.rejects(verifyDownload(file, win), /SHA-256/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('checkUpdate asks the GitHub REST API for the latest release and yields a candidate', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(release), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const candidate = await checkUpdate('0.1.0', 'darwin', 'arm64', fetchFn);
  assert.equal(candidate.name, mac.name);
  assert.equal(candidate.url, mac.browser_download_url);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/ErtugrulGaziAKCAN/ernation/releases/latest');
  assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(await checkUpdate('1.10.0', 'darwin', 'arm64', fetchFn), null);
});

test('checkUpdate: no release yet is no update; other HTTP errors throw', async () => {
  assert.equal(await checkUpdate('0.1.0', 'darwin', 'arm64', async () => new Response('{}', { status: 404 })), null);
  await assert.rejects(checkUpdate('0.1.0', 'darwin', 'arm64', async () => new Response('{}', { status: 500 })), /500/);
  await assert.rejects(checkUpdate('0.1.0', 'darwin', 'arm64', async () => { throw new TypeError('fetch failed'); }), /GitHub/);
});

test('downloadUpdate streams the asset to a temp dir and verifies it', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const seen = [];
  const download = await downloadUpdate(candidate, async (url, init) => {
    seen.push({ url, init });
    return answer(contents);
  });
  try {
    assert.equal(seen[0].url, win.browser_download_url);
    assert.equal(seen[0].init.redirect, 'follow');
    assert.ok(seen[0].init.signal instanceof AbortSignal);
    assert.ok(path.basename(download.directory).startsWith('ernation-update-'));
    assert.equal(download.file, path.join(download.directory, win.name));
    assert.deepEqual(await readFile(download.file), contents);
  } finally {
    await rm(download.directory, { recursive: true, force: true });
  }
});

test('downloadUpdate deletes its temp dir on a hash mismatch or an HTTP error', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const before = await updateDirs();
  await assert.rejects(downloadUpdate(candidate, async () => answer(Buffer.alloc(contents.length, 0x31))), /SHA-256/);
  await assert.rejects(downloadUpdate(candidate, async () => answer('gone', { status: 404 })), /404/);
  assert.deepEqual(await updateDirs(), before);
});

test('downloadUpdate has no overall deadline: a slow but steady stream finishes', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const chunks = [...contents].map((b) => new Uint8Array([b]));
  // 20 chunks 30 ms apart (about 600 ms) with a 150 ms stall limit: four times the limit in all, never a gap that long.
  const started = Date.now();
  const download = await downloadUpdate(candidate, async () => answer(slowBody(chunks, 30)), { connectMs: 150, stallMs: 150 });
  try {
    assert.ok(Date.now() - started > 3 * 150);
    assert.deepEqual(await readFile(download.file), contents);
  } finally {
    await rm(download.directory, { recursive: true, force: true });
  }
});

test('downloadUpdate aborts a stalled stream and removes its temp dir', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const before = await updateDirs();
  const half = [contents.subarray(0, 5), contents.subarray(5, 10)];
  await assert.rejects(
    downloadUpdate(candidate, async () => answer(slowBody(half, 10, { hang: true })), { connectMs: 150, stallMs: 150 }),
    /stalled/,
  );
  assert.deepEqual(await updateDirs(), before);
});

test('downloadUpdate gives up when the connection never answers', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const before = await updateDirs();
  const never = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  await assert.rejects(downloadUpdate(candidate, never, { connectMs: 100, stallMs: 1000 }), /timed out/);
  assert.deepEqual(await updateDirs(), before);
});

test('downloadUpdate refuses a final address outside GitHub\'s asset hosts', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const before = await updateDirs();
  await assert.rejects(downloadUpdate(candidate, async () => answer(contents, { url: 'https://evil.example.com/x.exe' })), /redirected/);
  await assert.rejects(downloadUpdate(candidate, async () => answer(contents, { url: '' })), /redirected/);
  for (const host of ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']) {
    const download = await downloadUpdate(candidate, async () => answer(contents, { url: `https://${host}/a` }));
    await rm(download.directory, { recursive: true, force: true });
  }
  assert.deepEqual(await updateDirs(), before);
});

test('downloadUpdate stops once the download outgrows the reported size', async () => {
  const candidate = selectUpdate(release, '1.2.0', 'win32', 'x64');
  const before = await updateDirs();
  let pulled = 0;
  // An endless body: the download must stop on its own instead of filling the disk.
  const endless = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(8)); } });
  await assert.rejects(downloadUpdate(candidate, async () => answer(endless)), /larger than GitHub reported/);
  assert.ok(pulled < 100);
  assert.deepEqual(await updateDirs(), before);
});

test('downloadBackoffMs doubles from 1 hour up to 24 hours', () => {
  const h = 60 * 60 * 1000;
  assert.equal(downloadBackoffMs(0), 0);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map(downloadBackoffMs), [h, 2 * h, 4 * h, 8 * h, 16 * h, 24 * h, 24 * h]);
});

test('bundlePath finds the .app from the asar path', () => {
  assert.equal(bundlePath('/Applications/ErNation.app/Contents/Resources/app.asar'), '/Applications/ErNation.app');
});

test('pruneUpdateLeftovers removes only old directories with the exact prefixes, never symlinks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ernation-prune-test-'));
  try {
    const temp = path.join(root, 'temp');
    const apps = path.join(root, 'apps');
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'keep.txt'), 'x');
    const make = async (dir, name, { old = true, file = false } = {}) => {
      const full = path.join(dir, name);
      if (file) await writeFile(full, 'x');
      else { await mkdir(full, { recursive: true }); await writeFile(path.join(full, 'inner'), 'x'); }
      if (old) { const t = new Date(Date.now() - 2 * 60 * 60 * 1000); await utimes(full, t, t); }
      return full;
    };
    await mkdir(temp); await mkdir(apps);
    const oldTemp = await make(temp, 'ernation-update-old');
    const newTemp = await make(temp, 'ernation-update-new', { old: false });
    const otherTemp = await make(temp, 'other-old');
    const fileTemp = await make(temp, 'ernation-update-file', { file: true });
    const oldStage = await make(apps, '.ernation-update-stage');
    const unhidden = await make(apps, 'ernation-update-not-a-stage');
    const app = await make(apps, 'ErNation.app');
    const link = path.join(temp, 'ernation-update-link');
    await symlink(outside, link);
    const removed = await pruneUpdateLeftovers([
      { dir: temp, prefix: 'ernation-update-' },
      { dir: apps, prefix: '.ernation-update-' },
      { dir: path.join(root, 'missing'), prefix: 'ernation-update-' },
    ]);
    assert.deepEqual(removed.sort(), [oldStage, oldTemp].sort());
    const exists = async (p) => stat(p).then(() => true, () => false);
    assert.equal(await exists(oldTemp), false);
    assert.equal(await exists(oldStage), false);
    for (const kept of [newTemp, otherTemp, fileTemp, unhidden, app, link, path.join(outside, 'keep.txt')]) assert.ok(await exists(kept), kept);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
