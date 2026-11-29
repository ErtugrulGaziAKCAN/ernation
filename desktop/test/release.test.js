'use strict';

// Release packaging (final review, R13): the Windows exe gets its icon and
// metadata (resource editing on, code signing off: there is no certificate),
// the Mac app is ad-hoc signed, the window icon ships inside the app, and the
// release scripts refuse arguments they do not know.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP = path.join(__dirname, '..');
const { build } = require('../package.json');
const script = (name, ...args) => spawnSync('sh', [path.join(DESKTOP, 'scripts', name), ...args], { encoding: 'utf8' });

test('Windows: resource editing stays on (exe icon and metadata), signing is off', () => {
  assert.notEqual(build.win.signAndEditExecutable, false);
  assert.equal(build.win.signExecutable, false);
  assert.equal(build.win.icon, 'build/icon.ico');
});

test('macOS: ad-hoc signed, without hardened runtime (it would reject the ad-hoc signed Electron frameworks)', () => {
  assert.equal(build.mac.identity, '-');
  assert.equal(build.mac.hardenedRuntime, false);
});

test('the window icon is packaged and used on Windows and Linux', () => {
  assert.ok(build.files.includes('build/icon.png'));
  assert.ok(fs.existsSync(path.join(DESKTOP, 'build', 'icon.png')));
  const main = fs.readFileSync(path.join(DESKTOP, 'src', 'main.js'), 'utf8');
  assert.match(main, /icon: path\.join\(__dirname, '\.\.', 'build', 'icon\.png'\)/);
});

test('release.sh --dry-run prints the version and exactly the three asset names', () => {
  const r = script('release.sh', '--dry-run');
  assert.equal(r.status, 0, r.stderr);
  const [version, ...assets] = r.stdout.trim().split('\n');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(assets, [`ErNation-${version}-mac-universal.zip`, `ErNation-${version}-win-x64.exe`, `ErNation-${version}-win-x64.zip`]);
});

test('the release scripts reject unknown or missing arguments', () => {
  for (const [name, args] of [
    ['release.sh', ['--dryrun']],
    ['release.sh', ['--dry-run', 'extra']],
    ['release-check.sh', ['--force']],
    ['release-build.sh', ['linux', '1.2.3']],
    ['release-build.sh', ['mac']],
    ['release-build.sh', ['mac', 'v1.2.3']],
    ['release-publish.sh', ['1.2.3']],
    ['release-publish.sh', ['1.2', '/tmp']],
  ]) {
    const r = script(name, ...args);
    assert.notEqual(r.status, 0, `${name} ${args.join(' ')}`);
    assert.match(r.stderr, /Kullanım|Usage/, `${name} ${args.join(' ')}`);
  }
});
