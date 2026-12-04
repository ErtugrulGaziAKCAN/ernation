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

type FakePage = { id: string; parent_id: string | null; kind: 'page' | 'database' | 'row'; title: string; space_id: string | null; bytes: number; body?: Block[] };
type Space = { id: string; kind: 'teamspace' | 'private'; name: string; archived: boolean };

const SPACES: Space[] = [
  { id: OWNER, kind: 'private', name: '', archived: false },
  { id: URUN, kind: 'teamspace', name: 'Ürün', archived: false },
  { id: PAZ, kind: 'teamspace', name: 'Pazarlama', archived: false },
];

/** A fetch stub answering the export routes from `pages`; `calls` records "METHOD path". */
function server(pages: FakePage[], opts: { files?: Record<string, Uint8Array>; visible?: string[]; planPage?: number } = {}) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
  const sorted = [...pages].sort((a, b) => (a.id < b.id ? -1 : 1));
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    bodies.push(body);
    if (url === '/api/export/workspace/plan') {
      const cursor = (body.cursor as string | undefined) ?? '';
      const size = opts.planPage ?? 2000;
      const rest = sorted.filter((p) => p.id > cursor);
      const listed = rest.slice(0, size);
      return json({
        ...(cursor ? {} : { spaces: SPACES }),
        pages: listed.map(({ id, parent_id, kind, title, space_id, bytes }) => ({ id, parent_id, kind, title, icon: null, space_id, bytes })),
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
      return json({ header: ['Ad'], csv: rows.map((r) => `${r.title}\r\n`).join(''), rows: rows.map((r) => ({ id: r.id, title: r.title, has_body: !!r.body?.length, has_pages: false })), next_cursor: null });
    }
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
  const deps: WorkspaceExportDeps = { download: (blob, name) => saved.push({ blob, name }), workspace: 'Ekip', now: NOW, ...extra };
  return { deps, saved };
}

const WORKSPACE: FakePage[] = [
  { id: A, parent_id: null, kind: 'page', title: 'Yol haritası', space_id: URUN, bytes: 900, body: [para('Giriş'), image(FILE_A, 'plan.png'), image(BROKEN, 'bozuk.png'), para('Bkz. ', mention(HIDDEN, 'Gizli plan')), para('Ayrıca ', mention(B, 'Kampanya'))] },
  { id: A1, parent_id: A, kind: 'page', title: 'Çeyrek 1', space_id: URUN, bytes: 10, body: [para('Alt içerik')] },
  { id: B, parent_id: null, kind: 'page', title: 'Kampanya', space_id: PAZ, bytes: 10, body: [para('Pazarlama')] },
  { id: P, parent_id: null, kind: 'page', title: 'Notlarım', space_id: OWNER, bytes: 10, body: [para('Özel not')] },
  { id: DB, parent_id: A, kind: 'database', title: 'Görevler', space_id: URUN, bytes: 0 },
  { id: R1, parent_id: DB, kind: 'row', title: 'Satır 1', space_id: URUN, bytes: 20, body: [para('Satırın gövdesi')] },
  { id: R2, parent_id: DB, kind: 'row', title: 'Satır 2', space_id: URUN, bytes: 0 },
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
    expect(result).toEqual({ parts: 1, problems: ['bozuk.png'] });
    expect(saved.map((s) => s.name)).toEqual(['ErNation-2026-12-04-parca-1-1.zip']);
    const files = await unzip(saved[0]!.blob);
    expect(new Set(files.keys())).toEqual(new Set([
      'Ekip/OKUBENI.txt',
      'Ekip/Pazarlama/Kampanya.md',
      'Ekip/Paylaşılanlar/Bana paylaşılan.md',
      'Ekip/Ürün/Yol haritası.md',
      'Ekip/Ürün/Yol haritası/Görevler.csv',
      'Ekip/Ürün/Yol haritası/Görevler/Satır 1.md',
      'Ekip/Ürün/Yol haritası/plan.png',
      'Ekip/Ürün/Yol haritası/Çeyrek 1.md',
      'Ekip/Özel/Notlarım.md',
    ]));
    const md = files.get('Ekip/Ürün/Yol haritası.md')!;
    expect(md).toContain('# Yol haritası');
    // A page the owner cannot open is never named (P6 F1); one the export holds is linked across folders.
    expect(md).toContain('Erişilemeyen sayfa');
    expect(md).not.toContain('Gizli plan');
    expect(md).toContain('../Pazarlama/Kampanya.md');
    expect(md).toContain('Yol%20haritası/plan.png');
    expect(files.get('Ekip/Ürün/Yol haritası/Görevler.csv')).toContain('Satır 1');
    expect(files.get('Ekip/OKUBENI.txt')).toMatch(/yalnız.*açabildiğiniz/i);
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
    expect([...paths].every((c) => /^(POST \/api\/export\/(workspace\/plan|pages|visible)|POST \/api\/databases\/[^/]+\/export|GET \/api\/files\/)/.test(c))).toBe(true);
    // Only references outside the plan are asked about; the CSV has every row (db_scope all: no view).
    const visibleBody = stub.bodies[stub.calls.indexOf('POST /api/export/visible')]!;
    expect(visibleBody).toEqual({ ids: [HIDDEN] });
    const csvBody = stub.bodies[stub.calls.indexOf(`POST /api/databases/${DB}/export`)]!;
    expect(csvBody).not.toHaveProperty('view');
    expect(csvBody).toMatchObject({ locale: 'tr' });
    // Rows with a body are read; a row with none and a database have no body to read.
    const asked = stub.bodies.filter((_, i) => stub.calls[i] === 'POST /api/export/pages').flatMap((b) => b.ids as string[]);
    expect(asked.sort()).toEqual([A, A1, B, P, R1, SHARED].sort());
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
      { id: A, parent_id: null, kind: 'page', title: 'Videolar', space_id: URUN, bytes: 300 * MB, body: [image(F1, 'tanitim.png')] },
      { id: B, parent_id: null, kind: 'page', title: 'Fotoğraflar', space_id: URUN, bytes: 300 * MB, body: [image(F2, 'ekip.png')] },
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
    const { result } = await drain(runWorkspaceExport({ files: true, folders: true }, { pickDirectory: async () => dir, download, workspace: 'Ekip', now: NOW }));
    expect(result.parts).toBe(1);
    expect(download).not.toHaveBeenCalled();
    expect([...written.keys()]).toEqual(['ErNation-2026-12-04-parca-1-1.zip']);
    expect(await unzip(written.get('ErNation-2026-12-04-parca-1-1.zip')!)).toHaveProperty('size', 9);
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
});
