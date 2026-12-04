import { mkdir, mkdtemp, readFile, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger';

// Plan 8 Task 6: the append-only ledger that makes extract and load resumable (spec §14).

const RUNS = join(import.meta.dirname, '..', '.runs');
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  dir = await mkdtemp(join(RUNS, 'ledger-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('Ledger', () => {
  it('entries survive reopen', async () => {
    const a = await Ledger.open(dir);
    await a.mark('p1', 'extracted', { hash: 'h1', edited: '2026-11-30T10:00:00.000Z' });
    await a.mark('p2', 'failed', { code: 'object_not_found' });
    const b = await Ledger.open(dir);
    expect(b.get('p1')).toMatchObject({ id: 'p1', stage: 'extracted', hash: 'h1', edited: '2026-11-30T10:00:00.000Z' });
    expect(b.failures().map((e) => [e.id, e.code])).toEqual([['p2', 'object_not_found']]);
    expect(b.get('p3')).toBeUndefined();
    expect((await stat(join(dir, 'ledger.jsonl'))).mode & 0o777).toBe(0o600);
  });

  it('a torn last line is ignored', async () => {
    const a = await Ledger.open(dir);
    await a.mark('p1', 'extracted', { hash: 'h1' });
    await appendFile(join(dir, 'ledger.jsonl'), '{"t":"item","id":"p2","sta');
    const b = await Ledger.open(dir);
    expect(b.get('p1')?.stage).toBe('extracted');
    expect(b.get('p2')).toBeUndefined();
    // The next write starts on its own line: the torn tail is gone and the file replays cleanly.
    await b.mark('p3', 'loaded', {});
    const c = await Ledger.open(dir);
    expect(c.get('p3')?.stage).toBe('loaded');
    expect((await readFile(join(dir, 'ledger.jsonl'), 'utf8')).split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('a damaged line in the middle is refused, not skipped', async () => {
    await writeFile(join(dir, 'ledger.jsonl'), '{"t":"item","id":"p1","stage":"loaded","at":"x"}\nnot json\n{"t":"item","id":"p2","stage":"loaded","at":"x"}\n');
    const err = (await Ledger.open(dir).catch((e: unknown) => e)) as { code: string };
    expect(err.code).toBe('ledger_corrupt');
  });

  it('the last entry per id wins', async () => {
    const a = await Ledger.open(dir);
    await a.mark('p1', 'failed', { code: 'notion_unavailable' });
    await a.mark('p1', 'extracted', { hash: 'h1' });
    await a.mark('p1', 'loaded', { hash: 'h2' });
    for (const l of [a, await Ledger.open(dir)]) {
      expect(l.get('p1')).toMatchObject({ stage: 'loaded', hash: 'h2' });
      expect(l.get('p1')?.code).toBeUndefined();
      expect(l.failures()).toEqual([]);
    }
  });

  it('rows written are counted per UTC day and reset on a new day', async () => {
    let now = new Date('2026-12-02T23:30:00.000Z');
    const clock = () => now;
    const a = await Ledger.open(dir, { now: clock });
    expect(a.day()).toEqual({ date: '2026-12-02', rowsWritten: 0 });
    await a.addRowsWritten(1200);
    await a.addRowsWritten(300);
    expect(a.day()).toEqual({ date: '2026-12-02', rowsWritten: 1500 });
    // 02:59 on 3 December in Istanbul is still 2 December in UTC.
    now = new Date('2026-12-02T23:59:59.000Z');
    expect((await Ledger.open(dir, { now: clock })).day().rowsWritten).toBe(1500);
    now = new Date('2026-12-03T00:00:01.000Z');
    expect(a.day()).toEqual({ date: '2026-12-03', rowsWritten: 0 });
    await a.addRowsWritten(40);
    const b = await Ledger.open(dir, { now: clock });
    expect(b.day()).toEqual({ date: '2026-12-03', rowsWritten: 40 });
  });

  it('marks written at once are all kept, in order', async () => {
    const a = await Ledger.open(dir);
    await Promise.all(Array.from({ length: 20 }, (_, i) => a.mark('p', 'extracted', { hash: `h${i}` })));
    expect((await Ledger.open(dir)).get('p')?.hash).toBe('h19');
  });

  it('markMany writes several marks in one append; a mark list torn mid-write keeps the whole lines', async () => {
    const a = await Ledger.open(dir);
    await a.markMany([
      { id: 'r1', stage: 'loaded', hash: 'h1' },
      { id: 'r2', stage: 'failed', code: 'invalid_import_record' },
    ]);
    await a.markMany([]);
    const lines = (await readFile(join(dir, 'ledger.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    await appendFile(join(dir, 'ledger.jsonl'), '{"t":"item","id":"r3","stage":"loaded","hash":"h3"}\n{"t":"item","id":"r4","sta');
    const b = await Ledger.open(dir);
    expect(b.get('r1')).toMatchObject({ stage: 'loaded', hash: 'h1' });
    expect(b.get('r2')).toMatchObject({ stage: 'failed', code: 'invalid_import_record' });
    expect(b.get('r3')?.stage).toBe('loaded');
    expect(b.get('r4')).toBeUndefined();
    await expect(b.markMany([{ id: '', stage: 'loaded' }])).rejects.toMatchObject({ code: 'ledger_bad_entry' });
  });
});
