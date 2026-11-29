'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm, readdir, readFile } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { REPO, compareVersions, selectUpdate, verifyDownload, checkUpdate, downloadUpdate } = require('../src/updates');

const contents = Buffer.from('test release package');
const digest = `sha256:${createHash('sha256').update(contents).digest('hex')}`;
const asset = { digest, size: contents.length, state: 'uploaded' };
const win = { ...asset, name: 'ErNation-1.10.0-win-x64.exe', browser_download_url: 'https://example.test/win.exe' };
const winZip = { ...asset, name: 'ErNation-1.10.0-win-x64.zip', browser_download_url: 'https://example.test/win.zip' };
const mac = { ...asset, name: 'ErNation-1.10.0-mac-universal.zip', browser_download_url: 'https://example.test/mac.zip' };
const release = { tag_name: 'v1.10.0', body: 'Intro\n## Değişiklikler\n- one\n- two\n', assets: [win, winZip, mac] };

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
  assert.throws(() => selectUpdate({ ...release, assets: [{ ...win, browser_download_url: 'http://example.test/win.exe' }] }, '1.2.0', 'win32', 'x64'));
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
    return new Response(contents, { status: 200 });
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
  await assert.rejects(downloadUpdate(candidate, async () => new Response(Buffer.alloc(contents.length, 0x31))), /SHA-256/);
  await assert.rejects(downloadUpdate(candidate, async () => new Response('gone', { status: 404 })), /404/);
  assert.deepEqual(await updateDirs(), before);
});
