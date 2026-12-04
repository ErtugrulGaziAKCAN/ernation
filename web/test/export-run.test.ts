import { describe, expect, it } from 'vitest';
import type { Block } from '@ernation/shared';
import { ExportTooLarge, runExport, type ExportDeps, type ExportOptions, type ExportResult } from '../src/io/export-run';
import { ioJobRunning } from '../src/shell/leave-guard';
import { onBeforeUnload } from '../src/page/unsynced';

// The browser side of an export (Plan 6 Task 9): plan → bodies → reference visibility → files →
// database CSVs → Markdown → one file or a ZIP. The server calls are injected.

const ROOT = '11111111-1111-4111-8111-111111111111';
const SUB1 = '22222222-2222-4222-8222-222222222222';
const SUB2 = '33333333-3333-4333-8333-333333333333';
const HIDDEN = '44444444-4444-4444-8444-444444444444';
const FILE = `/api/files/${ROOT}/55555555-5555-4555-8555-555555555555`;
const BROKEN = `/api/files/${ROOT}/66666666-6666-4666-8666-666666666666`;
const ORIGIN = 'https://ernation.test';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const para = (text: string, extra: Block['content'] = []): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: { ...COLORS }, content: [{ type: 'text', text, styles: {} }, ...(extra as [])], children: [] });
const subpage = (pageId: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'subpage', props: { pageId, label }, children: [] });
const image = (url: string, name: string): Block => ({
  id: crypto.randomUUID(), type: 'image',
  props: { backgroundColor: 'default', url, name, caption: '', textAlignment: 'left', showPreview: true, previewWidth: 0, alt: '', link: '' }, children: [],
});
const mention = (id: string, label: string) => [{ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined }] as Block['content'];

type Page = { id: string; parent_id: string | null; kind: 'page' | 'database' | 'row'; title: string; body: Block[] };

/** Deps over an in-memory workspace; every call is recorded. */
function fake(pages: Page[], opts: { files?: Record<string, Uint8Array>; visible?: string[]; hold?: Promise<void> } = {}) {
  const calls: string[] = [];
  /** The export root each `pages` / `visible` call named (P6-R78). */
  const roots: string[] = [];
  const deps: ExportDeps = {
    origin: ORIGIN, tz: 'Europe/Istanbul', locale: 'tr', text: { inaccessible: 'Erişilemeyen sayfa', untitled: 'Adsız' },
    async plan(root, subpages) {
      calls.push(`plan ${subpages}`);
      await opts.hold;
      // Rows come through their database's CSV, and the pages under rows through planRows: never in the plan.
      const rowIds = new Set(pages.filter((p) => p.kind === 'row').map((p) => p.id));
      const out = (subpages ? pages : pages.filter((p) => p.id === root)).filter((p) => p.kind !== 'row' && !(p.parent_id && rowIds.has(p.parent_id)));
      return out.map(({ id, parent_id, kind, title }) => ({ id, parent_id, kind, title, icon: null }));
    },
    async pages(ids, root) {
      calls.push(`pages ${ids.length}`);
      roots.push(`pages ${root}`);
      return { pages: pages.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, title: p.title, content: p.body })), next: null };
    },
    async planRows(rows) {
      calls.push(`planRows ${rows.length}`);
      return pages.filter((p) => p.parent_id !== null && rows.includes(p.parent_id)).map(({ id, parent_id, kind, title }) => ({ id, parent_id, kind, title, icon: null }));
    },
    async visible(ids, root) {
      calls.push(`visible ${ids.length}`);
      roots.push(`visible ${root}`);
      return ids.filter((id) => (opts.visible ?? []).includes(id));
    },
    async csv() {
      throw new Error('no database here');
    },
    async file(url) {
      calls.push(`file ${url}`);
      const data = opts.files?.[url];
      if (!data) throw new Error('404');
      return data;
    },
  };
  return { deps, calls, roots };
}

const ALL: ExportOptions = { subpages: true, folders: true, files: true, db_scope: 'all', row_bodies: false };

async function drain(gen: AsyncGenerator<{ done: number; total: number }, ExportResult>) {
  const steps: { done: number; total: number }[] = [];
  for (;;) {
    const r = await gen.next();
    if (r.done) return { result: r.value, steps };
    steps.push(r.value);
  }
}

/** The entries of a store-only ZIP blob. */
async function unzip(blob: Blob): Promise<Map<string, string>> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(buf.buffer);
  const out = new Map<string, string>();
  let at = 0;
  while (v.getUint32(at, true) === 0x04034b50) {
    const size = v.getUint32(at + 18, true);
    const nameLen = v.getUint16(at + 26, true);
    const extra = v.getUint16(at + 28, true);
    const name = new TextDecoder().decode(buf.subarray(at + 30, at + 30 + nameLen));
    const start = at + 30 + nameLen + extra;
    out.set(name, new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf.subarray(start, start + size)));
    at = start + size;
  }
  return out;
}

describe('runExport', () => {
  it('a page with 2 sub-pages and an image gives a ZIP with 3 .md files and the image', async () => {
    const { deps } = fake(
      [
        { id: ROOT, parent_id: null, kind: 'page', title: 'Proje', body: [para('Giriş'), subpage(SUB1, 'Notlar'), subpage(SUB2, 'Plan'), image(FILE, 'foto.png')] },
        { id: SUB1, parent_id: ROOT, kind: 'page', title: 'Notlar', body: [para('Bkz. ', mention(ROOT, 'Proje'))] },
        { id: SUB2, parent_id: ROOT, kind: 'page', title: 'Plan', body: [para('Gizli: ', mention(HIDDEN, 'Maaşlar'))] },
      ],
      { files: { [FILE]: new Uint8Array([1, 2, 3]) } },
    );
    const { result, steps } = await drain(runExport({ page: ROOT }, ALL, deps));
    expect(result.name).toBe('Proje.zip');
    expect(result.problems).toEqual([]);
    expect(steps.at(-1)!.done).toBe(steps.at(-1)!.total);
    const files = await unzip(result.blob);
    expect([...files.keys()].sort()).toEqual(['Proje.md', 'Proje/Notlar.md', 'Proje/Plan.md', 'Proje/foto.png']);
    expect(files.get('Proje.md')).toContain('[Notlar](Proje/Notlar.md)');
    expect(files.get('Proje.md')).toContain('src="Proje/foto.png"');
    expect(files.get('Proje/Notlar.md')).toContain('[Proje](../Proje.md)');
    expect(files.get('Proje/Plan.md')).toContain('Erişilemeyen sayfa');
    expect(files.get('Proje/Plan.md')).not.toContain('Maaşlar');
  });

  it('bodies and visibility are asked with the export root, so the server applies template content and the guest rule as /plan does (P6-R78)', async () => {
    const { deps, roots } = fake([
      { id: ROOT, parent_id: null, kind: 'page', title: 'Kök', body: [para('Bkz. ', mention(HIDDEN, 'Başka'))] },
    ]);
    await drain(runExport({ page: ROOT }, ALL, deps));
    expect(roots).toEqual([`pages ${ROOT}`, `visible ${ROOT}`]);
  });

  it('one page without files gives a single .md', async () => {
    const { deps, calls } = fake([{ id: ROOT, parent_id: null, kind: 'page', title: 'Tek: sayfa?', body: [para('Merhaba')] }]);
    const { result } = await drain(runExport({ page: ROOT }, { ...ALL, subpages: false }, deps));
    expect(result.name).toBe('Tek sayfa.md');
    expect(result.blob.type).toContain('text/markdown');
    expect(await result.blob.text()).toBe('# Tek: sayfa?\n\nMerhaba\n');
    expect(calls).toEqual(['plan false', 'pages 1']);
  });

  it('a failing file is skipped and listed', async () => {
    const { deps } = fake(
      [{ id: ROOT, parent_id: null, kind: 'page', title: 'Sayfa', body: [image(FILE, 'iyi.png'), image(BROKEN, 'bozuk.png')] }],
      { files: { [FILE]: new Uint8Array([9]) } },
    );
    const { result } = await drain(runExport({ page: ROOT }, ALL, deps));
    expect(result.problems).toEqual(['bozuk.png']);
    const files = await unzip(result.blob);
    expect([...files.keys()].sort()).toEqual(['Sayfa.md', 'Sayfa/iyi.png']);
    // The file not read keeps its address.
    expect(files.get('Sayfa.md')).toContain(`src="${ORIGIN}${BROKEN}"`);
  });

  it('a database from its view: DB.csv (BOM, header once) and DB/<row>.md for rows with a body', async () => {
    const DB = '77777777-7777-4777-8777-777777777777';
    const R1 = '88888888-8888-4888-8888-888888888888';
    const R2 = '99999999-9999-4999-8999-999999999999';
    const csvCalls: unknown[] = [];
    const { deps } = fake([
      { id: DB, parent_id: null, kind: 'database', title: 'Görevler', body: [] },
      { id: R1, parent_id: DB, kind: 'row', title: 'Satır 1', body: [para('Satırın notu')] },
    ]);
    deps.csv = async (_db, body) => {
      csvCalls.push(body);
      return body.cursor
        ? { header: null, csv: 'Satır 2\r\n', rows: [{ id: R2, title: 'Satır 2', has_body: false, has_pages: false }], next_cursor: null }
        : { header: ['Ad'], csv: 'Satır 1\r\n', rows: [{ id: R1, title: 'Satır 1', has_body: true, has_pages: false }], next_cursor: 'c1' };
    };
    const { result } = await drain(runExport({ database: DB, view: 'v1' }, { ...ALL, db_scope: 'view', row_bodies: true, subpages: false }, deps));
    expect(csvCalls).toEqual([{ view: 'v1', tz: 'Europe/Istanbul', locale: 'tr' }, { view: 'v1', cursor: 'c1', tz: 'Europe/Istanbul', locale: 'tr' }]);
    const files = await unzip(result.blob);
    expect([...files.keys()].sort()).toEqual(['Görevler.csv', 'Görevler/Satır 1.md']);
    expect(files.get('Görevler.csv')).toBe('\uFEFFAd\r\nSatır 1\r\nSatır 2\r\n');
    // Only the CSV: one file.
    const one = await drain(runExport({ database: DB }, { ...ALL, row_bodies: false }, deps));
    expect(one.result.name).toBe('Görevler.csv');
    expect(one.result.blob.type).toContain('text/csv');
  });

  it('pages under rows come from the rows the CSV flags; a database past the cap stops before any body is read (review I2)', async () => {
    const DB = '77777777-7777-4777-8777-777777777777';
    const R1 = '88888888-8888-4888-8888-888888888888';
    const NOTE = '99999999-9999-4999-8999-999999999999';
    const { deps, calls } = fake([
      { id: DB, parent_id: null, kind: 'database', title: 'Görevler', body: [] },
      { id: R1, parent_id: DB, kind: 'row', title: 'Satır 1', body: [] },
      { id: NOTE, parent_id: R1, kind: 'page', title: 'Not', body: [para('Satırın notu')] },
    ]);
    deps.csv = async () => ({ header: ['Ad'], csv: 'Satır 1\r\n', rows: [{ id: R1, title: 'Satır 1', has_body: false, has_pages: true }], next_cursor: null });
    const { result } = await drain(runExport({ database: DB }, { ...ALL, row_bodies: true }, deps));
    expect(calls).toContain('planRows 1');
    const files = await unzip(result.blob);
    expect([...files.keys()].sort()).toEqual(['Görevler.csv', 'Görevler/Satır 1.md', 'Görevler/Satır 1/Not.md']);
    expect(files.get('Görevler/Satır 1.md')).toBe('# Satır 1\n\n');

    // 5,001 rows with bodies: refused after the CSV call, before a body or a plan of rows is read.
    const big = fake([{ id: DB, parent_id: null, kind: 'database', title: 'Görevler', body: [] }]);
    big.deps.csv = async () => ({
      header: ['Ad'], csv: '', next_cursor: null,
      rows: Array.from({ length: 5001 }, (_, i) => ({ id: `r${i}`, title: `Satır ${i}`, has_body: true, has_pages: false })),
    });
    await expect(drain(runExport({ database: DB }, { ...ALL, row_bodies: true }, big.deps))).rejects.toBeInstanceOf(ExportTooLarge);
    expect(big.calls).toEqual(['plan true']);
    expect(ioJobRunning()).toBe(false);
    // Without row contents the same database is one CSV.
    expect((await drain(runExport({ database: DB }, { ...ALL, row_bodies: false }, big.deps))).result.name).toBe('Görevler.csv');
  });

  it('a database whose rows changed meanwhile starts again; after 3 restarts it reads on (review M7)', async () => {
    const DB = '77777777-7777-4777-8777-777777777777';
    const { deps } = fake([{ id: DB, parent_id: null, kind: 'database', title: 'Görevler', body: [] }]);
    const bodies: unknown[] = [];
    deps.csv = async (_db, body) => {
      bodies.push(body);
      if (!body.cursor) return { header: ['Ad'], csv: 'A\r\n', rows: [], next_cursor: 'c' };
      if (!body.stale_ok) return { header: ['Ad'], csv: 'A2\r\n', rows: [], next_cursor: 'c', restarted: true };
      return { header: null, csv: 'B\r\n', rows: [], next_cursor: null };
    };
    const { result } = await drain(runExport({ database: DB }, ALL, deps));
    expect(bodies.filter((b) => (b as { stale_ok?: boolean }).stale_ok)).toHaveLength(1);
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(await result.blob.arrayBuffer())).toBe('\uFEFFAd\r\nA2\r\nB\r\n');
  });

  it('a file shown on two pages is fetched and stored once; only an exact own file address is fetched (review M4, M5)', async () => {
    const odd = '/api/files/../../api/users';
    const { deps, calls } = fake(
      [
        { id: ROOT, parent_id: null, kind: 'page', title: 'Ana *sayfa*', body: [image(FILE, 'foto.png'), image(odd, 'garip.png'), subpage(SUB1, 'Alt')] },
        { id: SUB1, parent_id: ROOT, kind: 'page', title: 'Alt', body: [image(FILE, 'foto.png')] },
      ],
      { files: { [FILE]: new Uint8Array([7]) } },
    );
    const { result } = await drain(runExport({ page: ROOT }, ALL, deps));
    expect(calls.filter((c) => c.startsWith('file'))).toEqual([`file ${FILE}`]);
    const files = await unzip(result.blob);
    expect([...files.keys()].sort()).toEqual(['Ana sayfa.md', 'Ana sayfa/Alt.md', 'Ana sayfa/foto.png']);
    expect(files.get('Ana sayfa/Alt.md')).toContain('src="foto.png"');
    // The title heading is escaped (review M2).
    expect(files.get('Ana sayfa.md')!.startsWith('# Ana \\*sayfa\\*\n')).toBe(true);
    expect(files.get('Ana sayfa.md')).toContain(`src="${ORIGIN}${odd}"`);
  });

  it('deep folders keep every path within 240 characters (review M3)', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`);
    const { deps } = fake(ids.map((id, i) => ({ id, parent_id: i === 0 ? null : ids[i - 1]!, kind: 'page' as const, title: `${i} ${'uzun başlık '.repeat(10)}`, body: [para('x')] })));
    const files = await unzip((await drain(runExport({ page: ids[0]! }, ALL, deps))).result.blob);
    expect(files.size).toBe(8);
    for (const path of files.keys()) expect(path.length).toBeLessThanOrEqual(240);
  });

  it('a database inside a page under a row gets its own CSV with its rows (review N1)', async () => {
    const DB = '77777777-7777-4777-8777-777777777777';
    const R1 = '88888888-8888-4888-8888-888888888888';
    const NOTE = '99999999-9999-4999-8999-999999999999';
    const INNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const { deps, calls } = fake([
      { id: DB, parent_id: null, kind: 'database', title: 'Görevler', body: [] },
      { id: R1, parent_id: DB, kind: 'row', title: 'Satır 1', body: [] },
      { id: NOTE, parent_id: R1, kind: 'page', title: 'Not', body: [para('Satırın notu')] },
      { id: INNER, parent_id: NOTE, kind: 'database', title: 'İç tablo', body: [] },
    ]);
    // The plan from rows lists the inner database (it does not walk into it).
    deps.planRows = async (rows) => (calls.push(`planRows ${rows.join(',')}`), rows.includes(R1) ? [
      { id: NOTE, parent_id: R1, kind: 'page', title: 'Not', icon: null },
      { id: INNER, parent_id: NOTE, kind: 'database', title: 'İç tablo', icon: null },
    ] : []);
    deps.csv = async (db) =>
      db === DB
        ? { header: ['Ad'], csv: 'Satır 1\r\n', rows: [{ id: R1, title: 'Satır 1', has_body: false, has_pages: true }], next_cursor: null }
        : { header: ['Ad'], csv: 'İç 1\r\nİç 2\r\n', rows: [{ id: 'i1', title: 'İç 1', has_body: false, has_pages: false }, { id: 'i2', title: 'İç 2', has_body: false, has_pages: false }], next_cursor: null };
    const files = await unzip((await drain(runExport({ database: DB }, { ...ALL, row_bodies: true }, deps))).result.blob);
    expect(files.get('Görevler/Satır 1/Not/İç tablo.csv')).toBe('\uFEFFAd\r\nİç 1\r\nİç 2\r\n');
    expect(files.get('Görevler/Satır 1/Not.md')).toBeDefined();
    expect(calls.filter((c) => c.startsWith('planRows'))).toEqual([`planRows ${R1}`]);

    // The cap holds across rounds: the inner database's 5,000 row files go past it.
    deps.csv = async (db) =>
      db === DB
        ? { header: ['Ad'], csv: '', rows: [{ id: R1, title: 'Satır 1', has_body: false, has_pages: true }], next_cursor: null }
        : { header: ['Ad'], csv: '', next_cursor: null, rows: Array.from({ length: 5000 }, (_, i) => ({ id: `x${i}`, title: `İç ${i}`, has_body: true, has_pages: false })) };
    await expect(drain(runExport({ database: DB }, { ...ALL, row_bodies: true }, deps))).rejects.toBeInstanceOf(ExportTooLarge);
    expect(ioJobRunning()).toBe(false);
  });

  it('a file in a deep folder keeps its path within 240 characters (review O1)', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`);
    const deepFile = `/api/files/${ids[7]}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`;
    const { deps } = fake(
      ids.map((id, i) => ({
        id, parent_id: i === 0 ? null : ids[i - 1]!, kind: 'page' as const, title: `${i} ${'uzun başlık '.repeat(10)}`,
        body: i === 7 ? [image(deepFile, `${'çok uzun dosya adı '.repeat(8)}.png`)] : [para('x')],
      })),
      { files: { [deepFile]: new Uint8Array([1]) } },
    );
    const { result } = await drain(runExport({ page: ids[0]! }, ALL, deps));
    expect(result.problems).toEqual([]);
    const files = await unzip(result.blob);
    const png = [...files.keys()].filter((k) => k.endsWith('.png'));
    expect(png).toHaveLength(1);
    for (const path of files.keys()) expect(path.length).toBeLessThanOrEqual(240);
  });

  it('a running export holds the leave guard; it is released at the end and on cancel', async () => {
    const pages: Page[] = [{ id: ROOT, parent_id: null, kind: 'page', title: 'Sayfa', body: [para('x')] }];
    const beforeUnload = () => {
      let asked = false;
      onBeforeUnload({ preventDefault: () => (asked = true), returnValue: undefined } as unknown as BeforeUnloadEvent);
      return asked;
    };
    expect(ioJobRunning()).toBe(false);
    const done = await drain(runExport({ page: ROOT }, ALL, fake(pages).deps));
    expect(done.result.name).toBe('Sayfa.md');
    expect(ioJobRunning()).toBe(false);

    // Cancelled while waiting for the server: the guard is held, then released.
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const ctrl = new AbortController();
    const { deps } = fake(pages, { hold });
    const gen = runExport({ page: ROOT }, ALL, { ...deps, signal: ctrl.signal });
    const first = gen.next();
    await Promise.resolve();
    expect(ioJobRunning()).toBe(true);
    expect(beforeUnload()).toBe(true);
    ctrl.abort();
    release();
    await expect(first).rejects.toThrow();
    expect(ioJobRunning()).toBe(false);
    expect(beforeUnload()).toBe(false);

    // Stopped between steps (the dialog's "İptal" returns the generator).
    const gen2 = runExport({ page: ROOT }, ALL, fake(pages).deps);
    await gen2.next();
    expect(ioJobRunning()).toBe(true);
    await gen2.return(undefined as never);
    expect(ioJobRunning()).toBe(false);
  });
});
