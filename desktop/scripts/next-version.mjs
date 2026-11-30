#!/usr/bin/env node
// Prints the version the next desktop release gets: package.json's version when its tag is
// free and no higher tag exists, otherwise the highest tag with its patch + 1. CI and
// `sh desktop/scripts/release.sh` share it, so a push never needs a hand-made version bump.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { compareVersions } = require('../src/updates.js');

export function nextVersion(base, tagNames) {
  const tags = tagNames
    .map((tag) => tag.trim())
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .map((tag) => tag.slice(1));
  if (!tags.includes(base) && !tags.some((v) => compareVersions(v, base) > 0)) return base;
  const top = [base, ...tags].sort(compareVersions).pop();
  const [major, minor, patch] = top.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { version } = require('../package.json');
  const tags = execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).split('\n');
  process.stdout.write(`${nextVersion(version, tags)}\n`);
}
