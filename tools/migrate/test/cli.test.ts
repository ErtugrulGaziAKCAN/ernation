import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_USAGE, main, parseArgs } from '../src/cli';
import { DEFAULT_CONFIG } from '../src/config';
import { extract } from '../src/extract/walk';
import { INVENTORY_FILE } from '../src/inventory';
import { Ledger } from '../src/ledger';
import { lockRun, runDir } from '../src/run-dir';
import { FAKE_IMPORT_KEY, FAKE_ORIGIN, fakeErnation } from './fake-ernation';
import { fakeNotion } from './fake-notion';
import { inventory, workspace } from './fixtures/workspace';

// Plan 8 Task 6: the command line. Runs live under tools/migrate/.runs (git-ignored); nothing reaches Notion.

const RUNS = join(import.meta.dirname, '..', '.runs');
let base: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = join(await mkdtemp(join(RUNS, 'cli-')), 'migrate');
  out = [];
  err = [];
});
afterEach(async () => {
  await rm(join(base, '..'), { recursive: true, force: true });
});

const cli = (...argv: string[]) => main(argv, { out: (l) => out.push(l), err: (l) => err.push(l), base });

describe('migrate CLI', () => {
  it('an unknown command prints the usage and exits 64', async () => {
    expect(await cli('frobnicate', '--run', 'r')).toBe(EXIT_USAGE);
    expect(EXIT_USAGE).toBe(64);
    expect(err.join('\n')).toContain('Kullanım: npm run migrate -w tools/migrate -- <komut> --run <ad>');
    expect(existsSync(base)).toBe(false);
  });

  it('a missing --run, a bad target, a repeated flag or a --token flag is a usage error', async () => {
    for (const argv of [
      ['load'],
      ['load', '--run', 'r', '--target', 'prod'],
      ['load', '--run', 'r', '--run', 's'],
      ['load', '--run', 'r', '--token', 'x'],
      ['load', '--run'],
      ['load', '--run', 'r', '--older-than-days', '3'],
      ['extract', '--run', 'r', '--settle-now'],
      ['load', '--run', 'r', '--comments-sweep'],
      ['load', '--run', 'r', '--settle-now', 'yes'],
    ]) {
      expect(await cli(...argv), argv.join(' ')).toBe(EXIT_USAGE);
    }
    expect(existsSync(base)).toBe(false);
  });

  it('a bad run name fails before anything is created', async () => {
    expect(await cli('load', '--run', '../escape')).toBe(1);
    expect(await cli('clean', '--run', '../escape')).toBe(1);
    expect(err.every((l) => l.startsWith('run_name_invalid:'))).toBe(true);
    expect(existsSync(base)).toBe(false);
  });

  it('an invalid config fails before the run folders are created', async () => {
    await mkdir(join(base, 'r'), { recursive: true });
    await writeFile(join(base, 'r', 'migrate.config.json'), JSON.stringify({ rps: 9 }));
    expect(await cli('load', '--run', 'r')).toBe(1);
    expect(err[0]).toMatch(/^config_invalid:/);
    expect(existsSync(join(base, 'r', 'extract'))).toBe(false);
  });

  it("extract first removes other runs' raw data, lists it, and keeps its own", async () => {
    const old = runDir('old', base);
    await writeFile(join(old, 'extract', 'x.json'), '{}');
    await writeFile(join(old, 'report', 'r.json'), '{}');
    // No inventory in the new run yet: extract stops after the cleanup.
    expect(await cli('extract', '--run', 'new', '--target', 'staging')).toBe(1);
    expect(err[0]).toMatch(/^inventory_missing:/);
    expect(existsSync(join(old, 'extract'))).toBe(false);
    expect(existsSync(join(old, 'report', 'r.json'))).toBe(true);
    expect(existsSync(join(base, 'new', 'extract'))).toBe(true);
    expect(out.join('\n')).toContain(join(old, 'extract'));
    // The lock is released when the command ends.
    expect(existsSync(join(base, 'new', 'run.lock'))).toBe(false);
  });

  it('a run another process holds is refused', async () => {
    const release = lockRun(runDir('busy', base));
    try {
      expect(await cli('load', '--run', 'busy')).toBe(1);
      expect(err[0]).toMatch(/^run_locked:/);
    } finally {
      release();
    }
  });

  it('a run folder inside the repo is refused', async () => {
    const inRepo = join(import.meta.dirname, '..', 'not-a-run-base');
    expect(await main(['load', '--run', 'r'], { out: (l) => out.push(l), err: (l) => err.push(l), base: inRepo })).toBe(1);
    expect(err[0]).toMatch(/^run_base_in_repo:/);
    expect(existsSync(inRepo)).toBe(false);
  });

  it('clean without --run cleans every run and exits 0', async () => {
    const a = runDir('a', base);
    await writeFile(join(a, 'files', 'f.bin'), 'x');
    expect(await cli('clean')).toBe(0);
    expect(existsSync(join(a, 'files'))).toBe(false);
    expect(out[0]).toContain('Silindi:');
  });

  it('load and delta take their switches', () => {
    expect(parseArgs(['load', '--run', 'r', '--settle-now'])).toEqual({ command: 'load', run: 'r', target: 'local', settleNow: true });
    expect(parseArgs(['delta', '--run', 'r', '--comments-sweep', '--settle-now', '--target', 'staging'])).toEqual({
      command: 'delta', run: 'r', target: 'staging', settleNow: true, commentsSweep: true,
    });
  });

  it('verify takes --accept <file> and --strict, and nothing of load', () => {
    expect(parseArgs(['verify', '--run', 'r', '--accept', '/tmp/a.json', '--strict'])).toEqual({ command: 'verify', run: 'r', target: 'local', accept: '/tmp/a.json', strict: true });
    expect(parseArgs(['verify', '--run', 'r', '--settle-now'])).toBeNull();
    expect(parseArgs(['load', '--run', 'r', '--strict'])).toBeNull();
    expect(parseArgs(['load', '--run', 'r', '--accept', 'a.json'])).toBeNull();
  });

  it('load reads the import key from the Keychain, loads the run into the target and never prints the key', async () => {
    const dir = runDir('r', base);
    await seedExtract(dir);
    const ern = fakeErnation({ accounts: [{ id: '00000000-0000-4000-8000-00000000a001', email: 'ayse@ernation.test' }, { id: '00000000-0000-4000-8000-00000000a002', email: 'bora@ernation.test' }], owner: '00000000-0000-4000-8000-00000000a001' });
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ targets: { local: FAKE_ORIGIN } }));
    const asked: string[] = [];
    const code = await main(['load', '--run', 'r'], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      base,
      secret: async (service) => (asked.push(service), FAKE_IMPORT_KEY),
      fetch: ern.fetch,
      now: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(asked).toEqual(['ernation-migrate-import']);
    expect(ern.items.size).toBeGreaterThan(5);
    expect([...out, ...err].join('\n')).not.toContain(FAKE_IMPORT_KEY);
    expect(out.join('\n')).toContain('Hesaplama gece penceresinde (00:00–07:00 TSİ) çalışır.');
  });

  it('load to a target with no address stops before reading the key', async () => {
    runDir('r', base);
    const asked: string[] = [];
    const code = await main(['load', '--run', 'r', '--target', 'staging'], { out: (l) => out.push(l), err: (l) => err.push(l), base, secret: async (s) => (asked.push(s), 'x') });
    expect(code).toBe(1);
    expect(err[0]).toMatch(/^target_missing:/);
    expect(asked).toEqual([]);
  });

  it('delta before any finished extract is refused', async () => {
    runDir('r', base);
    expect(await main(['delta', '--run', 'r'], { out: (l) => out.push(l), err: (l) => err.push(l), base, secret: async () => 'x' })).toBe(1);
    expect(err[0]).toMatch(/^delta_without_extract:/);
  });
  // P8-R103: the owner records the start of the edit freeze; the comment sweep resumes only a pass begun after it.
  it('freeze records when the edit freeze started', async () => {
    expect(await cli('freeze', '--run', 'r')).toBe(0);
    const f = JSON.parse(readFileSync(join(base, 'r', 'map', 'freeze.json'), 'utf8')) as { started: string };
    expect(Date.parse(f.started)).toBeGreaterThan(0);
  });

  it('close-report keeps the close answer\'s dropped relations in the run\'s report', async () => {
    const dir = runDir('r', base);
    const answerFile = join(dir, 'close-answer.json');
    await writeFile(answerFile, JSON.stringify({ run: { id: 'r', state: 'closed', closed_at: 1 }, pages: 3, databases: 1, versions: 1, relations_dropped: { count: 1, items: [{ row: 'y', property: 'p', id: 'z' }] } }));
    expect(await cli('close-report', '--run', 'r', '--answer', answerFile)).toBe(0);
    expect(out.join('\n')).toContain('1');
    expect(existsSync(join(dir, 'report', 'close-relations-dropped.json'))).toBe(true);
    expect(await cli('close-report', '--run', 'r')).toBe(EXIT_USAGE);
  });

  it('preflight prints every check and exits 2 while one fails, without printing a secret (Task 12)', async () => {
    runDir('r', base);
    const code = await main(['preflight', '--run', 'r'], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      base,
      secret: async (service) => {
        throw Object.assign(new Error('missing'), { code: 'secret_missing', service });
      },
    });
    expect(code).toBe(2);
    expect(err).toEqual([]);
    const text = out.join('\n');
    for (const label of ['Anahtar zinciri', 'Notion bağlantısı', 'Envanter ve bağlantılar', 'Kişiler', 'ErNation taşıması', 'Tahmin ve disk']) expect(text).toContain(label);
    expect(text).toContain('report/preflight.json');
  });

  it('rehearse-sql takes --state; other commands do not', () => {
    expect(parseArgs(['rehearse-sql', '--run', 'r', '--state', '/x'])).toEqual({ command: 'rehearse-sql', run: 'r', target: 'local', state: '/x' });
    expect(parseArgs(['load', '--run', 'r', '--state', '/x'])).toBeNull();
  });

  it('rehearse-sql without a local rehearsal says where it looked and exits 1', async () => {
    runDir('r', base);
    expect(await cli('rehearse-sql', '--run', 'r')).toBe(1);
    expect(err[0]).toMatch(/^rehearsal_d1_missing:/);
  });
});

/** The invented workspace extracted into `dir` through the in-memory Notion. */
async function seedExtract(dir: string): Promise<void> {
  const notion = fakeNotion(workspace());
  const inv = inventory();
  await writeFile(join(dir, INVENTORY_FILE), JSON.stringify(inv));
  await notion.drive(
    extract({ client: notion.client(), ledger: await Ledger.open(dir), dir, inventory: inv, config: structuredClone(DEFAULT_CONFIG), fetchFile: notion.fetchFile, fileHosts: ['notion.test'] }),
  );
}
