import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, readConfig, readStoreConfig, sweepStaleRuns } from '../src/cli';
import { DirStore } from '../src/store/dir';
import { GitHubReleaseStore } from '../src/store/github';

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

describe('store commands', () => {
  it('prune, watch and mirror take a store; github: needs a token and never prints it', async () => {
    expect(readStoreConfig(['watch', '--store', 'dir:/tmp/x', '--deep'], {})).toMatchObject({ command: 'watch', deep: true, store: expect.any(DirStore) });
    expect(readStoreConfig(['prune', '--store', 'github:sahip/depo', '--dry-run'], { GITHUB_TOKEN: SECRETISH })).toMatchObject({
      command: 'prune',
      dryRun: true,
      store: expect.any(GitHubReleaseStore),
    });
    expect(readStoreConfig(['mirror', '--store', 'github:', '--to', '/tmp/ayna'], { ERNATION_BACKUP_REPO: 'sahip/depo', GH_TOKEN: SECRETISH })).toMatchObject({ command: 'mirror', to: expect.any(DirStore) });
    expect(() => readStoreConfig(['watch', '--store', 'github:sahip/depo'], {})).toThrow(expect.objectContaining({ setting: 'GITHUB_TOKEN' }));
    expect(() => readStoreConfig(['mirror', '--store', 'dir:/tmp/x'], {})).toThrow(expect.objectContaining({ setting: '--to' }));
    expect(() => readStoreConfig(['watch', '--bilinmeyen'], {})).toThrow(ConfigError);
    // The mirror never writes into the store's own folder (its local prune would prune the store).
    for (const to of ['/tmp/depo', '/tmp/depo/', '/tmp/depo/ayna', '/tmp']) {
      expect(() => readStoreConfig(['mirror', '--store', 'dir:/tmp/depo', '--to', to], {})).toThrow(expect.objectContaining({ setting: '--to' }));
    }
    expect(readStoreConfig(['mirror', '--store', 'dir:/tmp/depo', '--to', '/tmp/depo-ayna'], {})).toMatchObject({ command: 'mirror' });
    const { code, out } = await runCli(['watch', '--store', 'github:sahip/depo'], {});
    expect(code).toBe(1);
    expect(out).toContain(': GITHUB_TOKEN\n');
  });

  it('watch on an empty store fails with a Turkish line; prune on it deletes nothing', async () => {
    const { mkdir, mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const root = fileURLToPath(new URL('../.tmp/', import.meta.url));
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'cli-'));
    try {
      const watched = await runCli(['watch', '--store', `dir:${dir}`], {});
      expect(watched).toEqual({ code: 1, out: 'Hiç yedek bulunamadı.\n' });
      expect(await runCli(['prune', '--store', `dir:${dir}`], {})).toEqual({ code: 0, out: 'Silinecek bir şey yok.\n' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

  it('rewind-sql prints the one wrangler command and nothing else, and needs no settings', async () => {
    const { code, out } = await runCli(['rewind-sql'], {});
    expect(code).toBe(0);
    expect(out.trim().split('\n')).toHaveLength(1);
    expect(out).toMatch(/^npx wrangler d1 execute ernation --remote --command "UPDATE meta SET value = CASE key WHEN 'epoch'/);
    const staging = await runCli(['rewind-sql', '--env', 'staging'], {});
    expect(staging.out).toContain('--remote --env staging --command');
    expect((await runCli(['rewind-sql', '--env', 'prod'], {})).code).toBe(1);
  });

  it('restore, check and heal name the missing setting before reading anything', async () => {
    const base = ['--store', 'dir:/nonexistent/store', '--manifest', 'gece-2026-12-04'];
    for (const command of ['restore', 'check', 'heal']) {
      const noTarget = await runCli([command, ...base], {});
      expect(noTarget.code).toBe(1);
      expect(noTarget.out).toContain(': --target\n');
    }
  });
});
