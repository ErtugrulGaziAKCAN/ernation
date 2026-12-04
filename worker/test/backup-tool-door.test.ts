import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { b64url, bootstrapOwner, createTeamspace, insertPage, ORIGIN, sha256Hex } from './helpers';

// Plan 9 Task 4 against the real door: the backup tool's own reader (tools/backup/src/dump.ts and
// target.ts) walks the migrated local D1 through `worker.fetch`, so the tool and Task 1's door are
// proved to agree on windows, cursors, `$big` pieces, ids and the by-id re-asks. The tool's modules
// are Node code (node:fs, node:crypto), which workerd runs under nodejs_compat; they are imported by a
// computed path so this workspace's typecheck (Workers types, no @types/node) does not compile them,
// and are typed here by the small part this test uses.

type Cell = null | number | string | { $b: string } | { $big: number; t: 't' | 'b' };
type CatalogTable = { name: string; kind: string; columns: string[]; alias: string | null; key: string[] | null };
type TargetLike = { requests: number; catalog(): Promise<{ tables: CatalogTable[] }> };
type ToolTarget = { Target: new (origin: string, key: string, fetchFn: typeof fetch) => TargetLike };
type ToolDump = {
  dumpTable(t: TargetLike, table: CatalogTable, file: string): Promise<{ rows: number; plain_sha256: string }>;
  dumpIds(t: TargetLike, table: CatalogTable, file: string): Promise<{ items: [string, number, number][]; sha256: string }>;
  fetchById(t: TargetLike, table: CatalogTable, ids: string[], onRow: (row: Cell[]) => Promise<void>): Promise<void>;
};

const tool = <T,>(name: string) => import(/* @vite-ignore */ new URL(`../../tools/backup/src/${name}.ts`, import.meta.url).pathname) as Promise<T>;

const KEY = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
let target: TargetLike;
let tables: CatalogTable[];
let dump: ToolDump;
const table = (name: string) => tables.find((t) => t.name === name)!;
let requests: string[] = [];

/** The Worker as the tool's fetch, with the door configured for KEY. */
const viaWorker = (hash: string): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, { ...env, BACKUP_KEY_SHA256: hash } as never, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }) as typeof fetch;

function randomBytes(n: number) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();

const snapshots = new Map<string, Uint8Array>();

beforeAll(async () => {
  const owner = await bootstrapOwner('owner@backup-tool.test');
  const space = await createTeamspace(owner, 'Yedek aracı', 'open');
  const page = await insertPage({ title: 'Geçmiş', createdBy: owner.id, teamspace: space });
  await env.DB.prepare('UPDATE pages SET content_md = ? WHERE id = ?').bind('Uzun çalışma ğüş '.repeat(40_000), page).run();
  // 12 history rows of 150 KB (300 KB of hex: a by-id window holds 4) and one of 700 KB ({$big}).
  for (let i = 0; i < 13; i++) {
    const id = crypto.randomUUID();
    const snap = randomBytes(i === 12 ? 700_000 : 150_000);
    snapshots.set(id, snap);
    await env.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, '[]', 'auto', ?4, ?5)`)
      .bind(id, page, 1_000 + i, snap, snap.byteLength)
      .run();
  }
  const { Target } = await tool<ToolTarget>('target');
  dump = await tool<ToolDump>('dump');
  target = new Target(ORIGIN, KEY, viaWorker(await sha256Hex(KEY)));
  tables = (await target.catalog()).tables;
});

describe('the backup tool against the real door', () => {
  it('dumps pages with a $big body resolved through pieces, the same bytes twice', async () => {
    requests = [];
    const pages = table('pages');
    const a = await dump.dumpTable(target, pages, '/tmp/pages-a.ndjson');
    const b = await dump.dumpTable(target, pages, '/tmp/pages-b.ndjson');
    expect(a).toEqual(b);
    const fs = await import('node:fs/promises');
    const lines = (await fs.readFile('/tmp/pages-a.ndjson', 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Cell[]);
    expect(lines).toHaveLength(a.rows);
    const rids = (await env.DB.prepare('SELECT rid FROM pages ORDER BY rid').all<{ rid: number }>()).results.map((r) => r.rid);
    expect(lines.map((r) => r[0])).toEqual(rids);
    const body = lines.map((r) => r[pages.columns.indexOf('content_md')]).find((c) => typeof c === 'string' && c.length > 400_000);
    expect(body).toBe('Uzun çalışma ğüş '.repeat(40_000));
    expect(requests.some((r) => r.startsWith('GET /api/backup/cell/pages/content_md'))).toBe(true);
  });

  it('walks history ids and reads every item by id once through byte-cut windows, blobs in uppercase hex', async () => {
    const history = table('history');
    const { items } = await dump.dumpIds(target, history, '/tmp/history.ids');
    expect(items.map((i) => i[0])).toEqual([...snapshots.keys()].sort());
    requests = [];
    const got: Cell[][] = [];
    await dump.fetchById(target, history, items.map((i) => i[0]), async (row) => void got.push(row));
    const idAt = history.columns.indexOf('id');
    const snapAt = history.columns.indexOf('snapshot');
    expect(got.map((r) => r[idAt])).toEqual([...snapshots.keys()].sort());
    for (const r of got) expect(r[snapAt]).toEqual({ $b: hex(snapshots.get(r[idAt] as string)!) });
    // The 13 ids took several by-id answers (4 snapshots of 300 KB hex fill a window: at least 3, the first
    // ones cut by bytes and asked again for the rest), and the 700 KB one its pieces.
    expect(requests.filter((r) => r === 'POST /api/backup/rows/history/by-id').length).toBeGreaterThanOrEqual(3);
    expect(requests.filter((r) => r.startsWith('GET /api/backup/cell/history/snapshot')).length).toBeGreaterThanOrEqual(2);
  });
});
