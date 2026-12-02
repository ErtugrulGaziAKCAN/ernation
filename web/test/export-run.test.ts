import { describe, expect, it } from 'vitest';
import type { Block } from '@ernation/shared';
import { runExport, type ExportDeps, type ExportOptions, type ExportResult } from '../src/io/export-run';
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
  const deps: ExportDeps = {
    origin: ORIGIN, tz: 'Europe/Istanbul', locale: 'tr', text: { inaccessible: 'Erişilemeyen sayfa', untitled: 'Adsız' },
    async plan(root, subpages) {
      calls.push(`plan ${subpages}`);
      await opts.hold;
      // Rows come through their database's CSV, never in the plan.
      const out = (subpages ? pages : pages.filter((p) => p.id === root)).filter((p) => p.kind !== 'row');
      return out.map(({ id, parent_id, kind, title }) => ({ id, parent_id, kind, title, icon: null }));
    },
    async pages(ids) {
      calls.push(`pages ${ids.length}`);
      return { pages: pages.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, title: p.title, content_json: JSON.stringify(p.body) })), next: null };
    },
    async visible(ids) {
      calls.push(`visible ${ids.length}`);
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
  return { deps, calls };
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
        ? { header: null, csv: 'Satır 2\r\n', rows: [{ id: R2, title: 'Satır 2', has_body: false }], next_cursor: null }
        : { header: ['Ad'], csv: 'Satır 1\r\n', rows: [{ id: R1, title: 'Satır 1', has_body: true }], next_cursor: 'c1' };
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
