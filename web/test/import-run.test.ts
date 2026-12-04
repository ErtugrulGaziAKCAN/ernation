import { CSV_IMPORT_MAX_BYTES, CSV_IMPORT_MAX_ROWS, IMPORT_ROWS_WRITTEN_PER_ROW, MARKDOWN_IMPORT_MAX_BYTES } from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ParentRef } from '../src/api';
import { tr } from '../src/i18n/tr';
import { ImportRefused, runImport, type ImportDeps, type ImportJob } from '../src/io/import-run';
import { ioJobRunning, startIoJob } from '../src/shell/leave-guard';

// Import (Plan 6 Task 10): Markdown and text files become pages (one content append per ≤
// 200,000-character part), a CSV a new database (≤ 49 text properties at create, the rest in
// schema calls of ≤ 20) or new rows of one, in rows/import calls of ≤ 200 rows and ≤ 58 KB. Limits
// are checked before any request; a failed or cancelled file trashes its half-made page.

const TARGET: ParentRef = { kind: 'private', id: 'u1' };
const file = (name: string, text: string) => new File([text], name, { type: 'text/plain' });

type Call = { op: string; args: unknown[] };
function fakeDeps(over: Partial<ImportDeps> = {}): ImportDeps & { calls: Call[]; cancel(): void } {
  const calls: Call[] = [];
  let pages = 0;
  let cancelled = false;
  const note =
    <A extends unknown[], R>(op: string, fn: (...a: A) => R) =>
    (...a: A): R => {
      calls.push({ op, args: a });
      return fn(...a);
    };
  const deps: ImportDeps & { calls: Call[]; cancel(): void } = {
    m: tr,
    calls,
    cancel: () => {
      cancelled = true;
    },
    readText: (f) => f.text(),
    createPage: note('createPage', async () => ({ id: `page-${++pages}` })),
    appendMarkdown: note('appendMarkdown', async () => ({})),
    trash: note('trash', async () => ({})),
    createDatabase: note('createDatabase', async (_parent: ParentRef, input: { properties: unknown[] }) => ({
      id: 'db-1',
      schema: { properties: [{ id: 'title' }, ...input.properties.map((_, i) => ({ id: `p${String(i).padStart(7, '0')}` }))] },
    })),
    schemaVersion: note('schemaVersion', async () => 3),
    patchSchema: note('patchSchema', async (_db: string, ops: unknown[], ifVersion: number) => ({
      schema: { properties: [{ id: 'title' }, ...Array.from({ length: 49 + ops.length }, (_, i) => ({ id: `p${String(i).padStart(7, '0')}` }))] },
      schema_version: ifVersion + 1,
    })),
    importCells: note('importCells', async (_db: string, _columns: unknown[], cells: string[][]) => ({ created: cells.length, problems: [] })),
    startIoJob,
    cancelled: () => cancelled,
    confirm: note('confirm', async () => true),
    ...over,
  };
  return deps;
}

/** Runs the import to its end: the progress steps and the result. */
async function run(job: ImportJob, deps: ImportDeps, target: ParentRef = TARGET) {
  const steps: { done: number; total: number }[] = [];
  const it = runImport(job, target, deps);
  for (;;) {
    const r = await it.next();
    if (r.done) return { steps, result: r.value };
    steps.push(r.value);
  }
}
const ops = (deps: { calls: Call[] }) => deps.calls.map((c) => c.op);

describe('runImport: Markdown and text', () => {
  it(`a ${MARKDOWN_IMPORT_MAX_BYTES / 1024} KB markdown file (the largest one) makes one page with 2 appends; 450,000 characters in parts of 200,000 are 3`, async () => {
    const line = 'Paragraph line with some plain text in it.\n';
    const md = line.repeat(Math.floor(MARKDOWN_IMPORT_MAX_BYTES / line.length)).slice(0, -1);
    const deps = fakeDeps();
    const { steps, result } = await run({ kind: 'markdown', files: [file('Notlar.md', md)] }, deps);
    expect(ops(deps)).toEqual(['createPage', 'appendMarkdown', 'appendMarkdown']);
    expect(deps.calls[0]!.args).toEqual([TARGET, 'Notlar']);
    expect(deps.calls.slice(1).map((c) => c.args[0])).toEqual(['page-1', 'page-1']);
    expect(deps.calls.slice(1).map((c) => c.args[1]).join('')).toBe(md);
    expect(result).toEqual({ created: 1, problems: [] });
    expect(steps.at(-1)).toEqual({ done: 3, total: 3 });
    // The plan's "450 KB in 3 appends" is over the measured cap; the same split with 100,000-character parts.
    const big = 'a'.repeat(99) + '\n';
    const deps3 = fakeDeps();
    await run({ kind: 'markdown', files: [file('Büyük.md', big.repeat(2_700))] }, { ...deps3, partChars: 100_000 });
    expect(ops(deps3)).toEqual(['createPage', 'appendMarkdown', 'appendMarkdown', 'appendMarkdown']);
  });

  it('a .txt file becomes one paragraph per line, its markdown escaped', async () => {
    const deps = fakeDeps();
    await run({ kind: 'markdown', files: [file('Liste.txt', '# başlık değil\n\n- madde değil\n')] }, deps);
    expect(deps.calls[0]!.args[1]).toBe('Liste');
    expect(deps.calls[1]!.args[1]).toBe('\\# başlık değil\n<empty-block/>\n\\- madde değil');
  });

  it('a file over MARKDOWN_IMPORT_MAX_BYTES is refused before any request (F31); more than 100 files too', async () => {
    const deps = fakeDeps();
    const big = file('Büyük.md', 'x'.repeat(MARKDOWN_IMPORT_MAX_BYTES + 1));
    await expect(run({ kind: 'markdown', files: [file('Küçük.md', 'a'), big] }, deps)).rejects.toThrow(new ImportRefused(tr.importer.fileTooLarge(MARKDOWN_IMPORT_MAX_BYTES / 1024)));
    const many = Array.from({ length: 101 }, (_, i) => file(`${i}.md`, 'a'));
    await expect(run({ kind: 'markdown', files: many }, deps)).rejects.toThrow(new ImportRefused(tr.importer.tooManyFiles(100)));
    expect(deps.calls).toEqual([]);
    expect(ioJobRunning()).toBe(false);
  });

  it('a failing file trashes its page and is reported; page_content_full mid-import trashes the page and reports it (F31)', async () => {
    const two = 'a'.repeat(120_000) + '\n' + 'b'.repeat(120_000);
    let n = 0;
    const deps = fakeDeps({
      appendMarkdown: async (page: string) => {
        deps.calls.push({ op: 'appendMarkdown', args: [page] });
        n++;
        // The second file's first append fails; the third file's second append finds the page full.
        if (n === 2) throw new ApiError(400, 'Geçersiz içerik', 'invalid_content');
        if (n === 4) throw new ApiError(413, 'Dolu', 'page_content_full');
        return {};
      },
    });
    const { result } = await run({ kind: 'markdown', files: [file('Bir.md', 'bir'), file('İki.md', 'iki'), file('Üç.md', two), file('Dört.md', 'dört')] }, deps);
    expect(result.created).toBe(2);
    expect(result.problems).toEqual([tr.importer.fileProblem('İki.md', tr.errors.invalid_content), tr.importer.fileProblem('Üç.md', tr.importer.tooLargeForPage)]);
    expect(deps.calls.filter((c) => c.op === 'trash').map((c) => c.args[0])).toEqual(['page-2', 'page-3']);
    expect(deps.calls.filter((c) => c.op === 'createPage')).toHaveLength(4);
  });
});

/** A CSV of `cols` columns and `rows` rows. */
const csv = (cols: number, rows: number, cell = (r: number, c: number) => (c === 0 ? `h${r}` : 'x')) =>
  [Array.from({ length: cols }, (_, c) => `Sütun başlığı ${c}`).join(','), ...Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => cell(r, c)).join(','))].join('\r\n');

describe('runImport: CSV', () => {
  it('a CSV with 60 columns creates the database with 49 columns, adds 10 through one schema call, then imports the rows in calls of ≤ 200 (F7)', async () => {
    const deps = fakeDeps();
    const { steps, result } = await run({ kind: 'csv_new', file: file('Kişiler.csv', csv(60, 450)) }, deps);
    expect(ops(deps)).toEqual(['createDatabase', 'schemaVersion', 'patchSchema', 'importCells', 'importCells', 'importCells']);
    const [parent, input] = deps.calls[0]!.args as [ParentRef, { title: string; title_name: string; properties: { name: string; type: string }[] }];
    expect(parent).toEqual(TARGET);
    expect(input.title).toBe('Kişiler');
    expect(input.title_name).toBe('Sütun başlığı 0');
    expect(input.properties).toHaveLength(49);
    expect(input.properties.every((p) => p.type === 'rich_text')).toBe(true);
    const [db, schemaOps, ifVersion] = deps.calls[2]!.args as [string, { op: string; property: { name: string; type: string } }[], number];
    expect(db).toBe('db-1');
    // The precondition is the new database's own schema_version (review m7).
    expect(ifVersion).toBe(3);
    expect(schemaOps).toHaveLength(10);
    expect(schemaOps[0]).toEqual({ op: 'add', property: { name: 'Sütun başlığı 50', type: 'rich_text' } });
    const calls = deps.calls.slice(3).map((c) => c.args as [string, (string | null)[], string[][]]);
    expect(calls.map((c) => c[2].length)).toEqual([200, 200, 50]);
    // Columns by position: the title, then the properties in schema order.
    expect(calls[0]![1]).toEqual(['title', ...Array.from({ length: 59 }, (_, i) => `p${String(i).padStart(7, '0')}`)]);
    expect(calls[0]![2][0]).toEqual(['h0', ...Array<string>(59).fill('x')]);
    expect(result).toEqual({ created: 450, problems: [] });
    // Progress counts the schema calls and the row calls.
    expect(steps.at(-1)).toEqual({ done: 5, total: 5 });
  });

  it('rows are cut into calls of at most 58 KB; a row too large for one call is refused before any request', async () => {
    const deps = fakeDeps();
    await run({ kind: 'csv_new', file: file('Uzun.csv', csv(2, 100, (r, c) => (c ? 'x'.repeat(1_000) : `S${r}`))) }, deps);
    const sizes = deps.calls.filter((c) => c.op === 'importCells').map((c) => new TextEncoder().encode(JSON.stringify({ columns: c.args[1], cells: c.args[2] })).byteLength);
    expect(sizes.length).toBeGreaterThan(1);
    for (const s of sizes) expect(s).toBeLessThanOrEqual(58 * 1024);
    const deps2 = fakeDeps();
    await expect(run({ kind: 'csv_new', file: file('Dev.csv', csv(2, 1, () => 'y'.repeat(60_000))) }, deps2)).rejects.toThrow(new ImportRefused(tr.importer.rowTooLarge));
    expect(deps2.calls).toEqual([]);
  });

  it('CSV_IMPORT_MAX_ROWS + 1 rows are refused before any request (F8)', async () => {
    const deps = fakeDeps();
    await expect(run({ kind: 'csv_new', file: file('Çok.csv', csv(2, CSV_IMPORT_MAX_ROWS + 1)) }, deps)).rejects.toThrow(new ImportRefused(tr.importer.csvTooLarge(CSV_IMPORT_MAX_ROWS, 500)));
    await expect(run({ kind: 'csv_new', file: file('Geniş.csv', csv(501, 1)) }, deps)).rejects.toThrow(new ImportRefused(tr.importer.csvTooLarge(CSV_IMPORT_MAX_ROWS, 500)));
    expect(deps.calls).toEqual([]);
  });

  it('a file over a tenth of the daily writes asks first (P6-R58); declining sends nothing', async () => {
    const rows = Math.ceil(10_000 / IMPORT_ROWS_WRITTEN_PER_ROW) + 1;
    const deps = fakeDeps({ confirm: vi.fn(async () => false) });
    const { result } = await run({ kind: 'csv_new', file: file('Büyük.csv', csv(2, rows)) }, deps);
    expect(deps.confirm).toHaveBeenCalledWith(tr.importer.quota(rows, Math.round((rows * IMPORT_ROWS_WRITTEN_PER_ROW) / 1_000)));
    expect(result).toEqual({ created: 0, problems: [], declined: true });
    expect(ops(deps)).toEqual([]);
    // Below a tenth: no question.
    const small = fakeDeps();
    await run({ kind: 'csv_new', file: file('Küçük.csv', csv(2, 10)) }, small);
    expect(ops(small)).not.toContain('confirm');
  });

  it('a merge sends the mapped columns and reports the server\'s cell problems; existing rows are never touched (only importCells)', async () => {
    const deps = fakeDeps({
      importCells: async (db: string, columns: (string | null)[], cells: string[][]) => {
        deps.calls.push({ op: 'importCells', args: [db, columns, cells] });
        return { created: cells.length, problems: [{ row: 1, column: 2, code: 'invalid_property_value' }, { row: 0, column: 0, code: 'cut' }] };
      },
    });
    const text = 'Ad,Not,Bitiş,Fazla\r\nA,n1,2026-12-01,x\r\nB,n2,yarın,y\r\n';
    const { result } = await run({ kind: 'csv_merge', file: file('Ek.csv', text), database: 'db-9', columns: ['title', 'p-not', 'p-bitis', null] }, deps);
    expect(ops(deps)).toEqual(['importCells']);
    expect(deps.calls[0]!.args).toEqual(['db-9', ['title', 'p-not', 'p-bitis', null], [['A', 'n1', '2026-12-01', 'x'], ['B', 'n2', 'yarın', 'y']]]);
    expect(result).toEqual({ created: 2, problems: [tr.importer.cellProblem(3, 'Bitiş'), tr.importer.cellCut(2, 'Ad')] });
  });

  it('a failed row call of a new database trashes the database and reports; a merge keeps the rows it added', async () => {
    const deps = fakeDeps({
      importCells: async () => {
        deps.calls.push({ op: 'importCells', args: [] });
        throw new ApiError(429, 'Sınır', 'import_limited');
      },
    });
    await expect(run({ kind: 'csv_new', file: file('Yeni.csv', csv(2, 3)) }, deps)).rejects.toThrow(new ImportRefused(tr.errors.import_limited));
    expect(ops(deps)).toEqual(['createDatabase', 'importCells', 'trash']);
    expect(deps.calls.at(-1)!.args).toEqual(['db-1']);
    expect(ioJobRunning()).toBe(false);
  });

  it('the hourly limit says how long to wait (review m11); a trash that fails is reported (review m4)', async () => {
    const deps = fakeDeps({
      importCells: async () => {
        deps.calls.push({ op: 'importCells', args: [] });
        throw new ApiError(429, 'Sınır', 'import_limited', null, null, null, 120);
      },
      trash: async () => {
        throw new ApiError(0, 'Çevrimdışı');
      },
    });
    await expect(run({ kind: 'csv_new', file: file('Yeni.csv', csv(2, 3)) }, deps)).rejects.toThrow(
      new ImportRefused(`${tr.importer.limited(2)} ${tr.importer.trashFailed('Yeni')}`),
    );
    const md = fakeDeps({
      appendMarkdown: async () => {
        throw new ApiError(413, 'Dolu', 'page_content_full');
      },
      trash: async () => {
        throw new ApiError(0, 'Çevrimdışı');
      },
    });
    const { result } = await run({ kind: 'markdown', files: [file('Dolu.md', 'x')] }, md);
    expect(result.problems).toEqual([tr.importer.fileProblem('Dolu.md', tr.importer.tooLargeForPage), tr.importer.trashFailed('Dolu')]);
  });

  it('a CSV over CSV_IMPORT_MAX_BYTES and a header-only CSV are refused before any request (review m2, m3)', async () => {
    const deps = fakeDeps({ readText: vi.fn(async (f: File) => f.text()) });
    await expect(run({ kind: 'csv_new', file: new File([new Uint8Array(CSV_IMPORT_MAX_BYTES + 1)], 'Dev.csv') }, deps)).rejects.toThrow(
      new ImportRefused(tr.importer.fileTooLarge(CSV_IMPORT_MAX_BYTES / 1024)),
    );
    expect(deps.readText).not.toHaveBeenCalled();
    await expect(run({ kind: 'csv_new', file: file('Boş.csv', 'Ad,Not\r\n') }, deps)).rejects.toThrow(new ImportRefused(tr.importer.noRows));
    expect(deps.calls).toEqual([]);
  });

  it('problems name the file line each row starts on; a row wider than the header is reported (review m1, m5)', async () => {
    const deps = fakeDeps({
      importCells: async (db: string, columns: (string | null)[], cells: string[][]) => {
        deps.calls.push({ op: 'importCells', args: [db, columns, cells] });
        return { created: cells.length, problems: [{ row: 2, column: 1, code: 'invalid_property_value' }] };
      },
    });
    // Row 2 holds a quoted line break and a blank line follows it: row 3 starts on line 6.
    const text = 'Ad,Puan\nA,1\nB,"iki\nsatır"\n\nC,çok,fazla\n';
    const { result } = await run({ kind: 'csv_merge', file: file('Satırlar.csv', text), database: 'db-9', columns: ['title', 'p-puan'] }, deps);
    expect(result.problems).toEqual([tr.importer.wideRow(6), tr.importer.cellProblem(6, 'Puan')]);
  });
});

describe('runImport: the leave guard and İptal (F29)', () => {
  it('a running import holds the leave guard; cancel trashes the half-made page and releases it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const deps = fakeDeps();
    deps.appendMarkdown = async (page: string) => {
      deps.calls.push({ op: 'appendMarkdown', args: [page] });
      await gate;
      return {};
    };
    const two = 'a'.repeat(120_000) + '\n' + 'b'.repeat(120_000);
    const job = run({ kind: 'markdown', files: [file('Yarım.md', two), file('Sonraki.md', 'x')] }, deps);
    await vi.waitFor(() => expect(ops(deps)).toContain('appendMarkdown'));
    expect(ioJobRunning()).toBe(true);
    // İptal during the first append: it finishes, then the import stops.
    deps.cancel();
    release();
    const { result } = await job;
    expect(ops(deps)).toEqual(['createPage', 'appendMarkdown', 'trash']);
    expect(deps.calls.at(-1)!.args).toEqual(['page-1']);
    expect(result).toEqual({ created: 0, problems: [], cancelled: true });
    expect(ioJobRunning()).toBe(false);
  });

  it('a cancelled csv_new trashes the new database', async () => {
    const deps = fakeDeps();
    deps.importCells = async (_db: string, _c: unknown, cells: string[][]) => {
      deps.calls.push({ op: 'importCells', args: [] });
      deps.cancel();
      return { created: cells.length, problems: [] };
    };
    const { result } = await run({ kind: 'csv_new', file: file('Yarım.csv', csv(2, 450)) }, deps);
    expect(ops(deps)).toEqual(['createDatabase', 'importCells', 'trash']);
    expect(result.cancelled).toBe(true);
    expect(ioJobRunning()).toBe(false);
  });
});
