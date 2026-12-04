import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '@ernation/shared';
import { setLocale } from '../src/i18n';
import { runWorkspaceExport, type WorkspaceExportDeps, type WorkspaceExportResult } from '../src/io/workspace-export';
import { ioJobRunning } from '../src/shell/leave-guard';

// The whole-workspace export in the browser (Plan 9 Task 7, P9-R76): the owner's plan through
// POST /api/export/workspace/plan, then Plan 6's routes unchanged (bodies through /api/export/pages,
// references through /api/export/visible, CSVs through /api/databases/:id/export with every row,
// files through /api/files), packed into ZIP parts of ≤ 480 MB planned bytes that share one root
// folder. The server is a fetch stub over an in-memory workspace; every request is recorded.

const MB = 1024 * 1024;
const OWNER = '00000000-0000-4000-8000-0000000000aa';
const URUN = '00000000-0000-4000-8000-0000000000b1';
const PAZ = '00000000-0000-4000-8000-0000000000b2';
const A = '10000000-0000-4000-8000-000000000001';
const A1 = '10000000-0000-4000-8000-000000000002';
const B = '10000000-0000-4000-8000-000000000003';
const P = '10000000-0000-4000-8000-000000000004';
const DB = '10000000-0000-4000-8000-000000000005';
const R1 = '10000000-0000-4000-8000-000000000006';
const R2 = '10000000-0000-4000-8000-000000000007';
const SHARED = '10000000-0000-4000-8000-000000000008';
const R3 = '10000000-0000-4000-8000-00000000000c';
const HIDDEN = '90000000-0000-4000-8000-000000000009';
const FILE_A = `/api/files/${A}/f0000000-0000-4000-8000-00000000000a`;
const BROKEN = `/api/files/${A}/f0000000-0000-4000-8000-00000000000b`;
const NOW = new Date(2026, 11, 4, 10, 30);

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const para = (text: string, extra: Block['content'] = []): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: { ...COLORS }, content: [{ type: 'text', text, styles: {} }, ...(extra as [])], children: [] });
const image = (url: string, name: string): Block => ({
  id: crypto.randomUUID(), type: 'image',
  props: { backgroundColor: 'default', url, name, caption: '', textAlignment: 'left', showPreview: true, previewWidth: 0, alt: '', link: '' }, children: [],
});
const mention = (id: string, label: string) => [{ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined }] as Block['content'];

type FakePage = {
  id: string;
  parent_id: string | null;
  kind: 'page' | 'database' | 'row';
  title: string;
  space_id: string | null;
  bytes: number;
  file_bytes?: number;
  files?: number;
  has_body?: boolean;
  body?: Block[];
  /** A row's GET /api/pages/:id/properties answer (a row whose database the owner cannot open). */
  props?: { schema: { properties: unknown[] }; values: Record<string, unknown>; titles?: Record<string, string>; people?: Record<string, string> };
};
type Space = { id: string; kind: 'teamspace' | 'private'; name: string; archived: boolean };

const SPACES: Space[] = [
  { id: OWNER, kind: 'private', name: '', archived: false },
  { id: URUN, kind: 'teamspace', name: 'Ürün', archived: false },
  { id: PAZ, kind: 'teamspace', name: 'Pazarlama', archived: false },
];

type ServerOpts = {
  files?: Record<string, Uint8Array>;
  visible?: string[];
  planPage?: number;
  /** A status to answer instead, by call ("METHOD path") and its attempt number (1, 2, …). */
  fail?: (call: string, attempt: number, body: Record<string, unknown>) => number | null;
};

/** A fetch stub answering the export routes from `pages`; `calls` records "METHOD path". */
function server(pages: FakePage[], opts: ServerOpts = {}) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const attempts = new Map<string, number>();
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  const sorted = [...pages].sort((a, b) => (a.id < b.id ? -1 : 1));
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const call = `${method} ${url.split('?')[0]}`;
    calls.push(call);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    bodies.push(body);
    const key = `${call} ${JSON.stringify(body)}`;
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    const failed = opts.fail?.(call, attempt, body);
    if (failed) return json({ error: 'x', code: 'unexpected' }, failed);
    if (url === '/api/export/workspace/plan') {
      const cursor = (body.cursor as string | undefined) ?? '';
      const size = opts.planPage ?? 2000;
      const rest = sorted.filter((p) => p.id > cursor);
      const listed = rest.slice(0, size);
      return json({
        ...(cursor ? {} : { spaces: SPACES }),
        pages: listed.map(({ id, parent_id, kind, title, space_id, bytes, file_bytes, files, has_body }) => ({
          id, parent_id, kind, title, icon: null, space_id, bytes, file_bytes: file_bytes ?? 0, files: files ?? 0, has_body: kind === 'row' ? (has_body ?? false) : null,
        })),
        next: rest.length > size ? listed[listed.length - 1]!.id : null,
      });
    }
    if (url === '/api/export/pages') {
      const ids = body.ids as string[];
      expect(ids.length).toBeLessThanOrEqual(50);
      return json({ pages: sorted.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, title: p.title, content: p.body ?? [] })), next: null });
    }
    if (url === '/api/export/visible') {
      return json({ visible: (body.ids as string[]).filter((id) => (opts.visible ?? []).includes(id)) });
    }
    const db = /^\/api\/databases\/([^/]+)\/export$/.exec(url);
    if (db) {
      const rows = pages.filter((p) => p.parent_id === db[1] && p.kind === 'row');
      return json({ header: ['Ad'], csv: rows.map((r) => `${r.title}\r\n`).join(''), rows: rows.map((r) => ({ id: r.id, title: r.title, has_body: !!r.has_body, has_pages: false })), next_cursor: null });
    }
    const props = /^\/api\/pages\/([^/?]+)\/properties\?/.exec(url);
    if (props) {
      const row = pages.find((p) => p.id === props[1]);
      if (!row?.props) return json({ error: 'x', code: 'page_not_found' }, 404);
      const { schema, values, titles, people } = row.props;
      return json({
        database: { id: 'hidden', title: null, schema },
        row: { id: row.id, title: row.title, icon: null, level: 'view', position: 'a', parent_item: null, unique_id: null, created_at: 0, created_by: OWNER, edited_at: 0, edited_by: OWNER, props_edited_at: null, locked: false, values },
        ...(titles ? { titles } : {}),
        ...(people ? { people } : {}),
      });
    }
    if (url === '/api/users') return json({ users: [{ id: OWNER, name: 'Sahip', email: 'sahip@ernation.test', role: 'owner' }] });
    if (url.startsWith('/api/files/')) {
      const data = opts.files?.[url];
      return data ? new Response(data as BlobPart, { status: 200 }) : new Response('{}', { status: 404 });
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  return { fetch, calls, bodies };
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
    const name = new TextDecoder().decode(buf.subarray(at + 30, at + 30 + nameLen));
    const start = at + 30 + nameLen + v.getUint16(at + 28, true);
    out.set(name, new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf.subarray(start, start + size)));
    at = start + size;
  }
  return out;
}

async function drain(gen: AsyncGenerator<{ done: number; total: number; part: number }, WorkspaceExportResult>) {
  const steps: { done: number; total: number; part: number }[] = [];
  for (;;) {
    const r = await gen.next();
    if (r.done) return { result: r.value, steps };
    steps.push(r.value);
  }
}

/** Deps that collect the downloads. */
function downloads(extra: Partial<WorkspaceExportDeps> = {}) {
  const saved: { name: string; blob: Blob }[] = [];
  const deps: WorkspaceExportDeps = { download: (blob, name) => saved.push({ blob, name }), workspace: 'Ekip', now: NOW, retryDelayMs: 0, ...extra };
  return { deps, saved };
}

const WORKSPACE: FakePage[] = [
  { id: A, parent_id: null, kind: 'page', title: 'Yol haritası', space_id: URUN, bytes: 900, body: [para('Giriş'), image(FILE_A, 'plan.png'), image(BROKEN, 'bozuk.png'), para('Bkz. ', mention(HIDDEN, 'Gizli plan')), para('Ayrıca ', mention(B, 'Kampanya'))] },
  { id: A1, parent_id: A, kind: 'page', title: 'Çeyrek 1', space_id: URUN, bytes: 10, body: [para('Alt içerik')] },
  { id: B, parent_id: null, kind: 'page', title: 'Kampanya', space_id: PAZ, bytes: 10, body: [para('Pazarlama')] },
  { id: P, parent_id: null, kind: 'page', title: 'Notlarım', space_id: OWNER, bytes: 10, body: [para('Özel not')] },
  { id: DB, parent_id: A, kind: 'database', title: 'Görevler', space_id: URUN, bytes: 0 },
  { id: R1, parent_id: DB, kind: 'row', title: 'Satır 1', space_id: URUN, bytes: 20, has_body: true, body: [para('Satırın gövdesi')] },
  // Bytes (a Markdown copy of an empty paragraph, a Files property's file) but no body by Plan 6's rule: no file of its own (review F7).
  { id: R2, parent_id: DB, kind: 'row', title: 'Satır 2', space_id: URUN, bytes: 900, file_bytes: 899, files: 1, has_body: false },
  // A row the owner can open in a database they cannot open: its parent is masked; it comes with its properties (review F4).
  { id: R3, parent_id: null, kind: 'row', title: 'Paylaşılan satır', space_id: URUN, bytes: 0, has_body: false, props: {
    schema: { properties: [
      { id: 'ad', name: 'Ad', type: 'title', config: {} },
      { id: 'puan', name: 'Puan', type: 'number', config: { format: 'number', decimals: null } },
      { id: 'kisi', name: 'Sorumlu', type: 'people', config: {} },
      { id: 'iliski', name: 'Proje', type: 'relation', config: { target: 'x' } },
      { id: 'bos', name: 'Boş alan', type: 'rich_text', config: {} },
    ] },
    values: { puan: 7, kisi: [OWNER], iliski: [A] },
    titles: { [A]: 'Yol haritası' },
  } },
  { id: SHARED, parent_id: null, kind: 'page', title: 'Bana paylaşılan', space_id: null, bytes: 10, body: [para('Paylaşılan')] },
];
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

let stub: ReturnType<typeof server>;
const use = (s: ReturnType<typeof server>) => {
  stub = s;
  vi.stubGlobal('fetch', s.fetch);
};
beforeEach(() => {
  // The Turkish interface: its folder and file names (Özel, Paylaşılanlar, OKUBENI.txt).
  setLocale('tr');
  use(server(WORKSPACE, { files: { [FILE_A]: PNG } }));
});
afterEach(() => vi.unstubAllGlobals());

describe('runWorkspaceExport', () => {
  it('two teamspaces and a private page give the expected paths', async () => {
    const { deps, saved } = downloads();
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    expect(result).toEqual({ parts: 1, problems: ['Dosya alınamadı: Ekip/Ürün/Yol haritası/bozuk.png'] });
    expect(saved.map((s) => s.name)).toEqual(['ErNation-2026-12-04-parca-1-1.zip']);
    const files = await unzip(saved[0]!.blob);
    expect(new Set(files.keys())).toEqual(new Set([
      'Ekip/OKUBENI.txt',
      'Ekip/HATALAR.txt',
      'Ekip/Pazarlama/Kampanya.md',
      'Ekip/Paylaşılanlar/Bana paylaşılan.md',
      'Ekip/Ürün/Yol haritası.md',
      'Ekip/Ürün/Yol haritası/Görevler.csv',
      'Ekip/Ürün/Yol haritası/Görevler/Satır 1.md',
      'Ekip/Ürün/Yol haritası/plan.png',
      'Ekip/Ürün/Yol haritası/Çeyrek 1.md',
      'Ekip/Ürün/Paylaşılan satır.md',
      'Ekip/Özel/Notlarım.md',
    ]));
    // The row of a database the owner cannot open: its properties as the app shows them, names never emails.
    const row = files.get('Ekip/Ürün/Paylaşılan satır.md')!;
    expect(row).toContain('# Paylaşılan satır');
    expect(row).toContain('- Puan: 7');
    expect(row).toContain('- Sorumlu: Sahip');
    expect(row).toContain('- Proje: Yol haritası');
    expect(row).not.toContain('Boş alan');
    expect(row).not.toContain('@');
    expect(files.get('Ekip/HATALAR.txt')).toContain('Dosya alınamadı: Ekip/Ürün/Yol haritası/bozuk.png');
    const md = files.get('Ekip/Ürün/Yol haritası.md')!;
    expect(md).toContain('# Yol haritası');
    // A page the owner cannot open is never named (P6 F1); one the export holds is linked across folders.
    expect(md).toContain('Erişilemeyen sayfa');
    expect(md).not.toContain('Gizli plan');
    expect(md).toContain('../Pazarlama/Kampanya.md');
    expect(md).toContain('Yol%20haritası/plan.png');
    expect(files.get('Ekip/Ürün/Yol haritası/Görevler.csv')).toContain('Satır 1');
    const readme = files.get('Ekip/OKUBENI.txt')!;
    expect(readme).toMatch(/yalnız.*açabildiğiniz/i);
    expect(readme).toContain('Arşivlenmiş teamspace');
    expect(readme).toContain('anlık bir kopya değildir');
    // Without folders the sub-page sits beside its parent; a database still holds its rows.
    use(server(WORKSPACE, { files: { [FILE_A]: PNG } }));
    const flat = downloads();
    await drain(runWorkspaceExport({ files: false, folders: false }, flat.deps));
    const names = [...(await unzip(flat.saved[0]!.blob)).keys()];
    expect(names).toContain('Ekip/Ürün/Çeyrek 1.md');
    expect(names).toContain('Ekip/Ürün/Görevler/Satır 1.md');
    expect(names.some((n) => n.endsWith('.png'))).toBe(false);
    expect(ioJobRunning()).toBe(false);
  });

  it('the pages come through /api/export/pages and /api/export/visible, the files through /api/files', async () => {
    use(server(WORKSPACE, { files: { [FILE_A]: PNG }, planPage: 3 }));
    const { deps } = downloads();
    await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    const paths = new Set(stub.calls);
    // The plan in pages of 3 (a cursor after the first), then Plan 6's routes.
    expect(stub.calls.filter((c) => c === 'POST /api/export/workspace/plan')).toHaveLength(3);
    expect(stub.bodies[1]).toEqual({ cursor: B });
    for (const call of ['POST /api/export/pages', 'POST /api/export/visible', `POST /api/databases/${DB}/export`, `GET ${FILE_A}`, `GET ${BROKEN}`]) expect(paths).toContain(call);
    expect([...paths].every((c) => /^(POST \/api\/export\/(workspace\/plan|pages|visible)|POST \/api\/databases\/[^/]+\/export|GET \/api\/files\/|GET \/api\/pages\/[^/]+\/properties|GET \/api\/users)$/.test(c.replace(/\/api\/files\/.*/, '/api/files/')))).toBe(true);
    // Only references outside the plan are asked about; the CSV has every row (db_scope all: no view).
    const visibleBody = stub.bodies[stub.calls.indexOf('POST /api/export/visible')]!;
    expect(visibleBody).toEqual({ ids: [HIDDEN] });
    const csvBody = stub.bodies[stub.calls.indexOf(`POST /api/databases/${DB}/export`)]!;
    expect(csvBody).not.toHaveProperty('view');
    expect(csvBody).toMatchObject({ locale: 'tr' });
    // Rows with a body are read; a row with none and a database have no body to read.
    const asked = stub.bodies.filter((_, i) => stub.calls[i] === 'POST /api/export/pages').flatMap((b) => b.ids as string[]);
    expect(asked.sort()).toEqual([A, A1, B, P, R1, R3, SHARED].sort());
    // The masked row's properties come through the app's row route; a 404 file is not retried.
    expect(paths).toContain(`GET /api/pages/${R3}/properties`);
    expect(stub.calls.filter((c) => c === `GET ${BROKEN}`)).toHaveLength(1);
  });

  it('1.2 GB of planned bytes gives parts 1/3, 2/3 and 3/3 before the first part is written', async () => {
    const big = [1, 2, 3].map((i) => ({ id: `2000000${i}-0000-4000-8000-000000000000`, parent_id: null, kind: 'page' as const, title: `Büyük ${i}`, space_id: URUN, bytes: 400 * MB, body: [para(`Gövde ${i}`)] }));
    use(server(big));
    const names: string[] = [];
    const { deps } = downloads({ download: (_b, name) => names.push(name) });
    const gen = runWorkspaceExport({ files: true, folders: true }, deps);
    const { steps } = await drain(gen);
    expect(names).toEqual(['ErNation-2026-12-04-parca-1-3.zip', 'ErNation-2026-12-04-parca-2-3.zip', 'ErNation-2026-12-04-parca-3-3.zip']);
    expect(new Set(steps.map((s) => s.part))).toEqual(new Set([1, 2, 3]));
    expect(steps.at(-1)).toEqual({ done: 3, total: 3, part: 3 });
  });

  it('files past 500 MB start part 2 with the same root and part 1 holds OKUBENI.txt', async () => {
    const F1 = `/api/files/${A}/f1000000-0000-4000-8000-000000000001`;
    const F2 = `/api/files/${B}/f2000000-0000-4000-8000-000000000002`;
    use(server([
      { id: A, parent_id: null, kind: 'page', title: 'Videolar', space_id: URUN, bytes: 300 * MB, file_bytes: 300 * MB - 10, files: 1, body: [image(F1, 'tanitim.png')] },
      { id: B, parent_id: null, kind: 'page', title: 'Fotoğraflar', space_id: URUN, bytes: 300 * MB, file_bytes: 300 * MB - 10, files: 1, body: [image(F2, 'ekip.png')] },
    ], { files: { [F1]: PNG, [F2]: PNG } }));
    const { deps, saved } = downloads();
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    expect(result).toEqual({ parts: 2, problems: [] });
    const [one, two] = await Promise.all(saved.map((s) => unzip(s.blob)));
    expect([...one!.keys()].sort()).toEqual(['Ekip/OKUBENI.txt', 'Ekip/Ürün/Videolar.md', 'Ekip/Ürün/Videolar/tanitim.png']);
    expect([...two!.keys()].sort()).toEqual(['Ekip/Ürün/Fotoğraflar.md', 'Ekip/Ürün/Fotoğraflar/ekip.png']);
  });

  it('with a directory handle the parts are written there and nothing is downloaded', async () => {
    const written = new Map<string, Blob>();
    const dir = {
      async getFileHandle(name: string, o?: { create?: boolean }) {
        expect(o).toEqual({ create: true });
        return {
          async createWritable() {
            const chunks: BlobPart[] = [];
            return { write: async (b: BlobPart) => void chunks.push(b), close: async () => void written.set(name, new Blob(chunks)) };
          },
        };
      },
    } as unknown as FileSystemDirectoryHandle;
    const download = vi.fn();
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, { pickDirectory: async () => dir, download, workspace: 'Ekip', now: NOW, retryDelayMs: 0 }));
    expect(result.parts).toBe(1);
    expect(download).not.toHaveBeenCalled();
    expect([...written.keys()]).toEqual(['ErNation-2026-12-04-parca-1-1.zip']);
    expect(await unzip(written.get('ErNation-2026-12-04-parca-1-1.zip')!)).toHaveProperty('size', 11);
  });

  it('without one the parts are downloaded as ErNation-YYYY-MM-DD-parca-<n>-<total>.zip', async () => {
    // No picker (Firefox, Safari), or a picker that is refused: the parts are downloaded one after another.
    for (const pickDirectory of [undefined, async () => null]) {
      use(server(WORKSPACE, { files: { [FILE_A]: PNG } }));
      const { deps, saved } = downloads({ ...(pickDirectory ? { pickDirectory } : {}), now: undefined });
      await drain(runWorkspaceExport({ files: true, folders: true }, deps));
      expect(saved).toHaveLength(1);
      expect(saved[0]!.name).toMatch(/^ErNation-\d{4}-\d{2}-\d{2}-parca-1-1\.zip$/);
      expect(saved[0]!.blob.type).toBe('application/zip');
    }
  });

  it('İptal stops every request and nothing is saved', async () => {
    const ctrl = new AbortController();
    const { deps, saved } = downloads({ signal: ctrl.signal });
    const gen = runWorkspaceExport({ files: true, folders: true }, deps);
    await gen.next();
    ctrl.abort();
    await expect(drain(gen)).rejects.toThrow();
    expect(saved).toEqual([]);
    expect(ioJobRunning()).toBe(false);
  });

  it('with files off the parts are planned by the bodies alone (review F6)', async () => {
    const pages: FakePage[] = [1, 2, 3].map((i) => ({ id: `3000000${i}-0000-4000-8000-000000000000`, parent_id: null, kind: 'page', title: `Ekli ${i}`, space_id: URUN, bytes: 400 * MB + 100, file_bytes: 400 * MB, files: 3, body: [para(`Gövde ${i}`)] }));
    use(server(pages));
    const on = downloads();
    expect((await drain(runWorkspaceExport({ files: true, folders: true }, on.deps))).result.parts).toBe(3);
    use(server(pages));
    const off = downloads();
    expect((await drain(runWorkspaceExport({ files: false, folders: true }, off.deps))).result.parts).toBe(1);
  });

  it('parts are split by ZIP entries too: 2 pages with 40,000 files each give 2 parts; with files off, 1 (review F1)', async () => {
    const pages: FakePage[] = [1, 2].map((i) => ({ id: `4000000${i}-0000-4000-8000-000000000000`, parent_id: null, kind: 'page', title: `Galeri ${i}`, space_id: URUN, bytes: 10 * MB, file_bytes: 10 * MB - 10, files: 40_000, body: [para('Görseller')] }));
    use(server(pages));
    const on = downloads();
    expect((await drain(runWorkspaceExport({ files: true, folders: true }, on.deps))).result.parts).toBe(2);
    use(server(pages));
    const off = downloads();
    expect((await drain(runWorkspaceExport({ files: false, folders: true }, off.deps))).result.parts).toBe(1);
  });

  it('a part never passes its entry or byte limit: files that do not fit are skipped and listed in HATALAR.txt, the export completes (review F1)', async () => {
    const urls = [1, 2, 3, 4, 5].map((i) => `/api/files/${A}/f500000${i}-0000-4000-8000-000000000000`);
    // The plan does not know these files (another page's, say): only the runtime limit holds them back.
    use(server([{ id: A, parent_id: null, kind: 'page', title: 'Çok dosyalı', space_id: URUN, bytes: 10, body: urls.map((u, i) => image(u, `resim-${i + 1}.png`)) }], { files: Object.fromEntries(urls.map((u) => [u, PNG])) }));
    // 6 entries: OKUBENI.txt, the page, HATALAR.txt and 3 files.
    const { deps, saved } = downloads({ limits: { entries: 6 } });
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    expect(result.parts).toBe(1);
    const files = await unzip(saved[0]!.blob);
    expect([...files.keys()].filter((k) => k.endsWith('.png'))).toHaveLength(3);
    expect(files.size).toBe(6);
    expect(result.problems).toEqual(['Dosya parçaya sığmadı: Ekip/Ürün/Çok dosyalı/resim-4.png', 'Dosya parçaya sığmadı: Ekip/Ürün/Çok dosyalı/resim-5.png']);
    expect(files.get('Ekip/HATALAR.txt')).toContain('resim-5.png');
    // And by bytes: a 7-byte file in a part of at most 10 bytes of files.
    use(server([{ id: A, parent_id: null, kind: 'page', title: 'Çok dosyalı', space_id: URUN, bytes: 10, body: urls.slice(0, 2).map((u, i) => image(u, `resim-${i + 1}.png`)) }], { files: Object.fromEntries(urls.map((u) => [u, PNG])) }));
    const small = downloads({ limits: { bytes: 10 } });
    expect((await drain(runWorkspaceExport({ files: true, folders: true }, small.deps))).result.problems).toEqual(['Dosya parçaya sığmadı: Ekip/Ürün/Çok dosyalı/resim-2.png']);
  });

  it('a page’s .md and a database’s .csv never share a name with a file in their folder, under the Turkish case fold too (review F2, F14)', async () => {
    const TOP = '60000000-0000-4000-8000-000000000001';
    const NOTES = '60000000-0000-4000-8000-000000000002';
    const GIDER = '60000000-0000-4000-8000-000000000003';
    const ISIK1 = '60000000-0000-4000-8000-000000000004';
    const ISIK2 = '60000000-0000-4000-8000-000000000005';
    const NOTES_FILE = `/api/files/${TOP}/f6000000-0000-4000-8000-000000000001`;
    const CSV_FILE = `/api/files/${TOP}/f6000000-0000-4000-8000-000000000002`;
    use(server([
      { id: TOP, parent_id: null, kind: 'page', title: 'Toplantı', space_id: URUN, bytes: 10, body: [image(NOTES_FILE, 'notlar.MD'), image(CSV_FILE, 'Gider.csv')] },
      { id: NOTES, parent_id: TOP, kind: 'page', title: 'Notlar', space_id: URUN, bytes: 10, body: [para('Alt')] },
      { id: GIDER, parent_id: TOP, kind: 'database', title: 'GİDER', space_id: URUN, bytes: 0 },
      { id: ISIK1, parent_id: TOP, kind: 'page', title: 'Işık', space_id: URUN, bytes: 10, body: [para('1')] },
      { id: ISIK2, parent_id: TOP, kind: 'page', title: 'ışık', space_id: URUN, bytes: 10, body: [para('2')] },
    ], { files: { [NOTES_FILE]: PNG, [CSV_FILE]: PNG } }));
    const { deps, saved } = downloads();
    await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    const names = [...(await unzip(saved[0]!.blob)).keys()].filter((n) => n.startsWith('Ekip/Ürün/Toplantı/'));
    expect(new Set(names)).toEqual(new Set([
      'Ekip/Ürün/Toplantı/Notlar.md',
      'Ekip/Ürün/Toplantı/notlar 2.MD',
      'Ekip/Ürün/Toplantı/GİDER.csv',
      'Ekip/Ürün/Toplantı/Gider 2.csv',
      'Ekip/Ürün/Toplantı/Işık.md',
      'Ekip/Ürün/Toplantı/ışık 2.md',
    ]));
  });

  it('a failed body or CSV call is retried 3 times; one that still fails is listed in HATALAR.txt in the last part and the export goes on (review F8)', async () => {
    // The first two body calls fail (503), then answer; the CSV never answers; one page's body never comes.
    let pagesFailures = 0;
    use(server(WORKSPACE, {
      files: { [FILE_A]: PNG },
      fail: (call, attempt, body) => {
        if (call === 'POST /api/export/pages' && (body.ids as string[]).includes(B)) return 503;
        if (call === 'POST /api/export/pages' && pagesFailures < 2) return (pagesFailures++, 503);
        if (call === `POST /api/databases/${DB}/export`) return 500;
        return null;
      },
    }));
    const { deps, saved } = downloads();
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    expect(result.parts).toBe(1);
    expect(stub.calls.filter((c) => c === `POST /api/databases/${DB}/export`)).toHaveLength(4);
    expect(result.problems).toEqual(expect.arrayContaining([
      'Sayfa gövdesi alınamadı (yalnız başlığı yazıldı): Ekip/Pazarlama/Kampanya.md',
      'Veritabanının CSV’si alınamadı: Ekip/Ürün/Yol haritası/Görevler.csv',
    ]));
    const files = await unzip(saved[0]!.blob);
    expect(files.get('Ekip/Pazarlama/Kampanya.md')).toBe('# Kampanya\n\n');
    expect(files.has('Ekip/Ürün/Yol haritası/Görevler.csv')).toBe(false);
    // Every other page came, after the retries.
    expect(files.get('Ekip/Ürün/Yol haritası/Çeyrek 1.md')).toContain('Alt içerik');
    const errors = files.get('Ekip/HATALAR.txt')!;
    for (const line of result.problems) expect(errors).toContain(line);
    // HATALAR.txt goes into the last part only.
    const big = [1, 2].map((i) => ({ id: `7000000${i}-0000-4000-8000-000000000000`, parent_id: null, kind: 'page' as const, title: `Büyük ${i}`, space_id: URUN, bytes: 400 * MB, body: [para('x')] }));
    use(server(big, { fail: (call, _a, body) => (call === 'POST /api/export/pages' && (body.ids as string[]).includes(big[0]!.id) ? 503 : null) }));
    const two = downloads();
    await drain(runWorkspaceExport({ files: true, folders: true }, two.deps));
    const [p1, p2] = await Promise.all(two.saved.map((x) => unzip(x.blob)));
    expect(p1!.has('Ekip/HATALAR.txt')).toBe(false);
    expect(p2!.get('Ekip/HATALAR.txt')).toContain('Ekip/Ürün/Büyük 1.md');
  });

  it('the progress total is fixed once the plan is in and done reaches it (review F13)', async () => {
    use(server(WORKSPACE, { files: { [FILE_A]: PNG }, planPage: 2 }));
    const { deps } = downloads();
    const { steps } = await drain(runWorkspaceExport({ files: true, folders: true }, deps));
    // While planning: total 0 ("Hazırlanıyor…"); then one total, the files the export writes (7 pages and rows, 1 database).
    const totals = [...new Set(steps.map((s) => s.total))];
    expect(totals).toEqual([0, 8]);
    expect(steps.filter((s) => s.total === 0).length).toBeGreaterThan(1);
    expect(steps.every((s, i) => i === 0 || s.done >= steps[i - 1]!.done)).toBe(true);
    expect(steps.at(-1)).toEqual({ done: 8, total: 8, part: 1 });
  });
});
