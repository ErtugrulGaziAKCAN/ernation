import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/new-backup-key.sh', import.meta.url));
const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const REPO = 'sahip/yedek-deposu';
const SAVED = 'Yedek anahtarı kaydedildi (GitHub + Worker).';
const SKIPPED = 'Hazırlık ortamı yok; atlandı.';
const CONFIG = '--config worker/wrangler.jsonc';

/** A fake command: records its argv, stdin, environment and working folder, prints some noise. */
const FAKE = (name: string, tail: string) => `#!/bin/sh
d="$FAKE_LOG/$(ls "$FAKE_LOG" | wc -l | tr -d ' ')-${name}"
mkdir "$d"
for a in "$@"; do printf '%s\\n' "$a"; done > "$d/argv"
cat > "$d/stdin"
env > "$d/env"
pwd > "$d/cwd"
${tail}
`;

type Call = { cmd: string; argv: string[]; stdin: string; env: string; cwd: string };

describe('new-backup-key.sh', () => {
  let dir: string;
  let bin: string;
  let logDir: string;

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'key-'));
    bin = join(dir, 'bin');
    logDir = join(dir, 'log');
    await mkdir(bin);
    await mkdir(logDir);
    const realOpenssl = execFileSync('sh', ['-c', 'command -v openssl'], { encoding: 'utf8' }).trim();
    const fakes: Record<string, string> = {
      gh: FAKE('gh', 'echo "✓ Set Actions secret (gh gürültüsü)"; echo "gh uyarısı" >&2'),
      npx: FAKE(
        'npx',
        `case "$*" in
  *"deployments list"*)
    case "$FAKE_STAGING" in
      missing) echo "✘ [ERROR] This Worker does not exist on your account. [code: 10007]" >&2; exit 1;;
      down) echo "✘ [ERROR] fetch failed" >&2; exit 1;;
    esac
    echo "deployments";;
  *"secret put BACKUP_KEY_SHA256 "*) if [ "$FAKE_FAIL_PROMOTE" = 1 ]; then echo "✘ [ERROR] Authentication error [code: 10000]" >&2; exit 1; fi;;
esac
echo "✨ Success! (wrangler gürültüsü)"`,
      ),
      openssl: FAKE('openssl', `exec "${realOpenssl}" "$@" < "$d/stdin"`),
    };
    for (const [name, text] of Object.entries(fakes)) {
      await writeFile(join(bin, name), text);
      await chmod(join(bin, name), 0o755);
    }
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      const child = execFile(
        'bash',
        [SCRIPT, ...args],
        { cwd: dir, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_LOG: logDir, HOME: dir, ...env } },
        (err, stdout, stderr) => done({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
      child.stdin?.end();
    });

  const calls = async (): Promise<Call[]> => {
    const names = (await readdir(logDir)).sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]));
    return Promise.all(
      names.map(async (n) => ({
        cmd: n.split('-')[1]!,
        argv: (await readFile(join(logDir, n, 'argv'), 'utf8')).split('\n').slice(0, -1),
        stdin: await readFile(join(logDir, n, 'stdin'), 'utf8'),
        env: await readFile(join(logDir, n, 'env'), 'utf8'),
        cwd: (await readFile(join(logDir, n, 'cwd'), 'utf8')).trim(),
      })),
    );
  };

  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  it('the key never appears on stdout, stderr or argv; rotation is two-phase: the Worker accepts the new hash before GitHub gets the key, then the old one goes', async () => {
    const keys: string[] = [];
    for (const staging of [false, true]) {
      await rm(logDir, { recursive: true, force: true });
      await mkdir(logDir);
      const r = await run(staging ? [REPO, '--staging'] : [REPO]);
      expect(r).toEqual({ code: 0, stdout: `${SAVED}\n`, stderr: '' });
      const all = await calls();
      const gh = all.filter((c) => c.cmd === 'gh');
      expect(gh).toHaveLength(1);
      const key = gh[0]!.stdin;
      keys.push(key);
      expect(key).toMatch(/^erb_[A-Za-z0-9_-]{43}$/);
      expect(gh[0]!.argv).toEqual(['secret', 'set', 'ERNATION_BACKUP_KEY', '--repo', REPO]);
      const h = sha(key);
      const envs = staging ? ['', ' --env staging'] : [''];
      const expected = [
        ...(staging ? [['npx', `wrangler deployments list ${CONFIG} --env staging`, '']] : []),
        // 1. the new hash beside the old one; 2. GitHub; 3. the new hash as the only one.
        ...envs.map((e) => ['npx', `wrangler secret put BACKUP_KEY_SHA256_NEXT ${CONFIG}${e}`, h]),
        ['gh', 'secret set ERNATION_BACKUP_KEY --repo sahip/yedek-deposu', key],
        ...envs.flatMap((e) => [
          ['npx', `wrangler secret put BACKUP_KEY_SHA256 ${CONFIG}${e}`, h],
          ['npx', `wrangler secret delete BACKUP_KEY_SHA256_NEXT ${CONFIG}${e}`, ''],
        ]),
      ];
      expect(all.map((c) => [c.cmd, c.argv.join(' '), c.stdin]).filter((c) => c[0] !== 'openssl')).toEqual(expected);
      // Wrangler runs from the repository root, so --config resolves wherever the script was started.
      for (const c of all.filter((x) => x.cmd === 'npx')) expect(c.cwd).toBe(REPO_ROOT);
      // The key is never on a command line, in an environment or printed (nor its hash).
      for (const c of all) {
        expect(c.argv.join(' ')).not.toContain(key);
        expect(c.argv.join(' ')).not.toContain(h);
        expect(c.env).not.toContain(key);
        expect(c.env).not.toContain(h);
      }
      for (const out of [r.stdout, r.stderr]) {
        expect(out).not.toContain(key);
        expect(out).not.toContain(key.slice(4, 20));
        expect(out).not.toContain(h);
      }
    }
    // Two runs, two different keys.
    expect(new Set(keys).size).toBe(2);
  });

  it('--staging with no staging Worker prints the skip line after the success line and exits 0', async () => {
    const r = await run([REPO, '--staging'], { FAKE_STAGING: 'missing' });
    expect(r).toEqual({ code: 0, stdout: `${SAVED}\n${SKIPPED}\n`, stderr: '' });
    const all = await calls();
    expect(all.filter((c) => c.cmd === 'npx' && c.argv.includes('staging') && !c.argv.includes('deployments'))).toEqual([]);
    expect(all.filter((c) => c.cmd === 'gh')).toHaveLength(1);
  });

  it('a staging probe that fails for another reason stops before anything changes, with its own message', async () => {
    const r = await run([REPO, '--staging'], { FAKE_STAGING: 'down' });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('Hazırlık ortamı yoklanamadı');
    expect(r.stderr).toContain('fetch failed');
    expect(r.stderr).not.toContain(SKIPPED);
    expect((await calls()).filter((c) => c.cmd !== 'openssl').map((c) => c.argv.join(' '))).toEqual([`wrangler deployments list ${CONFIG} --env staging`]);
  });

  it('a failing gh stops the script before the old hash is replaced: the Worker still takes the old key', async () => {
    await writeFile(join(bin, 'gh'), `${FAKE('gh', 'echo "HTTP 404: Not Found" >&2; exit 1')}`);
    const r = await run([REPO]);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('HTTP 404: Not Found');
    expect(r.stderr).toContain('yeniden çalıştırın');
    const all = await calls();
    const key = all.find((c) => c.cmd === 'gh')!.stdin;
    expect(r.stderr).not.toContain(key);
    expect(all.filter((c) => c.cmd === 'npx').map((c) => c.argv.join(' '))).toEqual([`wrangler secret put BACKUP_KEY_SHA256_NEXT ${CONFIG}`]);
  });

  it('a failing promotion after GitHub has the key leaves the Worker accepting it through the second hash', async () => {
    const r = await run([REPO], { FAKE_FAIL_PROMOTE: '1' });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('BACKUP_KEY_SHA256_NEXT');
    expect(r.stderr).toContain('yeniden çalıştırın');
    const npx = (await calls()).filter((c) => c.cmd === 'npx').map((c) => c.argv.join(' '));
    expect(npx).toEqual([`wrangler secret put BACKUP_KEY_SHA256_NEXT ${CONFIG}`, `wrangler secret put BACKUP_KEY_SHA256 ${CONFIG}`]);
  });

  it('no repository argument prints the usage and exits 2 without making a key', async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Kullanım:');
    expect(await calls()).toEqual([]);
    expect((await run([REPO, '--bilinmeyen'])).code).toBe(2);
  });

  it('the script starts with set -euo pipefail and makes the key with openssl rand', async () => {
    const text = await readFile(SCRIPT, 'utf8');
    expect(text).toMatch(/^#!\/usr\/bin\/env bash\nset -euo pipefail\n/m);
    expect(text).toContain('openssl rand');
    expect(text).not.toMatch(/set -x|echo "\$key"|printf '%s\\n' "\$key"/);
  });
});
