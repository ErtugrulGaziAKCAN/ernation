import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blocksToSearchText, notionChildren, toNotionBlock, type Block, type BlockCtx, type Computed } from '@ernation/shared';
import { expect } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config';
import { extract } from '../src/extract/walk';
import { INVENTORY_FILE, readInventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import { FileResolver, fileKeys, filePage, swapFiles } from '../src/load/files';
import { buildRecords, type LoadRecord } from '../src/load/plan';
import { ReportSink } from '../src/report-keys';
import { compare, type CompareResult, type Probe } from '../src/verify/compare';
import { fakeNotion } from './fake-notion';
import { id, IDS, inventory, PROP, text, workspace, type FakeWorkspace } from './fixtures/workspace';

// Plan 8 Task 11: the verify report. The invented workspace (fixtures/workspace.ts) is extracted by
// Task 7's walk over the in-memory Notion; "ErNation" is a mirror built from the records the load
// would send (what an ErNation that applied them faithfully holds), served as the import key's
// read-backs (manifest, values). Each test changes the mirror or the workspace in one way.
// Nothing here reaches a network, the Keychain, Notion or a real ErNation.


// The verify tests' fixture (Plan 8 Task 11), shared by verify.test.ts and verify-raw.test.ts: the
// invented workspace extracted into `dir` (setDir), a faithful ErNation mirror of the records the load
// would send, and the import key's read-backs over it.

export const RUNS = join(import.meta.dirname, '..', '.runs');
export const ORIGIN = 'http://localhost:8799';
export const KEY = 'eri_verify-test-key';
export const ERN = { ayse: id(0xa001), bora: id(0xa002) };
export const OPT = { a: id(0xc001), b: id(0xc002), open: id(0xc003) };
export const PROPS = { uid: 'No', tags: 'Et', state: 'Dr', now: 'Sm', round: 'Yv', link: 'Bg', linkCount: 'Bs', note: 'Nt' } as const;
/** The extract's clock (the read time of every object). */
export const READ = '2026-11-26T09:00:00.000Z';
/** now() as Notion computed it at the read: the read minute, Istanbul time. */
export const AT_READ = { start: '2026-11-26T12:00:00.000+03:00', end: null, time_zone: null };


let dir = '';
/** The run folder the helpers read and write. */
export const setDir = (d: string) => {
  dir = d;
};

/** A comment sweep that finished under the current freeze (what `migrate freeze` then `delta --comments-sweep` leave): verify fails without one. */
export function sweepDone(runDirectory: string = dir, freezeId = 'freeze-test'): void {
  mkdirSync(join(runDirectory, 'map'), { recursive: true });
  writeFileSync(join(runDirectory, 'map', 'freeze.json'), JSON.stringify({ started: READ, id: freezeId }));
  writeFileSync(join(runDirectory, 'map', 'comments-sweep.json'), JSON.stringify({ started: READ, done: true, freeze: freezeId }));
}

export const token = (prop: string) => `{{notion:block_property:${prop}:${IDS.dataSource}:x}}`;
/** Random text no report may hold. */
export const marker = () => `İÇERİK-${randomBytes(6).toString('hex')}`;

/** The fixture with every property type verify reads, and marker text in the rows. */
export function extended(ws: FakeWorkspace = workspace()): { ws: FakeWorkspace; markers: string[] } {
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

export async function extracted(ws: FakeWorkspace): Promise<void> {
  const fake = fakeNotion(ws);
  const inv = inventory();
  writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
  const ledger = await Ledger.open(dir);
  await fake.drive(extract({ client: fake.client(), ledger, dir, inventory: inv, config: structuredClone(DEFAULT_CONFIG), fetchFile: fake.fetchFile, fileHosts: ['notion.test'], now: () => new Date(READ) }));
  // The people map the load wrote (map/users.json).
  writeFileSync(join(dir, 'map', 'users.json'), JSON.stringify({ [IDS.ayse]: { user_id: ERN.ayse, status: 'active' }, [IDS.bora]: { user_id: ERN.bora, status: 'placeholder' } }));
}

export type Item = { source_id: string; kind: string; hash: string; content_chars: number | null; threads: number | null; comments: number | null; files: number | null; bytes: number | null; views: number | null; target_id: string };
export type Row = {
  id: string; title: string; values: Record<string, unknown>; computed: Record<string, Computed>; unique_num: number | null; created_by: string; created_at: number;
  edited_by: string; edited_at: number; content_chars: number; trashed: boolean;
};
export type Mirror = { items: Map<string, Item>; rows: Map<string, Row[]>; at: Map<string, Record<string, Computed>>; atAsked: number[]; notion: Map<string, Record<string, unknown>> };

/** Notion's formula value as ErNation's computed value. */
export function computedOf(v: { type: string; [k: string]: unknown } | undefined): Computed {
  const f = v?.[v.type] as { type: string; number?: number; string?: string; boolean?: boolean; date?: { start: string } } | undefined;
  if (!f) return { t: 'empty' };
  if (f.type === 'number') return typeof f.number === 'number' ? { t: 'number', v: f.number } : { t: 'empty' };
  if (f.type === 'string') return f.string ? { t: 'text', v: f.string } : { t: 'empty' };
  if (f.type === 'boolean') return { t: 'boolean', v: f.boolean === true };
  if (f.type === 'date' && f.date) return { t: 'date', v: { start: '2026-11-26T12:00', end: null, tz: 'Europe/Istanbul' } };
  return { t: 'empty' };
}

/** What a faithful ErNation holds after loading the records. */
export function mirror(): Mirror {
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
  // POST /api/import/notion as the server answers it: Plan 7's /v1 renderer over each body.
  const notion = new Map<string, Record<string, unknown>>();
  const refs = new Map<string, { title: string; kind: string; has_body: boolean }>();
  for (const r of byId.values()) {
    if (r.kind === 'page' || r.kind === 'row') refs.set(r.id, { title: r.title, kind: r.kind, has_body: ((r.content ?? []) as Block[]).length > 0 });
    if (r.kind === 'database') refs.set(r.id, { title: r.title, kind: 'database', has_body: false });
  }
  const threadsOf = new Map<string, { thread: string; block: string | null; author: string; text: string }[]>();
  for (const r of sent) {
    if (r.kind !== 'thread') continue;
    const block = r.anchor.kind === 'block' ? r.anchor.block : null;
    for (const c of r.comments) threadsOf.set(r.page, [...(threadsOf.get(r.page) ?? []), { thread: r.id, block, author: c.author, text: blocksToSearchText(c.body as Block[]) }]);
  }
  const schemaOf = new Map<string, unknown>();
  for (const r of sent) {
    if (r.kind === 'database' && !schemaOf.has(r.id)) schemaOf.set(r.id, r.schema);
    if (r.kind === 'schemas') for (const x of r.schemas) schemaOf.set(x.db, x.schema);
  }
  for (const r of byId.values()) {
    if (r.kind !== 'page' && r.kind !== 'database' && r.kind !== 'row') continue;
    const times = { created_at: r.created_at, edited_at: r.edited_at, created_by: r.created_by, edited_by: r.edited_by };
    const ctx: BlockCtx = {
      origin: ORIGIN, now: Date.now(), tz: 'Europe/Istanbul', lang: 'en', dataSourceOf: (x) => x, visible: (x) => x === r.id || refs.has(x), ref: (x) => refs.get(x) ?? null, pageId: r.id, times,
    };
    const tree = (list: Block[], parentId: string | null): Record<string, unknown>[] =>
      list.map((b) => {
        const nb = toNotionBlock(b, { ...ctx, parentId }) as Record<string, unknown>;
        if (nb.has_children && nb.id === b.id) nb.children = b.type === 'table' ? notionChildren(b, { ...ctx, parentId }) : tree(b.children ?? [], b.id);
        return nb;
      });
    const parent = r.kind === 'row' ? { kind: 'database', id: r.db } : r.parent.kind === 'private' ? { kind: 'private', id: r.parent.owner } : { kind: r.parent.kind, id: r.parent.id };
    notion.set(r.id, {
      source_id: r.id, id: r.id, kind: r.kind, title: r.title, parent,
      ...(r.kind === 'database' ? { schema: schemaOf.get(r.id) } : { blocks: tree((r.content ?? []) as Block[], null) }),
      comments: threadsOf.get(r.id) ?? [],
    });
  }
  return { items, rows, at: new Map(), atAsked: [], notion };
}

/** The import key's read-backs over the mirror. */
export function serve(m: Mirror): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/import/manifest') return json({ items: [...m.items.values()], next: null });
    if (url.pathname === '/api/import/notion') {
      const ids = (JSON.parse(String(init?.body ?? '{}')) as { ids: string[] }).ids;
      if (ids.some((x) => !m.notion.has(x))) return new Response(JSON.stringify({ code: 'page_not_found' }), { status: 404 });
      return json({ items: ids.map((x) => m.notion.get(x)) });
    }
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
export const trashed: Probe = async () => 'trashed';
/**
 * compare over the mirror. The fixture's relation into a data source outside the extract (PROP.related)
 * is a dropped property, a difference verify always reports (P8-R103; pinned by its own test): the
 * other tests look past it.
 */
export const runAll = (m: Mirror, probe: Probe = trashed) => compare(dir, ORIGIN, KEY, { referenceTime: Date.parse(READ), fetch: serve(m), probe });
export const run = async (m: Mirror, probe: Probe = trashed) => {
  const r = await runAll(m, probe);
  return { ...r, diffs: r.diffs.filter((d) => !(d.kind === 'missing' && d.property === PROP.related)) };
};
export const rowOf = (m: Mirror, rid: string) => m.rows.get(IDS.database)!.find((r) => r.id === rid)!;
export const kinds = (r: CompareResult) => r.diffs.map((d) => d.kind).sort();

