import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, readConfig, writeBudget } from '../src/config';

// Plan 8 Task 6: the run's config (F21, F16, F30 defaults) and the daily D1 write budget.

const RUNS = join(import.meta.dirname, '..', '.runs');
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  dir = await mkdtemp(join(RUNS, 'config-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeBudget', () => {
  it('the write budget is min(70,000, 100,000 − other use − 10,000)', () => {
    expect(writeBudget({ ...DEFAULT_CONFIG, otherWritesPerDay: 25_000 })).toBe(65_000);
    expect(writeBudget({ ...DEFAULT_CONFIG, otherWritesPerDay: 5_000 })).toBe(70_000);
    // No figure entered yet: assume 30,000 of other use.
    expect(writeBudget({ ...DEFAULT_CONFIG, otherWritesPerDay: null })).toBe(60_000);
    // An explicit budget wins.
    expect(writeBudget({ ...DEFAULT_CONFIG, otherWritesPerDay: 25_000, d1WriteBudget: 12_345 })).toBe(12_345);
  });
});

describe('readConfig: uidPrefixes (Plan 8 Task 12, F11)', () => {
  const codeOf = async () => readConfig(dir).then(() => 'ok', (e: { code?: string }) => e.code ?? 'no code');
  it('the prefixes the user picked are read by database id (normalised) and refused when ErNation would refuse them', async () => {
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ uidPrefixes: { 'D1000000000040008000000000000001': 'GRV-2' } }));
    expect((await readConfig(dir)).uidPrefixes).toEqual({ 'd1000000-0000-4000-8000-000000000001': 'GRV-2' });
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ uidPrefixes: { 'd1000000-0000-4000-8000-000000000001': 'grv' } }));
    expect(await codeOf()).toBe('config_invalid');
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ uidPrefixes: { 'not-an-id': 'GRV' } }));
    expect(await codeOf()).toBe('config_invalid');
  });
});

describe('readConfig', () => {
  it('no config file gives the defaults', async () => {
    const c = await readConfig(dir);
    expect(c).toEqual(DEFAULT_CONFIG);
    expect(c).toMatchObject({
      notionVersion: '2025-09-03',
      rps: 2.5,
      d1WriteBudget: null,
      otherWritesPerDay: null,
      batchWriteReserve: 600,
      measuredRowsPerPage: null,
      blockComments: 'auto',
      blockCommentCallCap: 30_000,
      settleWindow: { from: '00:00', to: '07:00', tz: 'Europe/Istanbul' },
      maxFileMb: 20,
    });
  });

  it('a partial file is filled with the defaults', async () => {
    await writeFile(
      join(dir, 'migrate.config.json'),
      JSON.stringify({ otherWritesPerDay: 25_000, targets: { staging: 'https://staging.example.test' }, blockComments: 'none', maxFileMb: 100 }),
    );
    const c = await readConfig(dir);
    expect(c.otherWritesPerDay).toBe(25_000);
    expect(c.targets).toEqual({ ...DEFAULT_CONFIG.targets, staging: 'https://staging.example.test' });
    expect(c.blockComments).toBe('none');
    expect(c.maxFileMb).toBe(100);
    expect(c.rps).toBe(2.5);
    expect(writeBudget(c)).toBe(65_000);
  });

  it('remote targets must be https; plain http only reaches this machine', async () => {
    const targets = { local: 'http://127.0.0.1:8787', staging: 'http://[::1]:8799', production: 'https://ernation.example.test' };
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ targets }));
    expect((await readConfig(dir)).targets).toEqual(targets);
    await writeFile(join(dir, 'migrate.config.json'), JSON.stringify({ targets: { staging: 'http://staging.example.test' } }));
    expect(((await readConfig(dir).catch((e: unknown) => e)) as { code?: string }).code).toBe('config_invalid');
  });

  it('invalid values are refused with config_invalid', async () => {
    for (const bad of [
      '{not json',
      JSON.stringify({ maxFileMb: 101 }),
      JSON.stringify({ rps: 0 }),
      JSON.stringify({ blockComments: 'some' }),
      JSON.stringify({ notionVersion: '2022-06-28' }),
      JSON.stringify({ targets: { production: 'ftp://x.test' } }),
      JSON.stringify({ targets: { staging: 'http://staging.example.test' } }),
      JSON.stringify({ targets: { production: 'http://192.168.1.10:8787' } }),
      JSON.stringify({ otherWritesPerDay: -1 }),
      JSON.stringify({ settleWindow: { from: '01:00' } }),
      JSON.stringify({ unknownKey: 1 }),
      JSON.stringify([1]),
    ]) {
      await writeFile(join(dir, 'migrate.config.json'), bad);
      const err = (await readConfig(dir).catch((e: unknown) => e)) as { code?: string };
      expect(err.code, bad).toBe('config_invalid');
    }
  });
});
