'use strict';

// Self-update from the public GitHub repo's Releases (adapted from Chairman
// Atlas's updater, without the gh CLI): read the latest release through the
// REST API, pick this platform's asset, stream it to a temp dir and check its
// size and SHA-256 against the digest GitHub reports. A release without a
// digest is never installed.

const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');

const REPO = 'ErtugrulGaziAKCAN/ernation';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
// Where GitHub serves (or redirects) release assets from.
const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const CONNECT_MS = 25000;
const STALL_MS = 60000;
const BUNDLE_NAME = 'ErNation.app';
const BUNDLE_ID = 'app.ernation.desktop';
const run = promisify(execFile);

const versionParts = (version) => (
  typeof version === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)
    ? version.split('.').map(Number) : null
);

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) throw new Error('Invalid version number.');
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

/** The update for this platform in `release`, null when there is none, throws when the release is unusable. */
function selectUpdate(release, current, platform, arch) {
  if (!release || typeof release !== 'object') return null;
  const version = /^v(.*)$/.exec(release.tag_name || '')?.[1];
  if (release.draft || release.prerelease || !versionParts(version) || compareVersions(version, current) <= 0) return null;
  const suffix = platform === 'win32' && arch === 'x64' ? 'win-x64.exe'
    : platform === 'darwin' && ['arm64', 'x64'].includes(arch) ? 'mac-universal.zip' : null;
  if (!suffix) return null;
  const name = `ErNation-${version}-${suffix}`;
  const matches = (release.assets || []).filter((asset) => asset && asset.name === name);
  if (matches.length !== 1) throw new Error('No update package for this platform.');
  const { digest, size, state, browser_download_url: url } = matches[0];
  if (state !== 'uploaded' || !/^sha256:[a-f0-9]{64}$/.test(digest || '') || !(Number.isSafeInteger(size) && size > 0)) {
    throw new Error('The GitHub package size or SHA-256 digest is missing.');
  }
  if (typeof url !== 'string' || !url.startsWith(`${DOWNLOAD_PREFIX}v${version}/`)) throw new Error('The GitHub package download address is not this repo\'s release.');
  const notes = typeof release.body === 'string' ? release.body.split('## Değişiklikler')[1] || '' : '';
  return { version, tag: `v${version}`, name, url, digest, size, notes: notes.trim().slice(0, 2000) };
}

async function request(fetchFn, url, init) {
  try {
    return await fetchFn(url, init);
  } catch (error) {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new Error('The GitHub connection timed out.');
    throw new Error('Could not reach GitHub. Check the internet connection.');
  }
}

/** The newer release for this platform, or null. A repo with no release yet (404) has no update. */
async function checkUpdate(current, platform = process.platform, arch = process.arch, fetchFn = fetch) {
  const response = await request(fetchFn, LATEST_URL, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(25000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  return selectUpdate(await response.json(), current, platform, arch);
}

async function verifyDownload(file, { size, digest }) {
  if ((await fs.stat(file)).size !== size) throw new Error('The update package size does not match.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (`sha256:${hash.digest('hex')}` !== digest) throw new Error('The update package failed its SHA-256 check.');
}

/**
 * Streams the asset into a fresh temp dir and verifies it; the dir is removed
 * again on any failure. There is no overall deadline (the Mac zip is over
 * 200 MB): the connection must answer within `connectMs` and then may not go
 * `stallMs` without a byte. The final address after redirects must be one of
 * GitHub's asset hosts, and the download stops once it outgrows the size
 * GitHub reported.
 */
async function downloadUpdate(candidate, fetchFn = fetch, { connectMs = CONNECT_MS, stallMs = STALL_MS } = {}) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ernation-update-'));
  const file = path.join(directory, candidate.name);
  const controller = new AbortController();
  let timer = null;
  let stalled = false;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; controller.abort(); }, ms);
  };
  try {
    arm(connectMs);
    const response = await request(fetchFn, candidate.url, {
      headers: { Accept: 'application/octet-stream' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`The update download failed (${response.status}).`);
    let host = '';
    try { host = new URL(response.url).hostname; } catch { /* no final address */ }
    if (!DOWNLOAD_HOSTS.has(host)) throw new Error('The update download was redirected away from GitHub.');
    arm(stallMs);
    let written = 0;
    const guard = new Transform({
      transform(chunk, _encoding, callback) {
        written += chunk.length;
        if (written > candidate.size) return callback(new Error('The update package is larger than GitHub reported.'));
        arm(stallMs);
        return callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body), guard, createWriteStream(file), { signal: controller.signal });
    } catch (error) {
      if (stalled) throw new Error(`The update download stalled (no data for ${Math.round(stallMs / 1000)} s).`);
      throw error;
    }
    clearTimeout(timer);
    await verifyDownload(file, candidate);
    return { file, directory };
  } catch (error) {
    clearTimeout(timer);
    controller.abort();
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** How long to wait before downloading again after `failures` failed downloads in a row: 1 h, 2 h, 4 h … at most 24 h. */
function downloadBackoffMs(failures) {
  if (!(failures > 0)) return 0;
  return Math.min(2 ** (failures - 1), 24) * 60 * 60 * 1000;
}

/** The installed macOS bundle for Electron's app path (…/ErNation.app/Contents/Resources/app.asar). */
const bundlePath = (appPath) => path.resolve(appPath, '../../..');

/**
 * Removes update leftovers older than `maxAgeMs`: directories directly in each
 * `dir` whose name starts with its `prefix` (a finished Windows handoff, a
 * macOS stage left by a timed-out or rolled-back swap). Symlinks and files are
 * never touched. Returns the removed paths.
 */
async function pruneUpdateLeftovers(places, { now = Date.now(), maxAgeMs = 60 * 60 * 1000 } = {}) {
  const removed = [];
  for (const { dir, prefix } of places) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix) || !entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      try {
        const stat = await fs.lstat(full);
        if (!stat.isDirectory() || stat.isSymbolicLink() || now - stat.mtimeMs < maxAgeMs) continue;
        await fs.rm(full, { recursive: true, force: true });
        removed.push(full);
      } catch { /* in use or gone: next start */ }
    }
  }
  return removed;
}

function startDetached(executable, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// Stage on the same volume before quitting; restore the old bundle if the swap fails.
const MAC_SWAP = `
set -eu
old="$1"
new="$2"
stage="$3"
pid="$4"
for n in $(seq 1 30); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi
mv "$old" "$stage/previous.app"
if mv "$new" "$old" && /usr/bin/open "$old"; then
  rm -rf "$stage"
else
  if [ -e "$old" ]; then mv "$old" "$stage/failed.app"; fi
  mv "$stage/previous.app" "$old"
  /usr/bin/open "$old"
  exit 1
fi
`;

/**
 * Starts the install, to run once this app quits. Windows: the NSIS installer
 * runs detached. macOS: the zip is unpacked next to the installed bundle, its
 * identity and version are checked, and a detached script swaps the bundles
 * once this process has exited.
 */
async function prepareInstall(download, candidate, appPath) {
  await verifyDownload(download.file, candidate);
  if (process.platform === 'win32') {
    await startDetached(download.file, []);
    return;
  }
  const bundle = bundlePath(appPath);
  if (path.basename(bundle) !== BUNDLE_NAME) throw new Error('The installed ErNation app bundle was not found.');
  const stage = await fs.mkdtemp(path.join(path.dirname(bundle), '.ernation-update-'));
  const replacement = path.join(stage, BUNDLE_NAME);
  try {
    await run('/usr/bin/ditto', ['-x', '-k', download.file, stage], { timeout: 60000 });
    const plist = path.join(replacement, 'Contents', 'Info.plist');
    const read = async (key) => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])).stdout.trim();
    if ((await read('CFBundleIdentifier')) !== BUNDLE_ID
        || (await read('CFBundleShortVersionString')) !== candidate.version) {
      throw new Error('The macOS package identity or version does not match.');
    }
    await startDetached('/bin/sh', ['-c', MAC_SWAP, 'ernation-update', bundle, replacement, stage, String(process.pid)]);
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

module.exports = {
  REPO, compareVersions, selectUpdate, verifyDownload, checkUpdate, downloadUpdate, downloadBackoffMs,
  bundlePath, pruneUpdateLeftovers, prepareInstall,
};
