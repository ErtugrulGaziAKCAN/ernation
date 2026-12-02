// Suites that need the real `age` binary (F44): they run when `age` is on PATH; otherwise they are skipped
// with one line, unless REQUIRE_AGE=1 (CI), where a missing `age` fails them.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'vitest';

export const SKIP_LINE = 'age bulunamadı; şifreleme testleri atlandı';

export function ageOnPath(): boolean {
  const r = spawnSync('age', ['--version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

export function describeAge(name: string, fn: () => void): void {
  if (ageOnPath()) {
    describe(name, fn);
    return;
  }
  if (process.env.REQUIRE_AGE === '1') {
    describe(name, () => {
      it('needs age on PATH (REQUIRE_AGE=1)', () => {
        throw new Error('age bulunamadı; REQUIRE_AGE=1 ile şifreleme testleri zorunlu');
      });
    });
    return;
  }
  process.stderr.write(`${SKIP_LINE}\n`);
  describe.skip(name, fn);
}

/** A fresh test key pair from `age-keygen` in `dir`: the identity file's path and its public key. */
export async function testKeyPair(dir: string, name = 'identity.txt'): Promise<{ identity: string; recipient: string }> {
  const identity = join(dir, name);
  execFileSync('age-keygen', ['-o', identity], { stdio: 'ignore' });
  const recipient = /^# public key: (age1[0-9a-z]+)$/m.exec(await readFile(identity, 'utf8'))?.[1];
  if (!recipient) throw new Error('age-keygen gave no public key');
  return { identity, recipient };
}
