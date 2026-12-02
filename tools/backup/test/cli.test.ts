import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, readConfig, sweepStaleRuns } from '../src/cli';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
const RECIPIENT = `age1${'q'.repeat(58)}`;
const SECRETISH = 'SECRET-VALUE-that-must-never-be-printed';

/** Runs the CLI with only PATH set (no backup key, so it never reaches the Keychain in these cases). */
function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(TSX, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` });
    });
  });
}

describe('cli', () => {
  it('a missing or invalid setting stops the run, naming the setting and never its value', async () => {
    const args = ['nightly', '--target', 'https://ernation.test', '--store', 'dir:/nonexistent/store'];
    const cases: [string[], Record<string, string>, string][] = [
      [['nightly', '--store', 'dir:/x'], { AGE_RECIPIENTS: RECIPIENT }, '--target'],
      [['nightly', '--target', 'https://ernation.test'], { AGE_RECIPIENTS: RECIPIENT }, '--store'],
      [['nightly', '--target', 'https://ernation.test', '--store', 'github:'], { AGE_RECIPIENTS: RECIPIENT }, 'ERNATION_BACKUP_REPO'],
      [args, {}, 'AGE_RECIPIENTS'],
      [args, { AGE_RECIPIENTS: SECRETISH }, 'AGE_RECIPIENTS'],
    ];
    for (const [argv, env, setting] of cases) {
      const { code, out } = await runCli(argv, env);
      expect(code).toBe(1);
      expect(out).toContain(`: ${setting}\n`);
      expect(out).not.toContain(SECRETISH);
    }
  });

  it('no backup key → ERNATION_BACKUP_KEY, without reading or printing any value', async () => {
    const args = ['nightly', '--target', 'https://ernation.test', '--store', 'dir:/tmp/x'];
    await expect(readConfig(args, { AGE_RECIPIENTS: RECIPIENT }, async () => null)).rejects.toMatchObject({ setting: 'ERNATION_BACKUP_KEY' });
    const err = await readConfig(args, { AGE_RECIPIENTS: `${RECIPIENT}\nnot-a-key ${SECRETISH}` }, async () => SECRETISH).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String((err as Error).message)).not.toContain(SECRETISH);
    const ok = await readConfig(args, { AGE_RECIPIENTS: `# owner\n${RECIPIENT}\n\n` }, async () => SECRETISH);
    expect(ok).toMatchObject({ origin: 'https://ernation.test', key: SECRETISH, recipients: [RECIPIENT] });
  });
});

describe('stale runs', () => {
  it('a run folder whose process is gone (or that has no pid) is removed; a live run is kept', async () => {
    const { mkdir, mkdtemp, readdir, rm, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'sweep-'));
    try {
      for (const [name, pid] of [['run-live', String(process.pid)], ['run-dead', '2147483646'], ['run-nopid', null], ['other', null]] as const) {
        await mkdir(join(dir, name, 'night'), { recursive: true });
        await writeFile(join(dir, name, 'night', 'pages.ndjson'), '["düz metin"]\n');
        if (pid) await writeFile(join(dir, name, 'pid'), pid);
      }
      expect((await sweepStaleRuns(dir)).sort()).toEqual(['run-dead', 'run-nopid']);
      expect((await readdir(dir)).sort()).toEqual(['other', 'run-live']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
