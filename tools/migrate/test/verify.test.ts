import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { blocksToSearchText, type Block, type Computed } from '@ernation/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config';
import { extract } from '../src/extract/walk';
import { INVENTORY_FILE, readInventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import { FileResolver, fileKeys, filePage, swapFiles } from '../src/load/files';
import { buildRecords, type LoadRecord } from '../src/load/plan';
import { ReportSink, type ReportItem } from '../src/report-keys';
import { runDir } from '../src/run-dir';
import { mapOptionId } from '../src/transform/options';
import { compare, type CompareResult, type Probe } from '../src/verify/compare';
import { readAccepted, verdict, writeReport } from '../src/verify/report';
import { fakeNotion } from './fake-notion';
import { id, IDS, inventory, PROP, RELATED, text, workspace, type FakeWorkspace } from './fixtures/workspace';

// Plan 8 Task 11: the verify report. The invented workspace (fixtures/workspace.ts) is extracted by
// Task 7's walk over the in-memory Notion; "ErNation" is a mirror built from the records the load
// would send (what an ErNation that applied them faithfully holds), served as the import key's
// read-backs (manifest, values). Each test changes the mirror or the workspace in one way.
// Nothing here reaches a network, the Keychain, Notion or a real ErNation.

const RUNS = join(import.meta.dirname, '..', '.runs');
const ORIGIN = 'http://localhost:8799';
const KEY = 'eri_verify-test-key';
const ERN = { ayse: id(0xa001), bora: id(0xa002) };
const OPT = { a: id(0xc001), b: id(0xc002), open: id(0xc003) };
const PROPS = { uid: 'No', tags: 'Et', state: 'Dr', now: 'Sm', round: 'Yv', link: 'Bg', linkCount: 'Bs', note: 'Nt' } as const;
/** The extract's clock (the read time of every object). */
const READ = '2026-11-26T09:00:00.000Z';
/** now() as Notion computed it at the read: the read minute, Istanbul time. */
const AT_READ = { start: '2026-11-26T12:00:00.000+03:00', end: null, time_zone: null };

let base: string;
let dir: string;
beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'verify-'));
  dir = runDir('r', base);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const token = (prop: string) => `{{notion:block_property:${prop}:${IDS.dataSource}:x}}`;
/** Random text no report may hold. */
const marker = () => `İÇERİK-${randomBytes(6).toString('hex')}`;

/** The fixture with every property type verify reads, and marker text in the rows. */
function extended(ws: FakeWorkspace = workspace()): { ws: FakeWorkspace; markers: string[] } {
  const ds = ws.dataSources.get(IDS.dataSource)!;
  Object.assign(ds.properties, {
    No: { id: PROPS.uid, name: 'No', type: 'unique_id', unique_id: { prefix: 'GRV' } },
    '  Etiketler ': { id: PROPS.tags, name: '  Etiketler ', type: 'multi_select', multi_select: { options: [{ id: OPT.a, name: 'Bir', color: 'red' }, { id: OPT.b, name: 'İki', color: 'blue' }] } },
    Durum: { id: PROPS.state, name: 'Durum', type: 'select', select: { options: [{ id: OPT.open, name: 'Açık', color: 'green' }] } },
    Şimdi: { id: PROPS.now, name: 'Şimdi', type: 'formula', formula: { expression: 'now()' } },
    Yuvarlak: { id: PROPS.round, name: 'Yuvarlak', type: 'formula', formula: { expression: `round(${token(PROP.points)} / 3)` } },
    Bağlı: { id: PROPS.link, name: 'Bağlı', type: 'relation', relation: { data_source_id: IDS.dataSource, single_property: {} } },
    'Bağlı sayısı': { id: PROPS.linkCount, name: 'Bağlı sayısı', type: 'formula', formula: { expression: `${token(PROPS.link)}.length()` } },
    Not: { id: PROPS.note, name: 'Not', type: 'rich_text', rich_text: {} },
  });
  const markers: string[] = [];
  [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow].forEach((rid, i) => {
    const page = ws.pages.get(rid)!;
    const title = marker();
    const note = marker();
    markers.push(title, note);
    Object.assign(page.properties, {
      Ad: { id: PROP.title, type: 'title', title: text(title) },
      No: { id: PROPS.uid, type: 'unique_id', unique_id: { prefix: 'GRV', number: i + 1 } },
      '  Etiketler ': { id: PROPS.tags, type: 'multi_select', multi_select: [{ id: OPT.a, name: 'Bir', color: 'red' }, { id: OPT.b, name: 'İki', color: 'blue' }] },
      Durum: { id: PROPS.state, type: 'select', select: { id: OPT.open, name: 'Açık', color: 'green' } },
      Şimdi: { id: PROPS.now, type: 'formula', formula: { type: 'date', date: AT_READ } },
      Yuvarlak: { id: PROPS.round, type: 'formula', formula: { type: 'number', number: 1 } },
      Bağlı: { id: PROPS.link, type: 'relation', relation: [], has_more: false },
      'Bağlı sayısı': { id: PROPS.linkCount, type: 'formula', formula: { type: 'number', number: 0 } },
      Not: { id: PROPS.note, type: 'rich_text', rich_text: text(note) },
    });
  });
  return { ws, markers };
}

async function extracted(ws: FakeWorkspace): Promise<void> {
  const fake = fakeNotion(ws);
  const inv = inventory();
  writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
  const ledger = await Ledger.open(dir);
  await fake.drive(extract({ client: fake.client(), ledger, dir, inventory: inv, config: structuredClone(DEFAULT_CONFIG), fetchFile: fake.fetchFile, fileHosts: ['notion.test'], now: () => new Date(READ) }));
  // The people map the load wrote (map/users.json).
  writeFileSync(join(dir, 'map', 'users.json'), JSON.stringify({ [IDS.ayse]: { user_id: ERN.ayse, status: 'active' }, [IDS.bora]: { user_id: ERN.bora, status: 'placeholder' } }));
}

type Item = { source_id: string; kind: string; hash: string; content_chars: number | null; threads: number | null; comments: number | null; files: number | null; bytes: number | null; views: number | null; target_id: string };
type Row = {
  id: string; title: string; values: Record<string, unknown>; computed: Record<string, Computed>; unique_num: number | null; created_by: string; created_at: number;
  edited_by: string; edited_at: number; content_chars: number; trashed: boolean;
};
type Mirror = { items: Map<string, Item>; rows: Map<string, Row[]>; at: Map<string, Record<string, Computed>>; atAsked: number[] };

/** Notion's formula value as ErNation's computed value. */
function computedOf(v: { type: string; [k: string]: unknown } | undefined): Computed {
  const f = v?.[v.type] as { type: string; number?: number; string?: string; boolean?: boolean; date?: { start: string } } | undefined;
  if (!f) return { t: 'empty' };
  if (f.type === 'number') return typeof f.number === 'number' ? { t: 'number', v: f.number } : { t: 'empty' };
  if (f.type === 'string') return f.string ? { t: 'text', v: f.string } : { t: 'empty' };
  if (f.type === 'boolean') return { t: 'boolean', v: f.boolean === true };
  if (f.type === 'date' && f.date) return { t: 'date', v: { start: '2026-11-26T12:00', end: null, tz: 'Europe/Istanbul' } };
  return { t: 'empty' };
}

/** What a faithful ErNation holds after loading the records. */
function mirror(): Mirror {
  const people = new Map([
    [IDS.ayse, ERN.ayse],
    [IDS.bora, ERN.bora],
  ]);
  const records = buildRecords(dir, readInventory(join(dir, INVENTORY_FILE)), { people, origin: ORIGIN, report: new ReportSink() });
  const files = FileResolver.open(dir);
  const index = JSON.parse(readFileSync(join(dir, 'files', 'index.json'), 'utf8')) as Record<string, { size: number }>;
  const sent = records.map((r) => (fileKeys(r).length ? swapFiles(r, (k) => files.known(k, filePage(r)), new ReportSink()) : r));
  const items = new Map<string, Item>();
  const threads = new Map<string, { threads: number; comments: number }>();
  for (const r of sent) if (r.kind === 'thread') threads.set(r.page, { threads: (threads.get(r.page)?.threads ?? 0) + 1, comments: (threads.get(r.page)?.comments ?? 0) + r.comments.length });
  const rows = new Map<string, Row[]>();
  const schemas = new Map<string, { id: string; type: string }[]>();
  const viewCount = new Map<string, number>();
  for (const r of sent) {
    if (r.kind === 'database') {
      schemas.set(r.id, r.schema.properties);
      viewCount.set(r.id, r.views.length);
    }
    if (r.kind === 'schemas') {
      for (const s of r.schemas) {
        schemas.set(s.db, s.schema.properties);
        viewCount.set(s.db, s.views.length);
      }
    }
  }
  const byId = new Map<string, LoadRecord>();
  for (const r of sent) if (r.kind !== 'schemas') byId.set('id' in r ? r.id : '', r);
  for (const r of byId.values()) {
    if (r.kind !== 'page' && r.kind !== 'database' && r.kind !== 'row' && r.kind !== 'thread') continue;
    const body = r.kind === 'page' || r.kind === 'row' ? Array.from(blocksToSearchText((r.content ?? []) as Block[])).length : null;
    const keys = new Set(records.filter((x) => filePage(x) === r.id).flatMap((x) => fileKeys(x)));
    const t = threads.get(r.id) ?? { threads: 0, comments: 0 };
    const paged = r.kind !== 'thread';
    items.set(r.id, {
      source_id: r.id, kind: r.kind, hash: r.hash, content_chars: paged ? (body ?? 0) : null, threads: paged ? t.threads : null, comments: paged ? t.comments : null,
      files: paged ? keys.size : null, bytes: paged ? [...keys].reduce((n, k) => n + (index[k]?.size ?? 0), 0) : null,
      views: r.kind === 'database' ? (viewCount.get(r.id) ?? 0) : null, target_id: r.id,
    });
    if (r.kind !== 'row') continue;
    const page = JSON.parse(readFileSync(join(dir, 'extract', 'pages', `${r.id}.json`), 'utf8')) as { properties: Record<string, { id: string; type: string }> };
    const computed: Record<string, Computed> = {};
    for (const p of schemas.get(r.db) ?? []) {
      if (p.type !== 'formula' && p.type !== 'rollup') continue;
      computed[p.id] = computedOf(Object.values(page.properties).find((v) => v.id === p.id) as never);
    }
    const { title, ...values } = r.props as Record<string, unknown>;
    rows.set(r.db, [
      ...(rows.get(r.db) ?? []),
      {
        id: r.id, title: String(title ?? r.title), values: { ...values }, computed, unique_num: r.unique_num, created_by: r.created_by, created_at: r.created_at,
        edited_by: r.edited_by, edited_at: r.edited_at, content_chars: body ?? 0, trashed: false,
      },
    ]);
  }
  return { items, rows, at: new Map(), atAsked: [] };
}

/** The import key's read-backs over the mirror. */
function serve(m: Mirror): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/import/manifest') return json({ items: [...m.items.values()], next: null });
    const db = /^\/api\/import\/values\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
    if (db) {
      const at = url.searchParams.get('at');
      if (at !== null) m.atAsked.push(Number(at));
      const rows = (m.rows.get(db) ?? []).map((r) => (at !== null && m.at.has(r.id) ? { ...r, computed: { ...r.computed, ...m.at.get(r.id) } } : r));
      return json({ rows, next: null });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

/** Notion's answer for targets outside the extract: the fixture's other data source and related pages are in Notion's trash. */
const trashed: Probe = async () => 'trashed';
const run = (m: Mirror, probe: Probe = trashed) => compare(dir, ORIGIN, KEY, { referenceTime: Date.parse(READ), fetch: serve(m), probe });
const rowOf = (m: Mirror, rid: string) => m.rows.get(IDS.database)!.find((r) => r.id === rid)!;
const kinds = (r: CompareResult) => r.diffs.map((d) => d.kind).sort();

describe('verify', () => {
  it('identical extract and read-back → no diffs', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.paritySensitive).toEqual([]);
    expect(r.timeDependent).toEqual([]);
    expect(r.notionTruncated).toEqual([]);
    expect(r.counts.rows).toEqual({ notion: 3, ernation: 3 });
    expect(r.counts[`rows:${IDS.database}`]).toEqual({ notion: 3, ernation: 3 });
    expect(r.compared.rows).toBe(3);
    expect(r.compared.computed).toBeGreaterThanOrEqual(9);
    expect(r.counts.files).toEqual({ notion: 1, ernation: 1 });
    expect(r.counts.comments).toEqual({ notion: 1, ernation: 1 });
    expect(r.people).toEqual({ mapped: 1, placeholders: 1 });
    // The relation to a data source outside the extract and its targets are dropped, and in Notion's trash.
    expect(r.dropped.length).toBeGreaterThan(0);
    expect(r.dropped.every((d) => d.excused === 'trashed')).toBe(true);
    expect(r.toShare).toEqual([]);
  });

  it('a missing row, a changed number, a formula off by 1, a 3-character body loss, a changed unique number and a wrong author each produce one diff of the right kind', async () => {
    await extracted(extended().ws);
    const m = mirror();
    m.rows.set(IDS.database, m.rows.get(IDS.database)!.filter((x) => x.id !== IDS.row3));
    m.items.delete(IDS.row3);
    rowOf(m, IDS.row1).values[PROP.points] = 3;
    rowOf(m, IDS.row2).computed[PROP.double] = { t: 'number', v: 5 };
    m.items.get(IDS.root)!.content_chars! -= 3;
    rowOf(m, IDS.row2).unique_num = 9;
    rowOf(m, IDS.row1).created_by = ERN.bora;
    const r = await run(m);
    expect(kinds(r)).toEqual(['author', 'computed', 'count', 'missing', 'text_length', 'unique_id', 'value']);
    expect(r.diffs.find((d) => d.kind === 'value')).toMatchObject({ row: IDS.row1, property: PROP.points, notion: 2, ernation: 3 });
    expect(r.diffs.find((d) => d.kind === 'computed')).toMatchObject({ row: IDS.row2, property: PROP.double, notion: 4, ernation: 5 });
    expect(r.diffs.find((d) => d.kind === 'text_length')).toMatchObject({ page: IDS.root });
    expect(r.diffs.find((d) => d.kind === 'missing')).toMatchObject({ row: IDS.row3 });
    expect(r.diffs.find((d) => d.kind === 'author')).toMatchObject({ row: IDS.row1, property: 'created_by' });
  });

  it('a now()-based formula that differs at read time but agrees at the reference time is not a diff', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.now] = { t: 'date', v: { start: '2026-12-04T08:00', end: null, tz: 'Europe/Istanbul' } };
    // Recomputed at the row's read time, 4 minutes off: within the 10-minute tolerance.
    m.at.set(IDS.row1, { [PROPS.now]: { t: 'date', v: { start: '2026-11-26T12:04', end: null, tz: 'Europe/Istanbul' } } });
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.timeDependent).toEqual([]);
    expect(m.atAsked).toEqual([Date.parse(READ)]);
  });

  it('a now() formula that disagrees even at the reference time is listed under timeDependent', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.now] = { t: 'date', v: { start: '2026-12-04T08:00', end: null, tz: 'Europe/Istanbul' } };
    m.at.set(IDS.row1, { [PROPS.now]: { t: 'date', v: { start: '2026-11-26T13:00', end: null, tz: 'Europe/Istanbul' } } });
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.timeDependent).toMatchObject([{ row: IDS.row1, property: PROPS.now, kind: 'computed' }]);
  });

  // Task 11b: the API gives formulas as plain `prop("<name>")` text; what they read is found by name.
  it('a plain-name formula reading a now() formula is time-dependent, and one reading a relation is cut with it', async () => {
    const { ws } = extended();
    const ds = ws.dataSources.get(IDS.dataSource)!;
    Object.assign(ds.properties, {
      Yarın: { id: 'Yr', name: 'Yarın', type: 'formula', formula: { expression: 'dateAdd(prop("Şimdi"), 1, "days")' } },
      Kaç: { id: 'Kc', name: 'Kaç', type: 'formula', formula: { expression: 'prop("Bağlı").length()' } },
    });
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) {
      Object.assign(ws.pages.get(rid)!.properties, {
        Yarın: { id: 'Yr', type: 'formula', formula: { type: 'date', date: AT_READ } },
        Kaç: { id: 'Kc', type: 'formula', formula: { type: 'number', number: 0 } },
      });
    }
    const more = Array.from({ length: 25 }, (_, i) => id(0x800 + i));
    Object.assign(ws.pages.get(IDS.row2)!.properties, { Bağlı: { id: PROPS.link, type: 'relation', relation: more.map((x) => ({ id: x })), has_more: true } });
    await extracted(ws);
    const items = join(dir, 'extract', 'property_items', `${IDS.row2}.json`);
    if (existsSync(items)) {
      const kept = JSON.parse(readFileSync(items, 'utf8')) as Record<string, unknown>;
      for (const k of Object.keys(kept)) if (k === PROPS.link) delete kept[k];
      writeFileSync(items, JSON.stringify(kept));
    }
    const m = mirror();
    rowOf(m, IDS.row1).computed.Yr = { t: 'date', v: { start: '2026-12-05T08:00', end: null, tz: 'Europe/Istanbul' } };
    m.at.set(IDS.row1, { Yr: { t: 'date', v: { start: '2026-11-28T13:00', end: null, tz: 'Europe/Istanbul' } } });
    rowOf(m, IDS.row2).computed.Kc = { t: 'number', v: 30 };
    const r = await run(m);
    expect(r.diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    expect(r.timeDependent).toMatchObject([{ row: IDS.row1, property: 'Yr' }]);
    expect(r.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row2, property: 'Kc' }]));
  });

  it('a formula returning pages, which Notion\'s API gives as their titles joined by a space, compares equal to ErNation\'s page list', async () => {
    const { ws } = extended();
    Object.assign(ws.dataSources.get(IDS.dataSource)!.properties, { Liste: { id: 'Ls', name: 'Liste', type: 'formula', formula: { expression: 'prop("Bağlı")' } } });
    const titleOf = (rid: string) => ((ws.pages.get(rid)!.properties.Ad as unknown as { title: { plain_text: string }[] }).title.map((t) => t.plain_text).join(''));
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) Object.assign(ws.pages.get(rid)!.properties, { Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: null } } });
    Object.assign(ws.pages.get(IDS.row1)!.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: IDS.row3 }, { id: IDS.row2 }], has_more: false },
      Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: `${titleOf(IDS.row3)} ${titleOf(IDS.row2)}` } },
    });
    await extracted(ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }, { t: 'page', v: IDS.row2 }] };
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }] };
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toMatchObject([{ row: IDS.row1, property: 'Ls' }]);
  });

  // Review 10: the space join is for pages only, and titles holding a space cannot be split back.
  it('a page list whose titles hold a space is not compared (uncompared), and a comma-joined page list is not equal', async () => {
    const { ws } = extended();
    Object.assign(ws.dataSources.get(IDS.dataSource)!.properties, { Liste: { id: 'Ls', name: 'Liste', type: 'formula', formula: { expression: 'prop("Bağlı")' } } });
    for (const rid of [IDS.row1, IDS.row2, IDS.row3, IDS.trashedRow]) Object.assign(ws.pages.get(rid)!.properties, { Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: null } } });
    (ws.pages.get(IDS.row2)!.properties.Ad as unknown as { title: unknown }).title = text('İki kelime');
    (ws.pages.get(IDS.row3)!.properties.Ad as unknown as { title: unknown }).title = text('Üç');
    Object.assign(ws.pages.get(IDS.row1)!.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: IDS.row3 }, { id: IDS.row2 }], has_more: false },
      Liste: { id: 'Ls', type: 'formula', formula: { type: 'string', string: 'Üç İki kelime' } },
    });
    await extracted(ws);
    const m = mirror();
    rowOf(m, IDS.row1).computed.Ls = { t: 'list', v: [{ t: 'page', v: IDS.row3 }, { t: 'page', v: IDS.row2 }] };
    const r = await run(m);
    expect(r.diffs.filter((d) => d.kind === 'computed')).toEqual([]);
    expect(r.uncompared).toBe(1);
    // Commas are a people list's join, never a page list's.
    (ws.pages.get(IDS.row2)!.properties.Ad as unknown as { title: unknown }).title = text('İki');
    (ws.pages.get(IDS.row1)!.properties.Liste as unknown as { formula: { string: string } }).formula.string = 'Üç, İki';
    await extracted(ws);
    expect((await run(m)).diffs.filter((d) => d.kind === 'computed')).toMatchObject([{ row: IDS.row1, property: 'Ls' }]);
  });

  it('a round() formula that differs is listed under the round rule', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row2).computed[PROPS.round] = { t: 'number', v: 0 };
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.paritySensitive).toMatchObject([{ row: IDS.row2, property: PROPS.round, rule: 'round' }]);
    expect(verdict(r, { accepted: [] }).exitCode).toBe(3);
  });

  it('a formula that is a cell error in ErNation is a diff, never a parity question', async () => {
    await extracted(extended().ws);
    const m = mirror();
    rowOf(m, IDS.row2).computed[PROPS.round] = { t: 'error', code: 'syntax' };
    const r = await run(m);
    expect(r.paritySensitive).toEqual([]);
    expect(r.diffs).toMatchObject([{ kind: 'computed', row: IDS.row2, property: PROPS.round }]);
  });

  // P8-R99 (review 2): a list Notion cut at 25 is read whole through its property item before it is
  // compared; one without its item is cut, whether or not the two sides agree, and verify fails on it.
  it('a value read over a 30-item relation without a property item is notion_truncated even when both sides agree, and verify fails', async () => {
    const { ws } = extended();
    // 30 more rows: row 1 relates to all of them; Notion's page object lists 25 and counts 25.
    const more = Array.from({ length: 30 }, (_, i) => id(0x700 + i));
    for (const rid of more) ws.pages.set(rid, { ...structuredClone(ws.pages.get(IDS.row3)!), id: rid });
    const row1 = ws.pages.get(IDS.row1)!;
    Object.assign(row1.properties, {
      Bağlı: { id: PROPS.link, type: 'relation', relation: more.slice(0, 25).map((x) => ({ id: x })), has_more: true },
      'Bağlı sayısı': { id: PROPS.linkCount, type: 'formula', formula: { type: 'number', number: 25 } },
    });
    ws.propertyItems.set(`${IDS.row1}/${PROPS.link}`, more.map((x) => ({ object: 'property_item' as const, id: PROPS.link, type: 'relation', relation: { id: x } })));
    await extracted(ws);
    // The read kept no property item for the row (an older extract, or a failed fetch).
    const items = join(dir, 'extract', 'property_items', `${IDS.row1}.json`);
    if (existsSync(items)) {
      const kept = JSON.parse(readFileSync(items, 'utf8')) as Record<string, unknown>;
      for (const k of Object.keys(kept)) if (k === PROPS.link || k === PROPS.linkCount) delete kept[k];
      writeFileSync(items, JSON.stringify(kept));
    }
    const m = mirror();
    rowOf(m, IDS.row1).computed[PROPS.linkCount] = { t: 'number', v: 30 };
    rowOf(m, IDS.row1).values[PROPS.link] = more;
    const r = await run(m);
    expect(r.diffs).toEqual([]);
    expect(r.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row1, property: PROPS.linkCount }, { row: IDS.row1, property: PROPS.link }]));
    const all = { accepted: r.unsupported.map((i) => ({ what: i.what, objects: [i.object], by: 'test', at: READ })) };
    expect(verdict(r, all)).toMatchObject({ exitCode: 3, problems: [`Notion'da kesilmiş değer: ${r.notionTruncated.length}`] });
    // Both sides holding the same 25: still cut.
    rowOf(m, IDS.row1).computed[PROPS.linkCount] = { t: 'number', v: 25 };
    rowOf(m, IDS.row1).values[PROPS.link] = more.slice(0, 25);
    const agree = await run(m);
    expect(agree.diffs).toEqual([]);
    expect(agree.notionTruncated).toEqual(expect.arrayContaining([{ row: IDS.row1, property: PROPS.linkCount }, { row: IDS.row1, property: PROPS.link }]));
  });

  it('an extract note with a key that has no class fails verify; the extract\'s own warnings are dropped-class items', async () => {
    await extracted(extended().ws);
    const notes = join(dir, 'report', 'extract-notes.json');
    const before = existsSync(notes) ? (JSON.parse(readFileSync(notes, 'utf8')) as object[]) : [];
    writeFileSync(notes, JSON.stringify([...before, { key: 'row:bad_id', id: IDS.database }, { key: 'something:new', id: IDS.database }]));
    const r = await run(mirror());
    expect(r.unknownNotes).toEqual([{ key: 'something:new', id: IDS.database }]);
    expect(r.diffs).toMatchObject([{ kind: 'missing', page: IDS.database, report: 'row:bad_id' }]);
    expect(verdict(r, { accepted: [] }).problems).toContain('sınıfı olmayan okuma notu: something:new ×1');
  });

  // Review 13: a database's view count against Notion's (the extract's views of its data source).
  it('a database that lost a view in ErNation is a views count diff', async () => {
    await extracted(extended().ws);
    const m = mirror();
    expect((await run(m)).counts.views).toEqual({ notion: 1, ernation: 1 });
    m.items.get(IDS.database)!.views = 2;
    const r = await run(m);
    expect(r.diffs).toMatchObject([{ kind: 'count', database: IDS.database, property: 'views', notion: 1, ernation: 2 }]);
  });

  it('multi-select order differences are not diffs', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const row = rowOf(m, IDS.row1);
    expect(row.values[PROPS.tags]).toEqual([mapOptionId(OPT.a), mapOptionId(OPT.b)]);
    row.values[PROPS.tags] = [mapOptionId(OPT.b), mapOptionId(OPT.a)];
    expect((await run(m)).diffs).toEqual([]);
  });

  it('option ids compare through the option map and cleaned names compare equal', async () => {
    await extracted(extended().ws);
    const m = mirror();
    // ErNation holds the mapped id (`n` + hex) under the property whose name was cleaned ("Etiketler").
    expect(rowOf(m, IDS.row1).values[PROPS.state]).toBe(mapOptionId(OPT.open));
    const clean = await run(m);
    expect(clean.diffs).toEqual([]);
    expect(clean.mapped.map((i) => i.what)).toEqual(expect.arrayContaining(['option:id_mapped', 'name:normalized']));
    // Notion's own (unmapped) id in ErNation would be a difference.
    rowOf(m, IDS.row1).values[PROPS.state] = OPT.open;
    expect((await run(m)).diffs).toMatchObject([{ kind: 'value', row: IDS.row1, property: PROPS.state }]);
  });

  it('a mapped report is never a diff', async () => {
    await extracted(extended().ws);
    const r = await run(mirror());
    expect(r.mapped.length).toBeGreaterThan(0);
    expect(r.diffs).toEqual([]);
  });

  // P8-R99 (review 1): Notion answers 404 for a deleted object and for one the connection cannot see
  // alike, so a 404 never excuses; the targets are listed to share with the connection.
  it('a dropped target Notion answers 404 for is a diff and is listed to share; only Notion\'s trash excuses', async () => {
    await extracted(extended().ws);
    const m = mirror();
    const r = await run(m, async () => 'gone');
    expect(r.dropped.length).toBeGreaterThan(0);
    expect(r.dropped.every((d) => d.excused === null)).toBe(true);
    expect(r.diffs.filter((d) => d.report !== undefined).length).toBe(r.dropped.length);
    expect(r.toShare).toEqual(expect.arrayContaining([IDS.otherDataSource]));
    expect(r.toShare).toEqual([...new Set(r.toShare)].sort());
    await writeReport(dir, r, { accepted: { accepted: [] } });
    const md = readFileSync(join(dir, 'report', 'report.md'), 'utf8');
    expect(md).toContain('## Bağlantıyla paylaşılacak sayfalar');
    expect(md).toContain(IDS.otherDataSource);
  });

  it('a dropped relation to a page the integration reads but the extract missed is a diff; one to a page in Notion\'s trash is not', async () => {
    const { ws } = extended();
    const outside = { live: id(0x7a0), trashed: id(0x7a1) };
    Object.assign(ws.pages.get(IDS.row2)!.properties, { Bağlı: { id: PROPS.link, type: 'relation', relation: [{ id: outside.live }, { id: outside.trashed }], has_more: false } });
    await extracted(ws);
    const m = mirror();
    const probe: Probe = async (t) => (t === outside.live ? 'live' : t === outside.trashed ? 'trashed' : 'trashed');
    const r = await run(m, probe);
    expect(r.diffs).toMatchObject([{ kind: 'value', page: IDS.row2, report: 'relation:target_missing', notion: outside.live }]);
    expect(r.toShare).toEqual([outside.live]);
    expect(r.dropped.find((d) => d.detail?.endsWith(outside.trashed))?.excused).toBe('trashed');
    // Without Notion's answer a lost target stays a difference.
    const unasked = await compare(dir, ORIGIN, KEY, { referenceTime: Date.parse(READ), fetch: serve(m) });
    expect(unasked.diffs.filter((d) => d.report === 'relation:target_missing').length).toBeGreaterThanOrEqual(2);
  });

  it('the report never contains a value or body text', async () => {
    const { ws, markers } = extended();
    await extracted(ws);
    const m = mirror();
    // Differences whose values are the marker texts.
    rowOf(m, IDS.row1).values[PROPS.note] = [{ type: 'text', text: markers[0]!.split('').reverse().join(''), styles: {} }];
    rowOf(m, IDS.row2).title = `${markers[2]}x`;
    const r = await run(m);
    expect(r.diffs.length).toBe(2);
    await writeReport(dir, r, { accepted: { accepted: [] } });
    const md = readFileSync(join(dir, 'report', 'report.md'), 'utf8');
    const json = readFileSync(join(dir, 'report', 'report.json'), 'utf8');
    for (const t of [...markers, ...markers.map((x) => x.split('').reverse().join(''))]) {
      expect(md).not.toContain(t);
      expect(json).not.toContain(t);
    }
    for (const section of ['## Özet', '## Farklar (boş olmalı)', '## Zamana bağlı formüller', '## Eşitlik kuralına duyarlı formüller', '### round', '### not/^', '### karşılaştırma', "## Notion'da kesilmiş değerler (yeniden çekilecek)", '## Bilinen desteklenmeyenler', '## Eşlenenler (bilgi)', '## Düşürülen bağlantılar', '## Kişiler', '## Dosyalar']) {
      expect(md).toContain(section);
    }
  });
});

describe('accepted.json', () => {
  const item = (what: ReportItem['what'], object = IDS.root): ReportItem => ({ kind: 'unsupported', object, what });
  const result = (unsupported: ReportItem[]): CompareResult => ({
    diffs: [], timeDependent: [], paritySensitive: [], notionTruncated: [], unsupported, dropped: [], mapped: [], people: { mapped: 0, placeholders: 0 }, counts: {},
    listed: { settle: [], closeDropped: 0, skippedFavorites: [], pending: [] }, uncompared: 0, compared: { rows: 0, values: 0, computed: 0, bodies: 0 },
    toShare: [], unknownNotes: [],
  });

  it('an unaccepted api_unavailable item fails with exit 3 and passes once accepted.json lists each item by id', async () => {
    const r = result([item('block:button'), item('block:button', IDS.child), item('view:timeline')]);
    const before = verdict(r, readAccepted(join(dir, 'accepted.json')));
    expect(before.exitCode).toBe(3);
    expect(before.problems).toEqual(['kabul edilmemiş desteklenmeyen öğe: block:button ×2', 'kabul edilmemiş desteklenmeyen öğe: view:timeline ×1']);
    writeFileSync(
      join(dir, 'accepted.json'),
      JSON.stringify({ accepted: [{ what: 'block:button', objects: [IDS.root, IDS.child], by: 'sahip', at: '2026-12-04' }, { what: 'view:timeline', objects: [IDS.root], by: 'sahip', at: '2026-12-04' }] }),
    );
    expect(verdict(r, readAccepted(join(dir, 'accepted.json')))).toMatchObject({ exitCode: 0, problems: [] });
  });

  // P8-R99 (review 8): acceptance is per item, never per key, and never covers what was not seen.
  it('acceptance names items: "all" is refused, a new item of an accepted key fails, and a detail must match when given', () => {
    writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what: 'block:button', objects: 'all', by: 'sahip', at: '2026-12-04' }] }));
    expect(() => readAccepted(join(dir, 'accepted.json'))).toThrow(/kimlik listesi/);
    writeFileSync(
      join(dir, 'accepted.json'),
      JSON.stringify({ accepted: [{ what: 'block:unsupported', objects: [IDS.root], detail: 'drive', by: 'sahip', at: '2026-12-04' }] }),
    );
    const acc = readAccepted(join(dir, 'accepted.json'));
    const drive = { ...item('block:unsupported'), detail: 'drive' };
    expect(verdict(result([drive]), acc).exitCode).toBe(0);
    expect(verdict(result([drive, { ...item('block:unsupported', IDS.child), detail: 'drive' }]), acc).problems).toEqual(['kabul edilmemiş desteklenmeyen öğe: block:unsupported ×1']);
    expect(verdict(result([{ ...drive, detail: 'ai_block' }]), acc).exitCode).toBe(3);
  });

  it('an accepted.json entry naming a dropped or mapped key is refused', () => {
    for (const what of ['relation:target_missing', 'formula:reads_dropped', 'option:id_mapped', 'no:such_key']) {
      writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: [{ what, objects: [IDS.root], by: 'sahip', at: '2026-12-04' }] }));
      expect(() => readAccepted(join(dir, 'accepted.json')), what).toThrow(/kabul edilemez|bilinmeyen anahtar/);
    }
  });

  // Review 14: a formula or rollup Notion gave no comparable value for is a gap --strict names.
  it('--strict fails on uncompared formulas', () => {
    const r = { ...result([]), uncompared: 2 };
    expect(verdict(r, { accepted: [] }).exitCode).toBe(0);
    expect(verdict(r, { accepted: [] }, true).problems).toEqual(['karşılaştırılamayan formül/toplama: 2 (--strict)']);
  });
});

// RELATED is the fixture's relation outside the extract (its targets are reported, never compared).
void RELATED;
