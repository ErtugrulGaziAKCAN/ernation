import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { between, bodyFits, IMPORT_MAX_STATEMENTS, MAX_CONTENT_JSON_BYTES, packBatches, type Block, type ImportRecord } from '@ernation/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type MigrateConfig } from '../src/config';
import { deltaSince, extract } from '../src/extract/walk';
import { INVENTORY_FILE, type Inventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import { estimateLoadWrites, inSettleWindow, planDays } from '../src/load/budget';
import { loadWaiting, ROLLOVER_MARGIN_MS } from '../src/load/wait';
import { delta, recordFreeze } from '../src/load/delta';
import { buildRecords, canonicalJson, CUT_NOTICE, cutBody, recordHash, type LoadRecord } from '../src/load/plan';
import { BatchSizer, ErnationClient, LoadStop, load, packRecords, recordCloseAnswer, sendRecords, type LoadResult } from '../src/load/send';
import { ReportSink } from '../src/report-keys';
import { runDir } from '../src/run-dir';
import { FAKE_IMPORT_KEY, FAKE_ORIGIN, fakeErnation, type FakeErnation, type FakeErnationOptions } from './fake-ernation';
import { fakeNotion, type FakeNotion } from './fake-notion';
import { id, IDS, IMAGE_URL, inventory, text, workspace, type FakeWorkspace } from './fixtures/workspace';

// Plan 8 Task 10: the load against an in-memory ErNation (fake-ernation.ts, applying records with
// Task 3's shared validation) after a real extract of the invented workspace (fake-notion.ts).
// Nothing here reaches a network, the Keychain, Notion or a real ErNation.

const RUNS = join(import.meta.dirname, '..', '.runs');
const ERN = { ayse: id(0xa001), bora: id(0xa002) };
const ACCOUNTS = [
  { id: ERN.ayse, email: 'Ayse@ernation.test' },
  { id: ERN.bora, email: 'bora@ernation.test' },
];
/** 2026-11-26 14:00 TSİ (11:00 UTC): outside the settle window. */
const DAY = Date.parse('2026-11-26T11:00:00.000Z');
/** 2026-11-27 01:00 TSİ: inside it. */
const NIGHT = Date.parse('2026-11-26T22:00:00.000Z');

let base: string;
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'load-'));
  dir = runDir('r', base);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const config = (over: Partial<MigrateConfig> = {}): MigrateConfig => ({ ...structuredClone(DEFAULT_CONFIG), ...over });

/** The fixture extracted into `into` by Task 7's walk over the in-memory Notion, with its inventory. */
async function extracted(o: { ws?: FakeWorkspace; inv?: Inventory; into?: string; now?: string; viewsEndpoint?: boolean } = {}): Promise<FakeNotion> {
  const into = o.into ?? dir;
  const fake = fakeNotion(o.ws ?? workspace(), o.viewsEndpoint ? { viewsEndpoint: true } : {});
  const inv = o.inv ?? withFavorite(inventory());
  writeFileSync(join(into, INVENTORY_FILE), JSON.stringify(inv));
  const ledger = await Ledger.open(into);
  await fake.drive(
    extract({ client: fake.client(), ledger, dir: into, inventory: inv, config: config(), fetchFile: fake.fetchFile, fileHosts: ['notion.test'], now: () => new Date(o.now ?? '2026-11-26T09:00:00.000Z') }),
  );
  return fake;
}

function withFavorite(inv: Inventory): Inventory {
  inv.favorites = [{ notion_user: IDS.ayse, page: IDS.child }];
  return inv;
}

type Clock = { t: number };
/** One `migrate load` process: a ledger read from disk again, as after a restart. */
async function runLoad(
  ern: FakeErnation,
  o: { into?: string; clock?: Clock; config?: Partial<MigrateConfig>; settleNow?: boolean; slept?: number[] } = {},
): Promise<LoadResult> {
  const clock = o.clock ?? { t: DAY };
  const into = o.into ?? dir;
  const ledger = await Ledger.open(into, { now: () => new Date(clock.t) });
  return load({
    dir: into,
    target: FAKE_ORIGIN,
    key: FAKE_IMPORT_KEY,
    ledger,
    config: config(o.config),
    fetch: ern.fetch,
    now: () => clock.t,
    sleep: async (ms) => {
      o.slept?.push(ms);
      clock.t += ms;
    },
    ...(o.settleNow ? { settleNow: true } : {}),
  });
}

const fake = (o: FakeErnationOptions = {}) => fakeErnation({ accounts: ACCOUNTS, owner: ERN.ayse, ...o });
const firstApplied = (ern: FakeErnation) => {
  const seen = new Map<string, string>();
  for (const e of ern.log) if (e.status === 'applied' && !seen.has(e.key)) seen.set(e.key, e.kind);
  return seen;
};
const appliedCount = (ern: FakeErnation, key: string) => ern.log.filter((e) => e.key === key && e.status === 'applied').length;

describe('load', () => {
  it('records go in phase order and every record is applied once', async () => {
    await extracted();
    const ern = fake();
    const result = await runLoad(ern);
    expect(result.exitCode).toBe(0);
    expect(result.failures).toEqual([]);

    const phase = (kind: string) => (kind === 'page' || kind === 'database' ? 'A' : kind);
    const order = [...firstApplied(ern).values()].map(phase).filter((k, i, a) => i === 0 || a[i - 1] !== k);
    expect(order).toEqual(['teamspace', 'A', 'schemas', 'linked_view', 'row', 'thread', 'favorite']);
    expect(ern.log.some((e) => e.kind === 'share')).toBe(false);

    const keys = [...firstApplied(ern).keys()];
    expect(keys).toEqual(expect.arrayContaining([IDS.teamspace, IDS.root, IDS.child, IDS.nested, IDS.private, IDS.database, IDS.row1, IDS.row2, IDS.row3, IDS.discussion]));
    // The trashed row never reached the extract; nothing else is sent twice but the page whose image
    // was uploaded once it existed (its second write carries the file's address).
    for (const key of keys) expect(appliedCount(ern, key), key).toBe(key === IDS.private ? 2 : 1);
    expect(ern.nodes.has(IDS.trashedRow)).toBe(false);
    // Phase A parents come before their children; roots land in their spaces.
    const root = ern.nodes.get(IDS.root)!.record;
    expect(root.parent).toEqual({ kind: 'teamspace', id: IDS.teamspace });
    expect(ern.nodes.get(IDS.nested)!.record.parent).toEqual({ kind: 'page', id: IDS.root });
    expect(ern.nodes.get(IDS.private)!.record.parent).toEqual({ kind: 'private', owner: ERN.ayse });
    expect(ern.nodes.get(IDS.database)!.record).toMatchObject({ inline: true, data_source_id: IDS.dataSource });
    // The ledger says loaded for every applied record, with the hash the server stored.
    const ledger = await Ledger.open(dir);
    for (const [key, item] of ern.items) expect(ledger.get(key), key).toMatchObject({ stage: 'loaded', hash: item.hash });
    // A second load sends nothing: every record is loaded with the same hash.
    const before = ern.log.length;
    const again = await runLoad(ern);
    expect(again.sent).toBe(0);
    expect(ern.log.length).toBe(before);
  });

  it('a root owned by another member goes to that member\'s private section with a grant for the user', async () => {
    const inv = withFavorite(inventory());
    inv.roots[1] = { id: IDS.private, kind: 'page', owner: IDS.bora, space: { kind: 'private', owner: IDS.bora }, shares: [{ notion_user: IDS.ayse, level: 'edit' }] };
    await extracted({ inv });
    const ern = fake();
    await runLoad(ern);
    const rec = ern.nodes.get(IDS.private)!.record;
    expect(rec.parent).toEqual({ kind: 'private', owner: ERN.bora });
    expect(rec.acl).toEqual({ grants: [{ principal: `u:${ERN.ayse}`, level: 'edit' }] });
    // Its child would inherit; the root in the teamspace inherits the teamspace.
    expect(ern.nodes.get(IDS.root)!.record.acl).toBe('inherit');
    expect(ern.log.some((e) => e.kind === 'share')).toBe(false);
  });

  it('a load killed after the request but before the ledger write resumes without duplicates', async () => {
    const cleanDir = runDir('clean', base);
    await extracted();
    await extracted({ into: cleanDir });
    const clean = fake();
    await runLoad(clean, { into: cleanDir });

    const ern = fake();
    ern.killAfter('/api/import/batch', 2);
    await expect(runLoad(ern)).rejects.toMatchObject({ name: 'Killed' });
    const secondBatch = ern.log.filter((e) => e.batch === 2 && e.status === 'applied').map((e) => e.key);
    expect(secondBatch.length).toBeGreaterThan(0);
    const result = await runLoad(ern);
    expect(result.exitCode).toBe(0);
    // The batch the killed process never recorded comes back unchanged; nothing is applied twice.
    for (const key of secondBatch) expect(ern.log.find((e) => e.batch > 2 && e.key === key)?.status, key).toBe('unchanged');
    for (const key of firstApplied(ern).keys()) expect(appliedCount(ern, key), key).toBe(appliedCount(clean, key));
    expect(ern.snapshot()).toEqual(clean.snapshot());
  });

  it('a deferred row is re-sent after its database', async () => {
    const ern = fake({ deferOnce: [DB] });
    const records = synthetic(3);
    const r = await send(ern, records);
    expect(r.failures).toEqual([]);
    const batchOf = (key: string) => ern.log.find((e) => e.key === key && e.status === 'applied')!.batch;
    expect(ern.log.find((e) => e.key === DB)?.status).toBe('deferred');
    for (const row of rowIds(3)) {
      expect(ern.log.filter((e) => e.key === row).map((e) => e.status)).toEqual(['deferred', 'applied']);
      expect(batchOf(row)).toBeGreaterThan(batchOf(DB));
    }
    expect(r.deferred).toBe(4);
  });

  it('a record deferred 3 times is reported', async () => {
    const [stuck] = rowIds(1);
    const ern = fake({ deferAlways: [stuck!] });
    const r = await send(ern, synthetic(3));
    expect(ern.log.filter((e) => e.key === stuck).map((e) => e.status)).toEqual(['deferred', 'deferred', 'deferred']);
    expect(r.failures).toEqual([{ id: stuck, code: 'import_deferred' }]);
    const ledger = await Ledger.open(dir);
    expect(ledger.get(stuck!)).toMatchObject({ stage: 'failed', code: 'import_deferred' });
    // Every other record applied.
    for (const row of rowIds(3).slice(1)) expect(ledger.get(row)?.stage).toBe('loaded');
  });

  it('a file is uploaded once; blocks get /api/files/<page>/<file> and icons get file:<page>/<file>', async () => {
    const ws = workspace();
    ws.pages.get(IDS.private)!.icon = { type: 'file', file: { url: `${IMAGE_URL}?sig=1`, expiry_time: '2026-11-20T11:00:00.000Z' } };
    await extracted({ ws });
    const ern = fake();
    const result = await runLoad(ern);
    expect(result.failures).toEqual([]);
    const uploads = ern.requests.filter((r) => r.path === '/api/import/file');
    expect(uploads).toHaveLength(1);
    const [file] = [...ern.files.values()];
    expect(file).toMatchObject({ page: IDS.private, url: `/api/files/${IDS.private}/${file!.id}`, ref: `file:${IDS.private}/${file!.id}` });
    const page = ern.nodes.get(IDS.private)!.record as { icon: string; content: Block[] };
    expect(page.icon).toBe(file!.ref);
    expect(page.content.find((b) => b.id === IDS.image)?.props.url).toBe(file!.url);
    expect(JSON.stringify(ern.snapshot())).not.toContain('ernfile:');
    // Uploaded once for good: a second load neither uploads nor sends.
    await runLoad(ern);
    expect(ern.requests.filter((r) => r.path === '/api/import/file')).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'map', 'files.json'), 'utf8'))).toEqual({ [`${IDS.private}:${Object.keys(JSON.parse(readFileSync(join(dir, 'files', 'index.json'), 'utf8')))[0]!}`]: { page: IDS.private, url: file!.url, ref: file!.ref } });
  });

  it('a file the extract could not copy, or one the server finds too large, becomes the warning callout and is reported', async () => {
    await extracted();
    const ern = fake({ maxFileBytes: 4 });
    const result = await runLoad(ern);
    expect(result.failures).toEqual([]);
    const page = ern.nodes.get(IDS.private)!.record as { content: Block[] };
    const block = page.content.find((b) => b.id === IDS.image)!;
    expect(block.type).toBe('callout');
    expect(block.props.icon).toBe('⚠️');
    const items = readFileSync(join(dir, 'report', 'load-items.jsonl'), 'utf8');
    expect(items).toContain('"what":"file:too_large"');
    expect(items).toContain(IDS.private);
  });

  it('a 2 MB body is cut at a block boundary with the warning callout and reported content:cut', async () => {
    await extracted();
    // The child page's body grows to about 2 MB: 40 paragraphs of 50 KB.
    const tree = JSON.parse(readFileSync(join(dir, 'extract', 'blocks', `${IDS.child}.json`), 'utf8')) as object[];
    const big = Array.from({ length: 40 }, (_, i) => ({
      object: 'block', id: id(0x7000 + i), type: 'paragraph', has_children: false, children: [],
      paragraph: { rich_text: [{ type: 'text', plain_text: 'x'.repeat(50_000), text: { content: 'x'.repeat(50_000), link: null }, annotations: {} }], color: 'default' },
    }));
    writeFileSync(join(dir, 'extract', 'blocks', `${IDS.child}.json`), JSON.stringify([...tree, ...big]));
    const ern = fake();
    const result = await runLoad(ern);
    expect(result.failures).toEqual([]);
    const content = (ern.nodes.get(IDS.child)!.record as { content: Block[] }).content;
    expect(bodyFits(content)).toBe(true);
    const last = content[content.length - 1]!;
    expect(last.type).toBe('callout');
    expect(last.props.icon).toBe('⚠️');
    expect(JSON.stringify(last.content)).toContain(CUT_NOTICE);
    // Cut at a top-level block: the page's own blocks first, then the first big paragraphs, whole.
    const kept = content.slice(0, -1).map((b) => b.id);
    const bigIds = big.map((b) => b.id);
    const keptBig = kept.filter((x) => bigIds.includes(x));
    expect(kept[0]).toBe(IDS.childText);
    expect(keptBig).toEqual(bigIds.slice(0, keptBig.length));
    expect(keptBig.length).toBeGreaterThan(0);
    expect(keptBig.length).toBeLessThan(bigIds.length);
    for (const b of content.filter((x) => bigIds.includes(x.id))) expect(JSON.stringify(b.content)).toContain('x'.repeat(50_000));
    expect(readFileSync(join(dir, 'report', 'load-items.jsonl'), 'utf8')).toContain(`{"kind":"dropped","object":"${IDS.child}","what":"content:cut"`);
  });

  it('a slow response halves the batch size and fast ones grow it back', async () => {
    const s = new BatchSizer();
    expect(s.size).toBe(25);
    s.answered(1500);
    expect(s.size).toBe(12);
    s.answered(1200);
    expect(s.size).toBe(6);
    for (let i = 0; i < 9; i++) s.answered(100);
    expect(s.size).toBe(6);
    s.answered(100);
    expect(s.size).toBe(11);
    for (let i = 0; i < 30; i++) s.answered(100);
    expect(s.size).toBe(25);
    for (let i = 0; i < 10; i++) s.answered(2000);
    expect(s.size).toBe(1);

    // Through the loader: the batch after a slow answer holds half as many records.
    let slow = 0;
    const ern = fake({ wallMs: (n) => (n === slow ? 1500 : 40) });
    await send(ern, synthetic(60));
    slow = ern.batchSizes.length + 1;
    await send(ern, rowIds(60).map((rid) => hashed({ kind: 'trash' as const, id: rid, hash: '' })));
    expect(ern.batchSizes[slow - 1]).toBe(20); // 20 trash records: 40 statements
    expect(ern.batchSizes[slow]).toBe(10);
    expect(ern.batchSizes[slow + 1]).toBe(10);
  });

  it('the daily budget stops the load with exit 75 and the resume message; the next UTC day continues', async () => {
    await extracted();
    // 2 rows written a record; a batch holds at most 13 records here, so a reserve of 26 bounds it
    // (and a file upload, 9 rows, still fits under 40).
    const ern = fake({ rowsWritten: () => 2 });
    const clock = { t: DAY };
    const budget = { d1WriteBudget: 40, batchWriteReserve: 26 };
    const first = await runLoad(ern, { clock, config: budget });
    expect(first.stoppedForBudget).toBe(true);
    expect(first.exitCode).toBe(75);
    expect(first.message).toBe("Günlük D1 yazma bütçesi doldu (40); 03:00'ten (TSİ) sonra aynı komutla devam edin.");
    const day1 = (await Ledger.open(dir, { now: () => new Date(clock.t) })).day().rowsWritten;
    expect(day1).toBeGreaterThan(0);
    expect(day1).toBeLessThanOrEqual(40);
    // The same command later that UTC day stops at once; the next UTC day goes on, and so on until done.
    const again = await runLoad(ern, { clock, config: budget });
    expect(again).toMatchObject({ sent: 0, exitCode: 75 });
    let days = 1;
    for (let r = again; r.stoppedForBudget && days < 10; days++) {
      clock.t += 24 * 3_600_000;
      r = await runLoad(ern, { clock, config: budget });
      expect(r.sent).toBeGreaterThan(0);
      expect((await Ledger.open(dir, { now: () => new Date(clock.t) })).day().rowsWritten).toBeLessThanOrEqual(40);
    }
    expect(days).toBeGreaterThan(1);
    for (const key of firstApplied(ern).keys()) expect(appliedCount(ern, key), key).toBe(key === IDS.private ? 2 : 1);
  });

  it('P8-R106: at the day\'s budget `load` waits for 00:00 UTC (03:00 TSİ) and goes on in the same run, never exiting; --no-wait exits 75', async () => {
    await extracted();
    const ern = fake({ rowsWritten: () => 2 });
    // The evening of a UTC day (21:00 TSİ): the load starts on that day's budget.
    const clock = { t: Date.parse('2026-11-26T18:00:00.000Z') };
    const budget = { d1WriteBudget: 40, batchWriteReserve: 26 };
    const wakes: number[] = [];
    const lines: string[] = [];
    const wait = (on: boolean) =>
      loadWaiting(() => runLoad(ern, { clock, config: budget }), {
        wait: on,
        now: () => clock.t,
        sleep: async (ms) => {
          wakes.push(clock.t + ms);
          clock.t += ms;
        },
        log: (line) => lines.push(line),
      });
    // --no-wait: as before, one day's share and exit 75.
    expect(await wait(false)).toMatchObject({ exitCode: 75, stoppedForBudget: true });
    expect(wakes).toEqual([]);
    // Waiting: it sleeps to each UTC rollover (plus a margin), then goes on, until everything is loaded.
    const done = await wait(true);
    expect(done.exitCode).toBe(0);
    expect(wakes.length).toBeGreaterThan(0);
    // Each wake is a UTC rollover plus the margin: the first at 03:05 TSİ the next morning.
    expect(wakes[0]).toBe(Date.parse('2026-11-27T00:00:00.000Z') + ROLLOVER_MARGIN_MS);
    for (const at of wakes) expect(at % 86_400_000).toBe(ROLLOVER_MARGIN_MS);
    expect(lines.some((l) => l.includes('00:00 UTC'))).toBe(true);
    for (const key of firstApplied(ern).keys()) expect(appliedCount(ern, key), key).toBe(key === IDS.private ? 2 : 1);
  });

  it('the rehearsal\'s volume spreads over days under the 70,000 a day budget', async () => {
    // The rehearsal extract (prova-1): 5,949 pages (rows included), 27 databases, 144 files, about
    // 100 comment threads (one comment each), 236 container blocks; every file on its own page (the
    // worst case for second writes). Task 4's measured costs (fix round 1): a new page with a body 17,
    // a changed body 10, a thread 7 + 4 a comment, a file 7 + 3 (the multipart size fix), a settled
    // row 1.01, a container block 2; import_items rows are inside those costs.
    const size = { pages: 5949, databases: 27, files: 144, threads: 100, comments: 100, fileHolders: 144, containers: 236 };
    const est = estimateLoadWrites(size, config());
    expect(est.perPage).toBe(17);
    expect(est.total).toBe(Math.ceil((5949 + 27) * 17 + 144 * 10 + (100 * 7 + 100 * 4) + 144 * 10 + 5949 * 1.01 + 236 * 2));
    expect(est.total).toBe(112_053);
    // 70,000 a day (69,400 usable) and 60,000 (59,400 usable): two days either way.
    for (const [other, budget, days] of [[10_000, 70_000, 2], [null, 60_000, 2]] as const) {
      const plan = planDays(est.total, config({ otherWritesPerDay: other }));
      expect(plan.budget).toBe(budget);
      expect(plan.days).toBe(days);
      expect(plan.perDay.every((n) => n <= budget - DEFAULT_CONFIG.batchWriteReserve)).toBe(true);
      expect(plan.perDay.reduce((a, b) => a + b, 0)).toBe(est.total);
    }

    // The loader itself: 5,949 pages at 17 rows written each, under the default budget.
    const ern = fake({ rowsWritten: () => 17 });
    const clock = { t: DAY };
    const records = manyPages(5949);
    const perDay: number[] = [];
    for (let day = 0; day < 5; day++) {
      const ledger = await Ledger.open(dir, { now: () => new Date(clock.t) });
      const r = await sendRecords(records, sendCtx(ern, ledger, { otherWritesPerDay: 10_000 }, clock));
      perDay.push(ledger.day().rowsWritten);
      if (!r.stoppedForBudget) break;
      clock.t += 24 * 3_600_000;
    }
    expect(perDay.length).toBe(2);
    expect(perDay.every((n) => n <= 70_000)).toBe(true);
    expect(ern.items.size).toBe(5949 + 1);
  }, 60_000);

  it('503 from ErNation waits and retries, then stops with exit 69 after 5 tries', async () => {
    await extracted();
    const ern = fake();
    ern.fail('/api/import/batch', 503, 'unavailable', 2);
    const slept: number[] = [];
    const ok = await runLoad(ern, { slept });
    expect(ok.exitCode).toBe(0);
    expect(slept).toEqual([30_000, 30_000]);

    const down = fake();
    down.fail('/api/import/users', 503, 'unavailable');
    const waits: number[] = [];
    const stop = await runLoad(down, { slept: waits }).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(LoadStop);
    expect(stop).toMatchObject({ exitCode: 69 });
    expect((stop as LoadStop).message).toMatch(/aynı komutla/);
    expect(down.requests.filter((r) => r.path === '/api/import/users')).toHaveLength(5);
    expect(waits).toEqual([30_000, 30_000, 30_000, 30_000]);
    // A 429 is waited out the same way.
    const busy = fake();
    busy.fail('/api/import/users', 429, 'rate_limited', 1);
    await runLoad(busy, { slept: [] });
    expect(busy.requests.filter((r) => r.path === '/api/import/users').map((r) => r.status)).toEqual([429, 200]);
  });

  it('a revoked import key stops the load and asks for a new one; the key is never written out', async () => {
    await extracted();
    const ern = fake();
    ern.fail('/api/import', 401, 'import_key_invalid', 1);
    const stop = await runLoad(ern).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(LoadStop);
    expect((stop as LoadStop).message).toBe("Anahtarı yenileyin (Ayarlar › Notion'dan taşıma)");
    await runLoad(ern);
    for (const f of filesUnder(dir)) expect(readFileSync(f, 'utf8'), f).not.toContain(FAKE_IMPORT_KEY);
  });

  it('a person the server cannot match stops the load with exit 65 and the list', async () => {
    await extracted();
    const ern = fakeErnation({ accounts: [ACCOUNTS[0]!], owner: ERN.ayse });
    const stop = await runLoad(ern).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(LoadStop);
    expect(stop).toMatchObject({ exitCode: 65 });
    expect((stop as LoadStop).message).toContain(IDS.bora);
    expect(ern.requests.some((r) => r.path === '/api/import/batch')).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'map', 'users.json'), 'utf8'))[IDS.ayse]).toEqual({ user_id: ERN.ayse, status: 'active' });
  });

  it('a refused record is logged with its Notion id and code, the load goes on, and a re-run retries it', async () => {
    const records = synthetic(3);
    const [bad] = rowIds(1);
    // A row whose value names a property its database lacks: refused by the server, never by the CLI.
    const row = records.find((r) => r.kind === 'row' && r.id === bad) as Extract<LoadRecord, { kind: 'row' }>;
    row.props = { nope: 1 };
    row.hash = recordHash(row);
    const ern = fake();
    const r = await send(ern, records);
    expect(r.failures).toEqual([{ id: bad, code: 'invalid_import_record' }]);
    const ledger = await Ledger.open(dir);
    expect(ledger.get(bad!)).toMatchObject({ stage: 'failed', code: 'invalid_import_record' });
    for (const other of rowIds(3).slice(1)) expect(ledger.get(other)?.stage).toBe('loaded');
    // The next run sends the failed record again (and only it).
    const before = ern.log.length;
    await send(ern, records);
    expect(ern.log.slice(before).map((e) => e.key)).toEqual([bad]);
  });

  it('settle runs until done for each database inside the night window and waits outside it', async () => {
    expect(inSettleWindow(NIGHT, DEFAULT_CONFIG.settleWindow)).toBe(true);
    expect(inSettleWindow(DAY, DEFAULT_CONFIG.settleWindow)).toBe(false);
    expect(inSettleWindow(Date.parse('2026-11-27T04:00:00.000Z'), DEFAULT_CONFIG.settleWindow)).toBe(false); // 07:00 TSİ
    await extracted();
    const ern = fake({ settlePerCall: 2 });
    const day = await runLoad(ern, { clock: { t: DAY } });
    expect(day.exitCode).toBe(0);
    expect(day.settle).toBe('waiting');
    expect(day.message).toBe('Hesaplama gece penceresinde (00:00–07:00 TSİ) çalışır.');
    expect(ern.requests.some((r) => r.path.startsWith('/api/import/settle/'))).toBe(false);

    const night = await runLoad(ern, { clock: { t: NIGHT } });
    expect(night.settle).toBe('done');
    const calls = ern.requests.filter((r) => r.path === `/api/import/settle/${IDS.database}`);
    expect(calls).toHaveLength(2); // three rows, two a call; a database related to no other settles in one pass (P8-R99)
    expect([...ern.settled.keys()].sort()).toEqual([IDS.row1, IDS.row2, IDS.row3].sort());
    // Settled for these rows: the next run does not settle again; --settle-now runs by day.
    await runLoad(ern, { clock: { t: NIGHT } });
    expect(ern.requests.filter((r) => r.path === `/api/import/settle/${IDS.database}`)).toHaveLength(2);
    const ern2 = fake();
    const dir2 = runDir('now', base);
    await extracted({ into: dir2 });
    const now = await runLoad(ern2, { into: dir2, clock: { t: DAY }, settleNow: true });
    expect(now.settle).toBe('done');
  });

  it('delta sends only changed records and a trash record for a row gone from Notion', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const before = ern.log.length;
    // In Notion: row 2 is renamed, row 3 is deleted for good, row 1 is left alone.
    const row2 = ws.pages.get(IDS.row2)!;
    (row2.properties.Ad as unknown as { title: unknown }).title = [{ type: 'text', plain_text: 'Yeni ad', text: { content: 'Yeni ad', link: null }, annotations: {} }];
    row2.last_edited_time = '2026-11-26T12:00:00.000Z';
    ws.pages.delete(IDS.row3);

    const since = await deltaSince(dir);
    expect(since).not.toBeNull();
    const clock = { t: DAY + 3_600_000 };
    const ledger = await Ledger.open(dir, { now: () => new Date(clock.t) });
    const result = await notion.drive(
      delta({
        dir, target: FAKE_ORIGIN, key: FAKE_IMPORT_KEY, ledger, config: config(), fetch: ern.fetch, now: () => clock.t, sleep: async () => undefined,
        since: since!, client: notion.client(), fetchFile: notion.fetchFile, fileHosts: ['notion.test'], extractNow: () => new Date('2026-11-26T13:00:00.000Z'),
      }),
    );
    expect(result.trashed).toEqual([IDS.row3]);
    const sent = ern.log.slice(before);
    expect(sent.map((e) => `${e.key}:${e.status}`)).toEqual([`${IDS.row2}:applied`, `trash:${IDS.row3}:applied`]);
    expect(ern.nodes.get(IDS.row2)!.record.title).toBe('Yeni ad');
    expect(ern.nodes.get(IDS.row3)!.trashedAt).not.toBeNull();
    // Rows were queried for trash detection with the title only.
    expect(notion.log.some((r) => r.method === 'POST' && r.search.get('filter_properties') === 'title')).toBe(true);
    // A second delta with nothing changed sends nothing.
    const after = ern.log.length;
    await notion.drive(
      delta({
        dir, target: FAKE_ORIGIN, key: FAKE_IMPORT_KEY, ledger: await Ledger.open(dir), config: config(), fetch: ern.fetch, now: () => clock.t, sleep: async () => undefined,
        since: (await deltaSince(dir))!, client: notion.client(), fetchFile: notion.fetchFile, fileHosts: ['notion.test'], extractNow: () => new Date('2026-11-26T14:00:00.000Z'),
      }),
    );
    expect(ern.log.length).toBe(after);
  });

  it('a comment on a page Notion did not otherwise change reaches ErNation only with --comments-sweep', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const discussion = id(0x2c1);
    ws.comments.push({
      object: 'comment', id: id(0x2c0), discussion_id: discussion, parent: { type: 'page_id', page_id: IDS.row1 },
      created_by: { object: 'user', id: IDS.bora }, created_time: '2026-11-26T10:30:00.000Z', rich_text: text('Yeni yorum'),
    });
    const run = async (commentsSweep: boolean, at: string) =>
      notion.drive(
        delta({
          dir, target: FAKE_ORIGIN, key: FAKE_IMPORT_KEY, ledger: await Ledger.open(dir), config: config(), fetch: ern.fetch, now: () => DAY, sleep: async () => undefined,
          since: (await deltaSince(dir))!, client: notion.client(), fetchFile: notion.fetchFile, fileHosts: ['notion.test'], extractNow: () => new Date(at), commentsSweep,
        }),
      );
    await run(false, '2026-11-26T13:00:00.000Z');
    expect(ern.threads.has(discussion)).toBe(false);
    await run(true, '2026-11-26T14:00:00.000Z');
    expect(ern.threads.get(discussion)).toMatchObject({ page: IDS.row1, anchor: { kind: 'page' } });
  });

  // P8-R99 (review 4): the cutover sweep reads every block's comments again too, a block without
  // text included (review 11), resumable through the ledger by the sweep's start.
  it('--comments-sweep reads block comments of unchanged pages and rows again, an image without a caption included', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const onRowBlock = id(0x2d1);
    const onImage = id(0x2d3);
    ws.comments.push(
      {
        object: 'comment', id: id(0x2d0), discussion_id: onRowBlock, parent: { type: 'block_id', block_id: IDS.row1Text },
        created_by: { object: 'user', id: IDS.bora }, created_time: '2026-11-26T10:30:00.000Z', rich_text: text('Satır bloğuna yorum'),
      },
      {
        object: 'comment', id: id(0x2d2), discussion_id: onImage, parent: { type: 'block_id', block_id: IDS.image },
        created_by: { object: 'user', id: IDS.bora }, created_time: '2026-11-26T10:31:00.000Z', rich_text: text('Görsele yorum'),
      },
    );
    await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(ern.threads.has(onRowBlock)).toBe(false);
    await runDelta(notion, ern, '2026-11-26T14:00:00.000Z', { commentsSweep: true });
    expect(ern.threads.get(onRowBlock)).toMatchObject({ page: IDS.row1, anchor: { kind: 'block', block: IDS.row1Text } });
    expect(ern.threads.has(onImage)).toBe(true);
    // Each page's sweep is a ledger unit keyed by the sweep's start; a finished sweep is not resumed.
    const ledger = await Ledger.open(dir);
    expect(ledger.get(`sweep:comments:${IDS.row1}`)?.stage).toBe('extracted');
    const calls = notion.log.filter((r) => r.path === '/v1/comments').length;
    await runDelta(notion, ern, '2026-11-26T15:00:00.000Z', { commentsSweep: true });
    expect(notion.log.filter((r) => r.path === '/v1/comments').length).toBeGreaterThan(calls);
  });

  // P8-R103: a sweep resumes only a pass begun after the current freeze started; one failing read
  // is a note (the page is read again next run), and the comments' attachments are downloaded.
  it('--comments-sweep resumes an unfinished pass begun in this freeze, restarts one from before it, and a failing read is noted, not fatal', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const asked = (pageId: string) => notion.log.filter((r) => r.path === '/v1/comments' && r.search.get('block_id') === pageId).length;
    // A read that keeps failing stops nothing: the delta loads, the sweep stays unfinished.
    notion.fail(`/v1/comments?block_id=${IDS.child}`, 500, 'internal_server_error');
    const first = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z', { commentsSweep: true });
    expect(first.exitCode).not.toBe(1);
    const notes = readJson('report', 'sweep-notes.json') as { key: string; id: string }[];
    expect(notes).toEqual([{ key: 'comment:sweep_failed', id: IDS.child, detail: 'notion_unavailable' }]);
    expect(readJson('map', 'comments-sweep.json')).toMatchObject({ done: false });
    notion.heal(`/v1/comments?block_id=${IDS.child}`);
    // The resumed pass reads only what the first did not finish.
    const rootBefore = asked(IDS.root);
    const childBefore = asked(IDS.child);
    await runDelta(notion, ern, '2026-11-26T14:00:00.000Z', { commentsSweep: true });
    expect(asked(IDS.root)).toBe(rootBefore);
    expect(asked(IDS.child)).toBe(childBefore + 1);
    expect(readJson('report', 'sweep-notes.json')).toEqual([]);
    expect(readJson('map', 'comments-sweep.json')).toMatchObject({ done: true });

    // An unfinished pass from before a new freeze is not resumed: every page is read again.
    notion.fail(`/v1/comments?block_id=${IDS.child}`, 500, 'internal_server_error');
    await runDelta(notion, ern, '2026-11-26T15:00:00.000Z', { commentsSweep: true });
    notion.heal(`/v1/comments?block_id=${IDS.child}`);
    await recordFreeze(dir, new Date('2026-11-26T16:00:00.000Z'));
    const rootThen = asked(IDS.root);
    await runDelta(notion, ern, '2026-11-26T17:00:00.000Z', { commentsSweep: true });
    expect(asked(IDS.root)).toBe(rootThen + 1);
  });

  // P8-R103 round 3 (E): the pass carries the id of its freeze; a plain delta voids an unfinished pass.
  it('--comments-sweep ties a pass to its freeze id and a plain delta voids an unfinished pass', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const asked = (pageId: string) => notion.log.filter((r) => r.path === '/v1/comments' && r.search.get('block_id') === pageId).length;
    notion.fail(`/v1/comments?block_id=${IDS.child}`, 500, 'internal_server_error');
    await runDelta(notion, ern, '2026-11-26T13:00:00.000Z', { commentsSweep: true });
    const freeze = readJson('map', 'freeze.json') as { id: string };
    expect(freeze.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(readJson('map', 'comments-sweep.json')).toMatchObject({ done: false, freeze: freeze.id });
    notion.heal(`/v1/comments?block_id=${IDS.child}`);
    // Notion was in use between the two passes (a plain delta ran): the old pass is not resumed.
    await runDelta(notion, ern, '2026-11-26T14:00:00.000Z', {});
    expect(readJson('map', 'comments-sweep.json')).toMatchObject({ done: false, voided: true });
    const rootThen = asked(IDS.root);
    await runDelta(notion, ern, '2026-11-26T15:00:00.000Z', { commentsSweep: true });
    expect(asked(IDS.root)).toBe(rootThen + 1);
    expect(readJson('map', 'comments-sweep.json')).toMatchObject({ done: true, freeze: freeze.id });
    // A pass of another freeze id (a hand-edited or older record) is not resumed either.
    writeFileSync(join(dir, 'map', 'comments-sweep.json'), JSON.stringify({ started: '2099-01-01T00:00:00.000Z', done: false, freeze: 'other' }));
    const rootAgain = asked(IDS.root);
    await runDelta(notion, ern, '2026-11-26T16:00:00.000Z', { commentsSweep: true });
    expect(asked(IDS.root)).toBe(rootAgain + 1);
  });

  it('--comments-sweep downloads the attachments of the comments it finds', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const url = 'https://files.notion.test/space/c/ek-dosya.txt';
    ws.files.set(url, { bytes: new TextEncoder().encode('yorum eki'), mime: 'text/plain' });
    const discussion = id(0x2e1);
    ws.comments.push({
      object: 'comment', id: id(0x2e0), discussion_id: discussion, parent: { type: 'block_id', block_id: IDS.row1Text },
      created_by: { object: 'user', id: IDS.bora }, created_time: '2026-11-26T10:30:00.000Z', rich_text: text('Ekli yorum'),
      attachments: [{ category: 'file', file: { url: `${url}?sig=1`, expiry_time: '2026-11-27T10:00:00.000Z' } }],
    });
    const r = await runDelta(notion, ern, '2026-11-26T14:00:00.000Z', { commentsSweep: true });
    expect(r.failures).toEqual([]);
    expect(notion.fileLog.some((f) => f.url.startsWith(url) && f.status === 200)).toBe(true);
    expect(ern.threads.has(discussion)).toBe(true);
    expect(Object.values(ern.snapshot().files).some((f) => f.name === 'ek-dosya.txt')).toBe(true);
  });

  it('a favorite of a row is kept; a favorite of a placeholder is not sent', async () => {
    const inv = withFavorite(inventory());
    inv.favorites.push({ notion_user: IDS.ayse, page: IDS.row2 }, { notion_user: IDS.bora, page: IDS.child });
    await extracted({ inv });
    const ern = fakeErnation({ accounts: [ACCOUNTS[0]!], owner: ERN.ayse });
    writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: {}, placeholders: [IDS.bora] }));
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect([...ern.favorites.keys()].sort()).toEqual([`favorite:${ERN.ayse}:${IDS.child}`, `favorite:${ERN.ayse}:${IDS.row2}`].sort());
  });

  it('a root whose grants changed sends a share record in the next load', async () => {
    await extracted();
    const ern = fake();
    await runLoad(ern);
    const inv = withFavorite(inventory());
    inv.roots[0]!.shares = [{ notion_user: IDS.bora, level: 'comment' }];
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
    const before = ern.log.length;
    await runLoad(ern);
    const share = ern.log.slice(before).find((e) => e.kind === 'share');
    expect(share).toMatchObject({ key: `share:${IDS.root}`, status: 'applied' });
    expect(ern.grants.get(IDS.root)).toEqual([{ principal: `u:${ERN.bora}`, level: 'comment' }]);
  });
});

// --- review round 1 ---------------------------------------------------------------------------------

const DS2 = id(0x330);
const ARSIV = [id(0x441), id(0x442)];

/** The fixture's database gets a second data source, "Arşiv", with two rows (P8-R88). */
function multiSource(ws: FakeWorkspace): void {
  ws.databases.get(IDS.database)!.data_sources.push({ id: DS2, name: 'Arşiv' });
  ws.dataSources.set(DS2, {
    object: 'data_source', id: DS2, title: text('Arşiv'), last_edited_time: '2026-11-20T10:00:00.000Z',
    properties: { Ad: { id: 'title', name: 'Ad', type: 'title', title: {} }, Not: { id: 'Nt', name: 'Not', type: 'rich_text', rich_text: {} } },
  });
  for (const [i, rid] of ARSIV.entries()) {
    const base = ws.pages.get(IDS.row3)!;
    ws.pages.set(rid, {
      ...structuredClone(base), id: rid, parent: { type: 'data_source_id', data_source_id: DS2, database_id: IDS.database },
      properties: { Ad: { id: 'title', type: 'title', title: text(`Arşiv ${i + 1}`) }, Not: { id: 'Nt', type: 'rich_text', rich_text: text('eski') } },
    });
  }
}

/** One delta process over `notion`, as the CLI runs it. */
async function runDelta(notion: FakeNotion, ern: FakeErnation, at: string, o: { clock?: Clock; commentsSweep?: boolean } = {}) {
  const clock = o.clock ?? { t: DAY + 3_600_000 };
  return notion.drive(
    delta({
      dir, target: FAKE_ORIGIN, key: FAKE_IMPORT_KEY, ledger: await Ledger.open(dir, { now: () => new Date(clock.t) }), config: config(), fetch: ern.fetch,
      now: () => clock.t, sleep: async () => undefined, since: (await deltaSince(dir))!, client: notion.client(), fetchFile: notion.fetchFile,
      fileHosts: ['notion.test'], extractNow: () => new Date(at), ...(o.commentsSweep ? { commentsSweep: true } : {}),
    }),
  );
}

const readJson = (...p: string[]) => JSON.parse(readFileSync(join(dir, ...p), 'utf8')) as unknown;
/** Removes `child` from `parent`'s block children in the fake workspace and stamps the parent edited. */
function unlink(ws: FakeWorkspace, parent: string, child: string, at = '2026-11-26T12:00:00.000Z') {
  ws.children.set(parent, (ws.children.get(parent) ?? []).filter((c) => c !== child));
  const top = ws.blocks.get(parent)?.parent?.type === 'block_id' ? undefined : parent;
  for (const pid of [parent, top, IDS.root]) if (pid && ws.pages.has(pid)) ws.pages.get(pid)!.last_edited_time = at;
}

/** Row 1 holds an inline database "Alt" related both ways to the fixture's database (review M1). */
function relatedInRow(ws: FakeWorkspace): { ALT_DB: string; ALT_ROW: string } {
    const ALT_DB = id(0x350);
    const ALT_DS = id(0x351);
    const ALT_ROW = id(0x452);
    ws.databases.set(ALT_DB, { ...structuredClone(ws.databases.get(IDS.database)!), id: ALT_DB, parent: { type: 'block_id', block_id: ALT_DB }, title: text('Alt'), data_sources: [{ id: ALT_DS, name: 'Alt' }], is_inline: true });
    ws.blocks.set(ALT_DB, { object: 'block', id: ALT_DB, type: 'child_database', has_children: false, child_database: { title: 'Alt' }, parent: { type: 'page_id', page_id: IDS.row1 } });
    ws.children.set(IDS.row1, [...ws.children.get(IDS.row1)!, ALT_DB]);
    ws.dataSources.set(ALT_DS, {
      object: 'data_source', id: ALT_DS, title: text('Alt'),
      properties: { Ad: { id: 'title', name: 'Ad', type: 'title', title: {} }, Üst: { id: 'Ust', name: 'Üst', type: 'relation', relation: { data_source_id: IDS.dataSource, single_property: {} } } },
    });
    ws.pages.set(ALT_ROW, { ...structuredClone(ws.pages.get(IDS.row3)!), id: ALT_ROW, parent: { type: 'data_source_id', data_source_id: ALT_DS, database_id: ALT_DB }, properties: { Ad: { id: 'title', type: 'title', title: text('Alt satır') }, Üst: { id: 'Ust', type: 'relation', relation: [{ id: IDS.row2 }], has_more: false } } });
    ws.dataSources.get(IDS.dataSource)!.properties['Alt'] = { id: 'Alt1', name: 'Alt', type: 'relation', relation: { data_source_id: ALT_DS, single_property: {} } };
    ws.pages.get(IDS.row2)!.properties['Alt'] = { id: 'Alt1', type: 'relation', relation: [{ id: ALT_ROW }], has_more: false };
  return { ALT_DB, ALT_ROW };
}

describe('unique-id prefixes the user picked (Plan 8 Task 12, F11)', () => {
  it('migrate.config.json uidPrefixes is the prefix the database loads with', async () => {
    const ws = workspace();
    ws.dataSources.get(IDS.dataSource)!.properties.ID = { id: 'uid', name: 'ID', type: 'unique_id', unique_id: { prefix: 'ÇOK-UZUN-ÖNEK' } };
    await extracted({ ws });
    const ern = fake();
    const result = await runLoad(ern, { config: { uidPrefixes: { [IDS.database]: 'GRV2' } } });
    expect(result.failures).toEqual([]);
    expect(ern.dbs.get(IDS.database)?.prefix).toBe('GRV2');
  });
});

describe('review round 1', () => {
  it('I1: a file the files route cannot place is listed as pending, the run exits 2, and a later run loads it', async () => {
    await extracted();
    const ern = fake();
    ern.fail('/api/import/file', 404, 'page_not_found');
    const r = await runLoad(ern);
    expect(r.failures).toEqual([{ id: IDS.private, code: 'import_file_pending' }]);
    expect(r.exitCode).toBe(2);
    expect(readJson('report', 'load-pending.json')).toEqual(expect.arrayContaining([expect.objectContaining({ id: IDS.private, code: 'import_file_pending' })]));
    ern.heal('/api/import/file');
    const again = await runLoad(ern);
    expect(again.failures).toEqual([]);
    expect(again.exitCode).toBe(0);
    expect((ern.nodes.get(IDS.private)!.record as { content: Block[] }).content.find((b) => b.id === IDS.image)?.props.url).toMatch(/^\/api\/files\//);
    expect(readJson('report', 'load-pending.json')).toEqual([]);
  });

  it('I2: delta trashes a database Notion trashed, a page it deleted and a page moved out of the roots, and names each', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    ws.databases.get(IDS.database)!.in_trash = true;
    unlink(ws, IDS.root, IDS.database);
    ws.pages.delete(IDS.nested);
    unlink(ws, IDS.toggle, IDS.nested);
    ws.pages.get(IDS.child)!.parent = { type: 'workspace', workspace: true };
    unlink(ws, IDS.root, IDS.child);
    const r = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(r.failures).toEqual([]);
    for (const gone of [IDS.database, IDS.nested, IDS.child]) expect(ern.nodes.get(gone)!.trashedAt, gone).not.toBeNull();
    expect(ern.nodes.get(IDS.root)!.trashedAt).toBeNull();
    expect(readJson('report', 'delta-gone.json')).toEqual({ trashed: [IDS.database], deleted: [IDS.nested], out_of_roots: [IDS.child] });
    // The next delta: the trashed database's data source answers 404, as Notion's does; nothing fails
    // and nothing more is sent.
    const sent = ern.log.length;
    const again = await runDelta(notion, ern, '2026-11-26T14:00:00.000Z');
    expect(again.failures).toEqual([]);
    expect(again.exitCode).toBe(0);
    expect(ern.log.length).toBe(sent);
  });

  it('O2: a data source Notion answers 404 for is gone with its rows, never a failure', async () => {
    const ws = workspace();
    multiSource(ws);
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    // Notion drops the second data source of the database.
    ws.databases.get(IDS.database)!.data_sources = ws.databases.get(IDS.database)!.data_sources.filter((x) => x.id !== DS2);
    ws.dataSources.delete(DS2);
    ws.databases.get(IDS.database)!.last_edited_time = '2026-11-26T12:00:00.000Z';
    const r = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(r.failures).toEqual([]);
    expect(notion.log.some((q) => q.method === 'POST' && q.path === `/v1/data_sources/${DS2}/query`)).toBe(true);
    for (const gone of [DS2, ...ARSIV]) expect(ern.nodes.get(gone)!.trashedAt, gone).not.toBeNull();
    expect(ern.nodes.get(IDS.database)!.trashedAt).toBeNull();
    // A deleted database's data source is not asked at all.
    ws.databases.delete(IDS.database);
    unlink(ws, IDS.root, IDS.database);
    const before = notion.log.length;
    const again = await runDelta(notion, ern, '2026-11-26T14:00:00.000Z');
    expect(again.failures).toEqual([]);
    expect(notion.log.slice(before).some((q) => q.path === `/v1/data_sources/${IDS.dataSource}/query`)).toBe(false);
    expect(ern.nodes.get(IDS.database)!.trashedAt).not.toBeNull();
  });

  it('10b: a database carries its Notion description as inline content, people and pages mapped; one too long is left out and reported', async () => {
    const ws = workspace();
    const db = ws.databases.get(IDS.database)! as unknown as Record<string, unknown>;
    db.description = [
      ...text('Görevler için '),
      { type: 'mention', plain_text: '@Bora Test', href: null, annotations: { bold: true, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, mention: { type: 'user', user: { object: 'user', id: IDS.bora } } },
    ];
    multiSource(ws);
    // The second data source has its own description, which wins for its database.
    (ws.dataSources.get(DS2)! as unknown as Record<string, unknown>).description = text('x'.repeat(200_001));
    await extracted({ ws });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect(ern.nodes.get(IDS.database)!.record.description).toEqual([
      { type: 'text', text: 'Görevler için ', styles: {} },
      { type: 'mention', props: { kind: 'user', id: ERN.bora, date: '', label: 'Bora Test' } },
    ]);
    expect(ern.nodes.get(DS2)!.record.description).toBeNull();
    const items = readFileSync(join(dir, 'report', 'load-items.jsonl'), 'utf8');
    expect(items).toContain(`"object":"${IDS.database}","what":"text:too_long","detail":"description:${DS2}"`);
  });

  it('10c: a file the server holds as still uploading (409 import_file_pending) is tried again later in the run', async () => {
    await extracted();
    const ern = fake({ fileBusy: 1 });
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(ern.requests.filter((q) => q.path === '/api/import/file').map((q) => q.status)).toEqual([409, 201]);
    expect((ern.nodes.get(IDS.private)!.record as { content: Block[] }).content.find((b) => b.id === IDS.image)?.props.url).toMatch(/^\/api\/files\//);
  });

  it('10c: a file still pending at the end of the run keeps the exit code non-zero and is listed', async () => {
    await extracted();
    const ern = fake({ fileBusy: Number.POSITIVE_INFINITY });
    const slept: number[] = [];
    const r = await runLoad(ern, { slept });
    expect(r.failures).toEqual([{ id: IDS.private, code: 'import_file_pending' }]);
    expect(r.exitCode).toBe(2);
    expect(readJson('report', 'load-pending.json')).toEqual([{ id: IDS.private, code: 'import_file_pending' }]);
    expect(ern.requests.filter((q) => q.path === '/api/import/file').length).toBe(4);
    expect(slept.length).toBeGreaterThan(0);
  });

  it('10c: settle answering 503 import_retry gets the same cursor again; relation_target_missing goes to the report at each step, never a failure', async () => {
    await extracted();
    const missing = { row: IDS.row1, property: '%3ARel', code: 'relation_target_missing' };
    const ern = fake({ settlePerCall: 1, settleRetryAt: 2, settleProblems: [missing] });
    ern.killAfter(`/api/import/settle/${IDS.database}`, 4);
    await expect(runLoad(ern, { clock: { t: NIGHT } })).rejects.toMatchObject({ name: 'Killed' });
    // Written at the step that found it, before the run died.
    expect(readJson('report', 'settle-problems.json')).toEqual([{ db: IDS.database, ...missing }]);
    const r = await runLoad(ern, { clock: { t: NIGHT } });
    expect(r.settle).toBe('done');
    expect(r.exitCode).toBe(0);
    expect(ern.settleBodies.slice(0, 3)).toEqual([null, IDS.row1, IDS.row1]);
    expect(readJson('report', 'settle-problems.json')).toEqual([{ db: IDS.database, ...missing }]);
  });

  it('10c: the close answer\'s dropped relations go to the report', async () => {
    const answer = { run: { id: id(0xc10), state: 'closed', closed_at: 1 }, pages: 12, databases: 1, versions: 1, relations_dropped: { count: 2, items: [{ row: IDS.row1, property: '%3ARel', id: id(0x501) }] } };
    await recordCloseAnswer(dir, answer);
    expect(readJson('report', 'close-relations-dropped.json')).toEqual(answer.relations_dropped);
    await recordCloseAnswer(dir, { run: { id: id(0xc10), state: 'closed' } });
    expect(readJson('report', 'close-relations-dropped.json')).toEqual({ count: 0, items: [] });
  });

  it('a close answer that is no closed run\'s, a malformed one, or another run\'s is refused (review round 1)', async () => {
    const code = (a: unknown) => recordCloseAnswer(dir, a).then(() => 'ok', (e: { code?: string }) => e.code);
    expect(await code({ run: { id: id(0xc10), state: 'open' } })).toBe('close_answer_invalid');
    expect(await code({ relations_dropped: { count: 1, items: [] } })).toBe('close_answer_invalid');
    expect(await code({ run: { id: id(0xc10), state: 'closed' }, relations_dropped: { count: 'iki', items: [] } })).toBe('close_answer_invalid');
    // Preflight saw run c10 open on this run's target: staging's answer (c11) is not this run's.
    writeFileSync(join(dir, 'map', 'import-run.json'), JSON.stringify({ target: FAKE_ORIGIN, run: id(0xc10) }));
    expect(await code({ run: { id: id(0xc11), state: 'closed' }, relations_dropped: { count: 0, items: [] } })).toBe('close_answer_other_run');
    expect(await code({ run: { id: id(0xc10), state: 'closed' }, relations_dropped: { count: 0, items: [] } })).toBe('ok');
  });

  it('O3: a root of the inventory the read never reached stops the load with root_missing', async () => {
    await extracted();
    const inv = withFavorite(inventory());
    const missing = id(0x1f0);
    inv.roots.push({ id: missing, kind: 'page', owner: IDS.ayse, space: { kind: 'private', owner: IDS.ayse } });
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
    const ern = fake();
    const err = await runLoad(ern).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'root_missing', object: missing });
    expect(ern.requests.some((q) => q.path === '/api/import/batch')).toBe(false);
    expect(() =>
      buildRecords(dir, inv, { people: new Map([[IDS.ayse, ERN.ayse], [IDS.bora, ERN.bora]]), origin: FAKE_ORIGIN, report: new ReportSink() }),
    ).toThrow(/root_missing/);
  });

  it('I3: a page moved inside the roots moves although only its parents were edited', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    unlink(ws, IDS.root, IDS.child);
    ws.children.set(IDS.private, [...ws.children.get(IDS.private)!, IDS.child]);
    ws.blocks.set(IDS.child, { ...ws.blocks.get(IDS.child)!, parent: { type: 'page_id', page_id: IDS.private } });
    ws.pages.get(IDS.private)!.last_edited_time = '2026-11-26T12:00:00.000Z';
    ws.pages.get(IDS.child)!.parent = { type: 'page_id', page_id: IDS.private };
    const r = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(r.failures).toEqual([]);
    expect(ern.nodes.get(IDS.child)!.record.parent).toEqual({ kind: 'page', id: IDS.private });
    expect(ern.nodes.get(IDS.child)!.parent).toBe(IDS.private);
  });

  it('I4: a database with two data sources loads as two databases under the same parent, rows and linked views each in their own', async () => {
    const ws = workspace();
    multiSource(ws);
    const inv = withFavorite(inventory());
    inv.overrides[IDS.linkedView] = { type: 'linked_view', data_source_id: DS2 };
    await extracted({ ws, inv });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    const first = ern.nodes.get(IDS.database)!.record;
    const second = ern.nodes.get(DS2)!.record;
    expect(first).toMatchObject({ title: 'Görevler — Görevler', data_source_id: IDS.dataSource, parent: { kind: 'page', id: IDS.root } });
    expect(second).toMatchObject({ title: 'Görevler — Arşiv', data_source_id: DS2, parent: { kind: 'page', id: IDS.root } });
    for (const rid of ARSIV) expect((ern.nodes.get(rid)!.record as { db: string }).db).toBe(DS2);
    for (const rid of [IDS.row1, IDS.row2, IDS.row3]) expect((ern.nodes.get(rid)!.record as { db: string }).db).toBe(IDS.database);
    expect((ern.nodes.get(ARSIV[0]!)!.record as { props: Record<string, unknown> }).props.Nt).toBeTruthy();
    expect([...ern.links.values()].map((l) => l.database)).toEqual([DS2]);
  });

  it('Task 11: a Notion linked database (another database object over the same data source) loads as a linked view of the data source\'s database', async () => {
    // The rehearsal extract had 8 of these (27 database objects over 20 data sources): each loaded as
    // its own database with the same data source id, the server refused it, and the rows filed under it
    // failed with it.
    const ws = workspace();
    const LINKED = id(0x350);
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.databases.set(LINKED, { ...ws.databases.get(IDS.database)!, id: LINKED, title: text('Görevler (bağlı)'), data_sources: [{ id: IDS.dataSource, name: 'Görevler' }] });
    ws.views.set(LINKED, [{ object: 'view', id: id(0x351), name: 'Bağlı tablo', type: 'table', data_source_id: IDS.dataSource }]);
    const rootChildren = ws.children.get(IDS.root)!;
    ws.blocks.set(LINKED, { object: 'block', id: LINKED, type: 'child_database', has_children: false, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, child_database: { title: 'Görevler (bağlı)' }, parent: { type: 'block_id', block_id: IDS.root } });
    ws.children.set(IDS.root, [...rootChildren, LINKED]);
    await extracted({ ws, viewsEndpoint: true });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect(ern.nodes.has(LINKED)).toBe(false);
    for (const rid of [IDS.row1, IDS.row2, IDS.row3]) expect((ern.nodes.get(rid)!.record as { db: string }).db).toBe(IDS.database);
    const links = [...ern.links.values()].filter((l) => l.host === IDS.root) as { block: string; database: string; views: { name: string }[] }[];
    expect(links.map((l) => l.database)).toEqual([IDS.database, IDS.database]);
    expect(links.find((l) => l.block === LINKED)?.views.map((v) => v.name)).toEqual(['Bağlı tablo']);
  });

  // Task 11b (P8-R95 f): a linked database that is itself a root has no host page to sit on; it
  // becomes a page (its title, icon and place) holding one linked view of the data source's database.
  it('a linked database that is an inventory root loads as a page holding a linked view', async () => {
    const ws = workspace();
    const LINKED = id(0x360);
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.databases.set(LINKED, {
      ...ws.databases.get(IDS.database)!,
      id: LINKED,
      parent: { type: 'workspace', workspace: true },
      title: text('Görevler (kök bağlı)'),
      icon: { type: 'emoji', emoji: '📌' },
      data_sources: [{ id: IDS.dataSource, name: 'Görevler' }],
    });
    ws.views.set(LINKED, [{ object: 'view', id: id(0x361), name: 'Kök tablo', type: 'table', data_source_id: IDS.dataSource }]);
    const inv = withFavorite(inventory());
    inv.roots.push({ id: LINKED, kind: 'database', owner: IDS.ayse, space: { kind: 'private', owner: IDS.ayse } });
    await extracted({ ws, inv, viewsEndpoint: true });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    const page = ern.nodes.get(LINKED)!.record as { kind: string; title: string; icon: unknown; parent: unknown; content: { id: string; type: string; props: { databaseId: string; linkId: string } }[] };
    expect(page).toMatchObject({ kind: 'page', title: 'Görevler (kök bağlı)', icon: '📌', parent: { kind: 'private', owner: ERN.ayse } });
    expect(page.content).toHaveLength(1);
    expect(page.content[0]).toMatchObject({ type: 'database', props: { databaseId: IDS.database } });
    for (const rid of [IDS.row1, IDS.row2, IDS.row3]) expect((ern.nodes.get(rid)!.record as { db: string }).db).toBe(IDS.database);
    const link = [...ern.links.values()].find((l) => l.host === LINKED) as { block: string; database: string; views: { name: string }[] };
    expect(link).toMatchObject({ block: page.content[0]!.id, database: IDS.database });
    expect(link.views.map((v) => v.name)).toEqual(['Kök tablo']);
  });

  // P8-R99 (review 9): the linked-copy gaps.
  /** A child_database block for `db` on the fixture's root page. */
  const blockOnRoot = (ws: FakeWorkspace, db: string, title: string) => {
    ws.blocks.set(db, { object: 'block', id: db, type: 'child_database', has_children: false, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, child_database: { title }, parent: { type: 'block_id', block_id: IDS.root } });
    ws.children.set(IDS.root, [...ws.children.get(IDS.root)!, db]);
  };

  it('two linked copies of a data source whose own database is outside the extract: the first is the database, the other a linked view of it', async () => {
    const ws = workspace();
    const [L1, L2, OUTSIDE] = [id(0x371), id(0x372), id(0x37f)];
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: OUTSIDE };
    ws.databases.delete(IDS.database);
    ws.children.set(IDS.root, ws.children.get(IDS.root)!.filter((b) => b !== IDS.database));
    for (const r of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) (ws.pages.get(r)!.parent as { database_id: string }).database_id = OUTSIDE;
    const base = { object: 'database' as const, parent: { type: 'page_id' as const, page_id: IDS.root }, icon: null, cover: null, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', is_inline: true, in_trash: false, data_sources: [{ id: IDS.dataSource, name: 'Görevler' }] };
    ws.databases.set(L1, { ...base, id: L1, title: text('Birinci kopya') });
    ws.databases.set(L2, { ...base, id: L2, title: text('İkinci kopya') });
    blockOnRoot(ws, L1, 'Birinci kopya');
    blockOnRoot(ws, L2, 'İkinci kopya');
    const inv = withFavorite(inventory());
    inv.overrides = {};
    await extracted({ ws, inv });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect(ern.nodes.get(L1)!.kind).toBe('database');
    expect(ern.nodes.has(L2)).toBe(false);
    for (const rid of [IDS.row1, IDS.row2, IDS.row3]) expect((ern.nodes.get(rid)!.record as { db: string }).db).toBe(L1);
    expect([...ern.links.values()].filter((l) => l.host === IDS.root).map((l) => [l.block, l.database])).toEqual([[L2, L1]]);
  });

  it('a linked copy of a database with two data sources becomes one linked view per data source', async () => {
    const ws = workspace();
    multiSource(ws);
    const COPY = id(0x373);
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.dataSources.get(DS2)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.databases.set(COPY, { ...structuredClone(ws.databases.get(IDS.database)!), id: COPY, parent: { type: 'page_id', page_id: IDS.root }, title: text('İki kaynaklı kopya'), is_inline: true });
    blockOnRoot(ws, COPY, 'İki kaynaklı kopya');
    await extracted({ ws });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect(ern.nodes.has(COPY)).toBe(false);
    const links = [...ern.links.values()].filter((l) => l.host === IDS.root && l.block !== IDS.linkedView);
    expect(links.map((l) => l.database).sort()).toEqual([IDS.database, DS2].sort());
    expect(links.map((l) => l.block)).toContain(COPY);
    const body = (ern.nodes.get(IDS.root)!.record as { content: Block[] }).content;
    expect(body.filter((b) => b.type === 'database' && links.some((l) => l.block === b.id))).toHaveLength(2);
  });

  // P8-R103: a linked database over several data sources where only some are held by an extracted
  // original loads as a database over the others; the held ones are its rows' original's, reported.
  it('a partial multi-source copy loads as a database over its unheld sources and is reported database:partial_copy', async () => {
    const ws = workspace();
    const [PART, DSX, OUTSIDE, XROW] = [id(0x377), id(0x378), id(0x37e), id(0x479)];
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.dataSources.set(DSX, {
      object: 'data_source', id: DSX, title: text('Dış'), parent: { type: 'database_id', database_id: OUTSIDE },
      properties: { Ad: { id: 'title', name: 'Ad', type: 'title', title: {} } },
    } as never);
    ws.pages.set(XROW, { ...structuredClone(ws.pages.get(IDS.row3)!), id: XROW, parent: { type: 'data_source_id', data_source_id: DSX, database_id: OUTSIDE }, properties: { Ad: { id: 'title', type: 'title', title: text('Dış satır') } } });
    ws.databases.set(PART, { ...structuredClone(ws.databases.get(IDS.database)!), id: PART, parent: { type: 'page_id', page_id: IDS.root }, title: text('Karışık kopya'), data_sources: [{ id: IDS.dataSource, name: 'Görevler' }, { id: DSX, name: 'Dış' }] });
    blockOnRoot(ws, PART, 'Karışık kopya');
    await extracted({ ws });
    const sink = new ReportSink();
    const records = buildRecords(dir, withFavorite(inventory()), { people: new Map([[IDS.ayse, ERN.ayse], [IDS.bora, ERN.bora]]), origin: FAKE_ORIGIN, report: sink });
    expect(sink.items().filter((i) => i.what === 'database:partial_copy')).toEqual([{ kind: 'dropped', object: PART, what: 'database:partial_copy', detail: IDS.dataSource }]);
    const dbs = records.filter((r) => r.kind === 'database') as { id: string; data_source_id: string }[];
    expect(dbs.find((d) => d.id === PART)?.data_source_id).toBe(DSX);
    expect(dbs.filter((d) => d.data_source_id === IDS.dataSource).map((d) => d.id)).toEqual([IDS.database]);
    expect((records.find((r) => r.kind === 'row' && r.id === XROW) as { db: string }).db).toBe(PART);
    const ern = fake();
    expect((await runLoad(ern)).failures).toEqual([]);
  });

  it('a mention of a linked copy and a link block to it point at the page that holds it', async () => {
    const ws = workspace();
    const COPY = id(0x374);
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.databases.set(COPY, { ...structuredClone(ws.databases.get(IDS.database)!), id: COPY, parent: { type: 'page_id', page_id: IDS.root }, title: text('Kopya'), is_inline: true });
    blockOnRoot(ws, COPY, 'Kopya');
    const MENTION = id(0x375);
    const LINK = id(0x376);
    const mention = { type: 'mention', mention: { type: 'database', database: { id: COPY } }, plain_text: 'Kopya', href: `https://www.notion.so/${COPY.replace(/-/g, '')}`, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' } };
    ws.blocks.set(MENTION, { object: 'block', id: MENTION, type: 'paragraph', has_children: false, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, paragraph: { rich_text: [mention], color: 'default' }, parent: { type: 'page_id', page_id: IDS.child } });
    ws.blocks.set(LINK, { object: 'block', id: LINK, type: 'link_to_page', has_children: false, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, link_to_page: { type: 'database_id', database_id: COPY }, parent: { type: 'page_id', page_id: IDS.child } });
    ws.children.set(IDS.child, [...(ws.children.get(IDS.child) ?? []), MENTION, LINK]);
    await extracted({ ws });
    const sink = new ReportSink();
    const records = buildRecords(dir, withFavorite(inventory()), { people: new Map([[IDS.ayse, ERN.ayse], [IDS.bora, ERN.bora]]), origin: FAKE_ORIGIN, report: sink });
    const child = records.find((x) => x.kind === 'page' && x.id === IDS.child) as { content: Block[] };
    const para = child.content.find((b) => b.id === MENTION)!;
    expect(para.content).toMatchObject([{ type: 'mention', props: { kind: 'page', id: IDS.root } }]);
    expect(child.content.find((b) => b.id === LINK)).toMatchObject({ type: 'pageLink', props: { pageId: IDS.root } });
    expect(sink.items().filter((i) => i.what === 'mention:unmigrated')).toEqual([]);
  });

  it('I5: rows keep Notion\'s query order, and a row added in the middle is the only row sent again', async () => {
    const ws = workspace();
    // Notion lists row 2, row 3, then row 1 (all created at the same time).
    const row1 = ws.pages.get(IDS.row1)!;
    ws.pages.delete(IDS.row1);
    ws.pages.set(IDS.row1, row1);
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const pos = (rid: string) => (ern.nodes.get(rid)!.record as { position: string }).position;
    expect(pos(IDS.row2) < pos(IDS.row3) && pos(IDS.row3) < pos(IDS.row1)).toBe(true);
    // A new row Notion lists between row 3 and row 1.
    const fresh = id(0x405);
    const entries = [...ws.pages.entries()];
    ws.pages.clear();
    for (const [k, v] of entries) {
      if (k === IDS.row1) {
        const like = structuredClone(ws.pages.get(IDS.row3)!);
        ws.pages.set(fresh, { ...like, id: fresh, last_edited_time: '2026-11-26T12:00:00.000Z', properties: { ...like.properties, Ad: { id: 'title', type: 'title', title: text('Yeni') } } });
      }
      ws.pages.set(k, v);
    }
    const before = ern.log.length;
    await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(ern.log.slice(before).map((e) => e.key)).toEqual([fresh]);
    expect(pos(IDS.row3) < pos(fresh) && pos(fresh) < pos(IDS.row1)).toBe(true);
  });

  it('I7: a grants change whose share record has not been sent is kept for the next run and listed', async () => {
    await extracted();
    const ern = fake();
    const clock = { t: DAY };
    await runLoad(ern, { clock });
    const before = readJson('map', 'grants.json') as Record<string, string>;
    const inv = withFavorite(inventory());
    inv.roots[0]!.shares = [{ notion_user: IDS.bora, level: 'comment' }];
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
    const day = (await Ledger.open(dir, { now: () => new Date(clock.t) })).day().rowsWritten;
    const stopped = await runLoad(ern, { clock, config: { d1WriteBudget: day + 10, batchWriteReserve: 50 } });
    expect(stopped.exitCode).toBe(75);
    expect(readJson('map', 'grants.json')).toEqual(before);
    expect((readJson('report', 'load-pending.json') as { id: string }[]).map((p) => p.id)).toContain(`share:${IDS.root}`);
    clock.t += 24 * 3_600_000;
    const next = await runLoad(ern, { clock });
    expect(next.exitCode).toBe(0);
    expect(ern.grants.get(IDS.root)).toEqual([{ principal: `u:${ERN.bora}`, level: 'comment' }]);
    expect(readJson('map', 'grants.json')).not.toEqual(before);
  });

  it('I8: load refuses an extract that never ran or had failures; a failed delta extract loads nothing and keeps its since', async () => {
    const ern = fake();
    const none = await runLoad(ern).catch((e: unknown) => e);
    expect(none).toMatchObject({ exitCode: 2 });
    expect((none as Error).message).toMatch(/extract/);

    const ws = workspace();
    const notion = fakeNotion(ws);
    notion.fail(`/v1/pages/${IDS.child}`, 404, 'object_not_found');
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(withFavorite(inventory())));
    await notion.drive(extract({ client: notion.client(), ledger: await Ledger.open(dir), dir, inventory: withFavorite(inventory()), config: config(), fetchFile: notion.fetchFile, fileHosts: ['notion.test'], now: () => new Date('2026-11-26T09:00:00.000Z') }));
    const failed = await runLoad(ern).catch((e: unknown) => e);
    expect(failed).toMatchObject({ exitCode: 2 });
    expect(ern.requests.some((q) => q.path === '/api/import/batch')).toBe(false);

    notion.heal(`/v1/pages/${IDS.child}`);
    await notion.drive(extract({ client: notion.client(), ledger: await Ledger.open(dir), dir, inventory: withFavorite(inventory()), config: config(), fetchFile: notion.fetchFile, fileHosts: ['notion.test'], now: () => new Date('2026-11-26T10:00:00.000Z') }));
    expect((await runLoad(ern)).exitCode).toBe(0);
    const since = await deltaSince(dir);
    notion.fail(`/v1/pages/${IDS.child}`, 404, 'object_not_found');
    const sent = ern.log.length;
    const d = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z').catch((e: unknown) => e);
    expect(d).toMatchObject({ exitCode: 2 });
    expect(ern.log.length).toBe(sent);
    expect(await deltaSince(dir)).toBe(since);
  });

  it('M1: a database inside a row of a database it relates to loads without a refusal', async () => {
    const ws = workspace();
    const { ALT_DB, ALT_ROW } = relatedInRow(ws);
    await extracted({ ws });
    const ern = fake();
    const r = await runLoad(ern);
    expect(r.failures).toEqual([]);
    expect((ern.nodes.get(IDS.row2)!.record as { props: Record<string, unknown> }).props.Alt1).toEqual([ALT_ROW]);
    expect((ern.nodes.get(ALT_ROW)!.record as { props: Record<string, unknown> }).props.Ust).toEqual([IDS.row2]);
    expect(ern.nodes.get(ALT_DB)!.record.parent).toEqual({ kind: 'page', id: IDS.row1 });
    expect(ern.log.filter((e) => e.status === 'refused')).toEqual([]);
  });

  it('Task 11: once every database of a relation component is settled, each is settled once more (a rollup reads the others\' settled values)', async () => {
    // The rehearsal: 50 rollups over another database's formulas stayed stale after one pass and
    // agreed with Notion after a second one.
    const ws = workspace();
    const { ALT_DB } = relatedInRow(ws);
    await extracted({ ws });
    const ern = fake();
    const r = await runLoad(ern, { clock: { t: NIGHT } });
    expect(r.settle).toBe('done');
    const settles = ern.requests.filter((q) => q.path.startsWith('/api/import/settle/')).map((q, i) => ({ db: q.path.slice('/api/import/settle/'.length), cursor: ern.settleBodies[i] }));
    const starts = settles.filter((s) => s.cursor === null).map((s) => s.db);
    expect(starts).toHaveLength(4);
    expect(starts.filter((d) => d === IDS.database)).toHaveLength(2);
    expect(starts.filter((d) => d === ALT_DB)).toHaveLength(2);
    // The second pass starts after the first finished for both.
    const firstOfSecond = settles.findIndex((s, i) => s.cursor === null && settles.slice(0, i).some((x) => x.db === s.db));
    expect(settles.slice(firstOfSecond).some((s) => s.cursor === null && !settles.slice(0, firstOfSecond).some((x) => x.db === s.db))).toBe(false);
    // A load run again settles nothing (the component's digest is unchanged).
    const before = settles.length;
    await runLoad(ern, { clock: { t: NIGHT } });
    expect(ern.requests.filter((q) => q.path.startsWith('/api/import/settle/')).length).toBe(before);
  });

  // P8-R99 (review 7): a component is settled pass after pass until a pass changes nothing, at most
  // 10 passes; one that never settles is listed (settle_not_converged), never silent.
  it('settle repeats a component\'s passes until one writes nothing, and lists a component that does not converge in 10', async () => {
    const ws = workspace();
    const { ALT_DB } = relatedInRow(ws);
    await extracted({ ws });
    // Values keep changing for 3 passes (a chain three databases deep), then hold.
    const ern = fake({ settleWrites: (_db, pass, rows) => (pass <= 3 ? Math.max(rows, 1) : 0) });
    const r = await runLoad(ern, { clock: { t: NIGHT } });
    expect(r.settle).toBe('done');
    const starts = (db: string) => ern.requests.filter((q, i) => q.path === `/api/import/settle/${db}` && ern.settleBodies[ern.requests.slice(0, i + 1).filter((x) => x.path.startsWith('/api/import/settle/')).length - 1] === null).length;
    expect(starts(IDS.database)).toBe(4);
    expect(starts(ALT_DB)).toBe(4);
    expect(r.settleProblems).toEqual([]);

    await rm(base, { recursive: true, force: true });
    base = await mkdtemp(join(RUNS, 'load-'));
    dir = runDir('r', base);
    const again = workspace();
    relatedInRow(again);
    await extracted({ ws: again });
    const never = fake({ settleWrites: (_db, _pass, rows) => Math.max(rows, 1) });
    const r2 = await runLoad(never, { clock: { t: NIGHT } });
    expect(r2.settle).toBe('done');
    expect(never.requests.filter((q) => q.path === `/api/import/settle/${IDS.database}`).length).toBeGreaterThanOrEqual(10);
    expect(r2.settleProblems.filter((p) => p.code === 'settle_not_converged').map((p) => p.db).sort()).toEqual([IDS.database, ALT_DB].sort());
  });

  it('a database related to no other is settled in one pass (its own rows are the server\'s passes)', async () => {
    await extracted();
    const ern = fake({ settleWrites: (_db, pass, rows) => (pass === 1 ? rows : 99) });
    const r = await runLoad(ern, { clock: { t: NIGHT } });
    expect(r.settle).toBe('done');
    expect(r.settleProblems).toEqual([]);
    const starts = ern.requests.filter((q, i) => q.path.startsWith('/api/import/settle/') && ern.settleBodies[ern.requests.slice(0, i + 1).filter((x) => x.path.startsWith('/api/import/settle/')).length - 1] === null);
    expect(new Set(starts.map((q) => q.path)).size).toBe(starts.length);
  });

  it('M2: a change in one database settles every database of its relation component again', async () => {
    const ws = workspace();
    const { ALT_DB, ALT_ROW } = relatedInRow(ws);
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern, { clock: { t: NIGHT } });
    const calls = (db: string) => ern.requests.filter((q) => q.path === `/api/import/settle/${db}`).length;
    const before = { a: calls(IDS.database), b: calls(ALT_DB) };
    expect(before.a).toBeGreaterThan(0);
    expect(before.b).toBeGreaterThan(0);
    const alt = ws.pages.get(ALT_ROW)!;
    (alt.properties.Ad as unknown as { title: unknown }).title = text('Alt satır (yeni)');
    alt.last_edited_time = '2026-11-26T21:30:00.000Z';
    const dd = await runDelta(notion, ern, '2026-11-26T21:45:00.000Z', { clock: { t: NIGHT + 60_000 } });
    // Only the changed row went; the database inside the unchanged row 1 stays live.
    expect(dd.sent).toBe(1);
    expect(ern.nodes.get(ALT_DB)!.trashedAt).toBeNull();
    expect(calls(ALT_DB)).toBeGreaterThan(before.b);
    expect(calls(IDS.database)).toBeGreaterThan(before.a);
  });

  it('M3: the day\'s budget is never crossed, whatever the reserve, and file uploads count against it', async () => {
    const ws = workspace();
    ws.pages.get(IDS.private)!.icon = { type: 'file', file: { url: `${IMAGE_URL}?sig=1`, expiry_time: '2026-11-20T11:00:00.000Z' } };
    await extracted({ ws });
    const ern = fake();
    const clock = { t: DAY };
    for (let day = 0; day < 20; day++) {
      const r = await runLoad(ern, { clock, config: { d1WriteBudget: 60, batchWriteReserve: 1 } });
      expect((await Ledger.open(dir, { now: () => new Date(clock.t) })).day().rowsWritten).toBeLessThanOrEqual(60);
      if (!r.stoppedForBudget) break;
      clock.t += 24 * 3_600_000;
    }
    expect(ern.nodes.get(IDS.private)!.record.icon).toMatch(/^file:/);
  });

  it('M4: a file on two pages is stored once for each page; M11: its name travels in the body', async () => {
    const ws = workspace();
    ws.pages.get(IDS.child)!.icon = { type: 'file', file: { url: `${IMAGE_URL}?sig=1`, expiry_time: '2026-11-20T11:00:00.000Z' } };
    await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    expect([...ern.files.values()].map((f) => f.page).sort()).toEqual([IDS.child, IDS.private].sort());
    expect(ern.nodes.get(IDS.child)!.record.icon).toBe([...ern.files.values()].find((f) => f.page === IDS.child)!.ref);
    expect(ern.uploads.length).toBe(2);
    for (const u of ern.uploads) {
      expect(u.url).not.toContain('name=');
      expect(u.name).toBe('foto.png');
    }
  });

  it('M5: a row restored in Notion after a delta trashed it, and a comment gone from Notion, are reported', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const row3 = ws.pages.get(IDS.row3)!;
    ws.pages.delete(IDS.row3);
    const gone = ws.comments.splice(0);
    await runDelta(notion, ern, '2026-11-26T13:00:00.000Z', { commentsSweep: true });
    ws.pages.set(IDS.row3, row3);
    ws.comments.push(...gone.slice(0, 0));
    const r = await runDelta(notion, ern, '2026-11-26T14:00:00.000Z', { commentsSweep: true });
    const items = readFileSync(join(dir, 'report', 'load-items.jsonl'), 'utf8');
    expect(items).toContain(`"object":"${IDS.row3}","what":"item:restored"`);
    expect(items).toContain(`"object":"${IDS.discussion}","what":"thread:gone"`);
    expect(r.exitCode).toBe(2);
  });

  it('M6: a favorite the server skips is printed and listed', async () => {
    await extracted();
    const key = `favorite:${ERN.ayse}:${IDS.child}`;
    const ern = fake({ skipFavorites: [key] });
    const r = await runLoad(ern);
    expect(r.skipped).toBe(1);
    expect(readJson('report', 'load-pending.json')).toEqual([{ id: key, code: 'skipped' }]);
    // Listed as not loaded: the run says so with its exit code (P8-R90).
    expect(r.exitCode).toBe(2);
  });

  it('M7: a row moved to another data source moves to its database', async () => {
    const ws = workspace();
    multiSource(ws);
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    const row = ws.pages.get(IDS.row3)!;
    row.parent = { type: 'data_source_id', data_source_id: DS2, database_id: IDS.database };
    row.properties = { Ad: { id: 'title', type: 'title', title: text('Taşındı') }, Not: { id: 'Nt', type: 'rich_text', rich_text: text('yeni') } };
    row.last_edited_time = '2026-11-26T12:00:00.000Z';
    const r = await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(r.failures).toEqual([]);
    expect(ern.nodes.get(IDS.row3)!.parent).toBe(DS2);
    expect(ern.nodes.get(IDS.row3)!.trashedAt).toBeNull();
  });

  it('M8: a whole batch refused for one record fails that record only; a batch the server finds too large is halved', async () => {
    const records = synthetic(3);
    const [bad] = rowIds(1);
    const db = records.find((r) => r.kind === 'database') as Extract<LoadRecord, { kind: 'database' }>;
    db.schema = { properties: [...db.schema.properties, { id: 'Sec', name: 'Seçim', type: 'select', config: { options: [{ id: 'o1', name: 'Bir', color: 'default' }] } }], sub_items: null } as never;
    db.hash = recordHash(db);
    const row = records.find((r) => r.kind === 'row' && r.id === bad) as Extract<LoadRecord, { kind: 'row' }>;
    row.props = { Sec: 'Olmayan' };
    row.hash = recordHash(row);
    const ern = fake();
    const r = await send(ern, records);
    expect(r.failures).toEqual([{ id: bad, code: 'invalid_import_record' }]);
    for (const other of rowIds(3).slice(1)) expect(ern.items.has(other)).toBe(true);

    const small = fake({ maxLines: 2 });
    const r2 = await sendRecords(synthetic(5), sendCtx(small, await Ledger.open(runDir('half', base))));
    expect(r2.failures).toEqual([]);
    expect(small.batchSizes.every((n) => n <= 2)).toBe(true);
    expect(small.items.size).toBe(7);
  });

  it('M8: a move under the page\'s own subtree is refused and listed', async () => {
    const ws = workspace();
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    // In Notion the root's parent becomes its own child (impossible there; a stale read could show it).
    ws.pages.get(IDS.child)!.last_edited_time = '2026-11-26T12:00:00.000Z';
    const inv = withFavorite(inventory());
    inv.roots = inv.roots.filter((x) => x.id !== IDS.root).concat([]);
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(withFavorite(inventory())));
    // Through the sender directly: the root moved under its child.
    const rootRec = ern.nodes.get(IDS.root)!.record as unknown as Extract<LoadRecord, { kind: 'page' }>;
    const moved = hashed({ ...rootRec, parent: { kind: 'page' as const, id: IDS.child }, hash: '' });
    const r = await send(ern, [moved]);
    expect(r.failures).toEqual([{ id: IDS.root, code: 'import_move_cycle' }]);
    void notion;
  });

  it('M9: a load killed during a file upload, or during settle, resumes to the same result', async () => {
    const cleanDir = runDir('clean2', base);
    await extracted();
    await extracted({ into: cleanDir });
    const clean = fake();
    await runLoad(clean, { into: cleanDir, clock: { t: NIGHT } });

    const ern = fake();
    ern.killAfter('/api/import/file', 1);
    await expect(runLoad(ern, { clock: { t: NIGHT } })).rejects.toMatchObject({ name: 'Killed' });
    ern.killAfter(`/api/import/settle/${IDS.database}`, 1);
    await expect(runLoad(ern, { clock: { t: NIGHT } })).rejects.toMatchObject({ name: 'Killed' });
    const r = await runLoad(ern, { clock: { t: NIGHT } });
    expect(r.exitCode).toBe(0);
    expect(r.settle).toBe('done');
    expect(ern.snapshot()).toEqual(clean.snapshot());
    expect([...ern.settled.keys()].sort()).toEqual([...clean.settled.keys()].sort());
  });

  it('M10: pages Notion changed outside the roots are written to the report', async () => {
    const ws = workspace();
    const outside = id(0x190);
    const notion = await extracted({ ws });
    const ern = fake();
    await runLoad(ern);
    ws.pages.set(outside, { ...structuredClone(ws.pages.get(IDS.private)!), id: outside, last_edited_time: '2026-11-26T12:00:00.000Z' });
    await runDelta(notion, ern, '2026-11-26T13:00:00.000Z');
    expect(readJson('report', 'delta-unreached.json')).toEqual([outside]);
  });
});

describe('records', () => {
  it('the hash is SHA-256 of the canonical JSON without the hash', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }], h: undefined })).toBe('{"a":[{"c":null,"d":2}],"b":1}');
    const r = { kind: 'trash', id: IDS.row1, hash: 'x' } as const;
    expect(recordHash(r)).toBe(createHash('sha256').update(`{"id":"${IDS.row1}","kind":"trash"}`).digest('hex'));
  });

  it('packing equals packBatches for import records and counts a thread as a statement and a room call', () => {
    const records = synthetic(30).filter((r): r is ImportRecord => r.kind !== 'thread');
    expect(packRecords(records, 25).map((b) => b.length)).toEqual(packBatches(records, 25).map((b) => b.length));
    expect(packRecords(records, 7).map((b) => b.length)).toEqual(packBatches(records, 7).map((b) => b.length));
    const threads = Array.from({ length: 25 }, (_, i) => thread(i));
    expect(packRecords(threads, 25).map((b) => b.length)).toEqual([IMPORT_MAX_STATEMENTS / 2, 25 - IMPORT_MAX_STATEMENTS / 2]);
  });

  it('a body over the limit keeps its first top-level blocks whole and ends with the notice', () => {
    const report = new ReportSink();
    const para = (i: number, n: number): Block => ({ id: id(0x8000 + i), type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'ç'.repeat(n), styles: {} }], children: [] }) as Block;
    const small = [para(1, 10)];
    expect(cutBody(IDS.child, small, report)).toBe(small);
    const blocks = Array.from({ length: 30 }, (_, i) => para(i, 40_000));
    expect(bodyFits(blocks)).toBe(false);
    const cut = cutBody(IDS.child, blocks, report);
    expect(bodyFits(cut)).toBe(true);
    expect(cut.slice(0, -1)).toEqual(blocks.slice(0, cut.length - 1));
    expect(bodyFits([...blocks.slice(0, cut.length), cut[cut.length - 1]!])).toBe(false);
    expect(JSON.stringify(cut).length).toBeLessThanOrEqual(MAX_CONTENT_JSON_BYTES);
    expect(report.items()).toEqual([{ kind: 'dropped', object: IDS.child, what: 'content:cut', detail: String(30 - (cut.length - 1)) }]);
  });

  it('a self two-way relation loads once as a pair whose sides name each other, and unique id prefixes are upper-cased', async () => {
    const ws = workspace();
    const ds = ws.dataSources.get(IDS.dataSource)!;
    ds.properties['Üst'] = { id: 'Up1', name: 'Üst', type: 'relation', relation: { data_source_id: IDS.dataSource, type: 'dual_property', dual_property: { synced_property_id: 'wrong-id', synced_property_name: 'Alt' } } };
    ds.properties['Alt'] = { id: 'Dn1', name: 'Alt', type: 'relation', relation: { data_source_id: IDS.dataSource, type: 'dual_property', dual_property: { synced_property_id: 'Up1', synced_property_name: 'Üst' } } };
    ds.properties['No'] = { id: 'Uid', name: 'No', type: 'unique_id', unique_id: { prefix: 'grv' } };
    for (const [n, rowId] of [IDS.row1, IDS.row2, IDS.row3].entries()) {
      const p = ws.pages.get(rowId)!.properties;
      p['No'] = { id: 'Uid', type: 'unique_id', unique_id: { prefix: 'grv', number: n + 1 } };
      p['Üst'] = { id: 'Up1', type: 'relation', relation: rowId === IDS.row1 ? [{ id: IDS.row2 }] : [], has_more: false };
      p['Alt'] = { id: 'Dn1', type: 'relation', relation: rowId === IDS.row2 ? [{ id: IDS.row1 }] : [], has_more: false };
    }
    await extracted({ ws });
    const ern = fake();
    const result = await runLoad(ern);
    expect(result.failures).toEqual([]);
    const schema = ern.dbs.get(IDS.database)!.schema;
    const rel = (pid: string) => schema.properties.find((p) => p.id === pid) as { config: { target: string; partner: string | null } };
    expect(rel('Up1').config).toMatchObject({ target: IDS.database, partner: 'Dn1' });
    expect(rel('Dn1').config).toMatchObject({ target: IDS.database, partner: 'Up1' });
    expect(schema.properties.filter((p) => p.type === 'relation' && p.config.target === IDS.database)).toHaveLength(2);
    expect(ern.dbs.get(IDS.database)!.prefix).toBe('GRV');
    expect(schema.properties.find((p) => p.type === 'unique_id')!.config).toEqual({ prefix: 'GRV' });
    expect((ern.nodes.get(IDS.row1)!.record as { props: Record<string, unknown> }).props.Up1).toEqual([IDS.row2]);
    expect((ern.nodes.get(IDS.row2)!.record as { props: Record<string, unknown> }).props.Dn1).toEqual([IDS.row1]);
    expect(readFileSync(join(dir, 'report', 'load-items.jsonl'), 'utf8')).toContain('"what":"uid:prefix_changed"');
  });

  it('buildRecords gives every record a hash and never leaves a file placeholder in a sent record', async () => {
    await extracted();
    const people = new Map([
      [IDS.ayse, ERN.ayse],
      [IDS.bora, ERN.bora],
    ]);
    const records = buildRecords(dir, withFavorite(inventory()), { people, origin: FAKE_ORIGIN, report: new ReportSink() });
    for (const r of records) expect(r.hash, r.kind).toBe(recordHash(r));
    expect(records.filter((r) => r.kind === 'page' && r.id === IDS.private)).toHaveLength(1);
    expect(JSON.stringify(records)).toContain('ernfile:');
  });
});

// --- synthetic records for the sender's own tests ------------------------------------------------

const TS = id(0x9000);
const DB = id(0x9100);
const rowIds = (n: number) => Array.from({ length: n }, (_, i) => id(0x9200 + i));
const meta = (rid: string, title: string, position: string) => ({
  id: rid, title, icon: null, cover: null, position, created_by: ERN.ayse, created_at: 1, edited_by: ERN.ayse, edited_at: 1, locked: false, hash: '',
});
const hashed = <T extends LoadRecord>(r: T): T => ({ ...r, hash: recordHash(r) });

function synthetic(rows: number): LoadRecord[] {
  const out: LoadRecord[] = [
    hashed({ kind: 'teamspace', id: TS, source_id: TS, mode: 'new', name: 'Takım', icon: null, access: 'open', is_default: false, members: [{ user: ERN.ayse, role: 'owner' }], hash: '' }),
    hashed({
      ...meta(DB, 'Görevler', 'a0'), kind: 'database', parent: { kind: 'teamspace', id: TS }, acl: 'inherit', data_source_id: id(0x9101), inline: false,
      schema: { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null } as never, views: [], uid_prefix: null, next_unique_id: 1, description: null, content: null,
    }),
  ];
  let position: string | null = null;
  for (const rid of rowIds(rows)) {
    position = between(position, null);
    out.push(hashed({ ...meta(rid, 'Satır', position), kind: 'row', db: DB, props: {}, unique_num: null, content: null }));
  }
  return out;
}

function manyPages(n: number): LoadRecord[] {
  const out: LoadRecord[] = [synthetic(0)[0]!];
  let position: string | null = null;
  for (let i = 0; i < n; i++) {
    position = between(position, null);
    out.push(hashed({ ...meta(id(0x100000 + i), `Sayfa ${i}`, position), kind: 'page', parent: { kind: 'teamspace', id: TS }, acl: 'inherit', content: null }));
  }
  return out;
}

function thread(i: number): LoadRecord {
  return hashed({
    kind: 'thread', id: id(0xb000 + i), page: id(0xb100), anchor: { kind: 'page' }, resolved_at: null,
    comments: [{ id: id(0xb200 + i), author: ERN.ayse, body: [], created_at: 1, edited_at: null }], hash: '',
  });
}

function sendCtx(ern: FakeErnation, ledger: Ledger, over: Partial<MigrateConfig> = {}, clock: Clock = { t: DAY }) {
  return {
    client: new ErnationClient({ origin: FAKE_ORIGIN, key: FAKE_IMPORT_KEY, fetch: ern.fetch, sleep: async () => undefined }),
    ledger,
    config: config(over),
    dir,
    now: () => clock.t,
    report: new ReportSink(),
  };
}

async function send(ern: FakeErnation, records: LoadRecord[]) {
  const ledger = await Ledger.open(dir);
  return sendRecords(records, sendCtx(ern, ledger));
}

function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (existsSync(p)) out.push(p);
    }
  };
  walk(root);
  return out;
}
