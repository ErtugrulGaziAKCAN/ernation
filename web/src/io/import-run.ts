import {
  CSV_IMPORT_MAX_BYTES,
  CSV_IMPORT_MAX_COLUMNS,
  CSV_IMPORT_MAX_ROWS,
  csvImportPlan,
  DAILY_ROWS_WRITTEN,
  IMPORT_ROWS_WRITTEN_PER_ROW,
  importMarkdownParts,
  MARKDOWN_IMPORT_MAX_BYTES,
  MAX_MARKDOWN_CHARS,
  readCsv,
  textToMarkdown,
} from '@ernation/shared';
import { api, type ImportProblem, type ParentRef } from '../api';
import { IMPORT_BODY_LIMIT, IMPORT_CHUNK } from '../database/table-to-database';
import { errorText, type Messages } from '../i18n';
import { startIoJob } from '../shell/leave-guard';

// Import (Plan 6 Task 10, parity §2.19), run in the browser one request after another:
// - Markdown and text (.md, .markdown, .txt): at most MAX_IMPORT_FILES files of at most
//   MARKDOWN_IMPORT_MAX_BYTES each (F31). Each file becomes a page titled with its name without the
//   extension (as Notion names them), its body read into blocks and written back in ErNation's own
//   form, then sent in content appends of at most 200,000 characters cut between top-level blocks
//   (importMarkdownParts, review I1). A file that fails (page_content_full included)
//   is reported and its half-made page trashed; relative image paths stay as written.
// - CSV as a new database (F7): POST /api/databases with the title and the first 49 text columns,
//   the other columns through schema `add` calls of ≤ 20 with if_schema_version, then the rows
//   through rows/import's text-cell form in calls of ≤ 200 rows and ≤ 58 KB. A failure trashes the
//   new database.
// - CSV merged into a database: the mapped columns (CsvMapping), rows only added (parity "yalnız
//   ekler, var olanı güncellemez").
// Limits are checked before any request (F8, F31); a file over a tenth of the daily D1 writes asks
// first (P6-R58). Every job holds the leave guard while it runs (F29); "İptal" stops after the
// current call and trashes a half-made page (a cancelled new database is trashed).

/** Files one Markdown import takes at most. */
export const MAX_IMPORT_FILES = 100;
/** The file types the Markdown import reads. */
export const MARKDOWN_TYPES = ['.md', '.markdown', '.txt'];
/** Text properties a new database starts with (POST /api/databases takes 50 besides the title). */
export const CREATE_PROPERTIES = 49;
/** Schema operations one PATCH …/schema carries (MAX_SCHEMA_OPS). */
export const SCHEMA_OPS = 20;
/** Characters per content append (the content route's MAX_MARKDOWN_CHARS). */
const PART_CHARS = MAX_MARKDOWN_CHARS;

export type ImportJob =
  | { kind: 'markdown'; files: File[] }
  | { kind: 'csv_new'; file: File }
  | { kind: 'csv_merge'; file: File; database: string; columns: (string | null)[] };
export type ImportProgress = { done: number; total: number };
/** What an import did: pages or rows made, and what could not be read, in the reader's words. */
export type ImportResult = { created: number; problems: string[]; cancelled?: true; declined?: true };

type SchemaLike = { properties: { id: string }[] };
export type ImportDeps = {
  m: Messages;
  readText(file: File): Promise<string>;
  createPage(parent: ParentRef, title: string): Promise<{ id: string }>;
  appendMarkdown(page: string, markdown: string): Promise<unknown>;
  trash(page: string): Promise<unknown>;
  createDatabase(parent: ParentRef, input: { title: string; title_name: string; properties: { name: string; type: 'rich_text' }[] }): Promise<{ id: string; schema: SchemaLike }>;
  /** The new database's schema_version, the first schema call's precondition (review m7). */
  schemaVersion(db: string): Promise<number>;
  patchSchema(db: string, ops: unknown[], ifVersion: number): Promise<{ schema: SchemaLike; schema_version: number }>;
  importCells(db: string, columns: (string | null)[], cells: string[][]): Promise<{ created: number; problems: ImportProblem[] }>;
  /** The leave guard's job registry (F29). */
  startIoJob(): () => void;
  /** True once "İptal" was pressed: the import stops after the current call. */
  cancelled(): boolean;
  /** The daily-quota question (P6-R58): true to go on. */
  confirm(text: string): Promise<boolean>;
  /** Characters per content append (tests make parts smaller). */
  partChars?: number;
};

/** A limit the import refuses before any request; its message is the reader's text. */
export class ImportRefused extends Error {}

/** The app's requests. */
export function importDeps(m: Messages, opts: Pick<ImportDeps, 'cancelled' | 'confirm'>): ImportDeps {
  return {
    m,
    readText: (f) => f.text(),
    createPage: (parent, title) => api.createPage(parent, { title }),
    appendMarkdown: (page, markdown) => api.putContent(page, { mode: 'append', markdown }),
    trash: (page) => api.trashPage(page),
    createDatabase: (parent, input) => api.createDatabase(parent, input),
    schemaVersion: (db) => api.database(db).then((d) => d.schema_version),
    patchSchema: (db, ops, ifVersion) => api.patchSchema(db, ops, ifVersion),
    importCells: (db, columns, cells) => api.importCells(db, columns, cells),
    startIoJob,
    ...opts,
  };
}

/** A file's name without its extension (the page or database title). */
export const titleOf = (name: string) => name.replace(/\.[^.]+$/, '') || name;
const isText = (name: string) => /\.txt$/i.test(name);

/** Runs `job` into `target` (a database for a merge); yields progress, returns what it made. */
export async function* runImport(job: ImportJob, target: ParentRef, deps: ImportDeps): AsyncGenerator<ImportProgress, ImportResult> {
  return job.kind === 'markdown' ? yield* importMarkdown(job.files, target, deps) : yield* importCsv(job, target, deps);
}

/** Why a call failed: a body too large for one page in plain words, the hourly limit with its wait (review m11), else the server's text. */
function reasonOf(e: unknown, m: Messages): string {
  const { code, retryAfter } = (e ?? {}) as { code?: unknown; retryAfter?: unknown };
  if (code === 'page_content_full' || code === 'content_too_large') return m.importer.tooLargeForPage;
  if (code === 'import_limited' && typeof retryAfter === 'number') return m.importer.limited(Math.max(1, Math.ceil(retryAfter / 60)));
  return errorText(e, m);
}

/** Trashes a half-made page or database; a failure is reported, never swallowed (review m4). */
async function trashOrReport(deps: ImportDeps, id: string, name: string, problems: string[]): Promise<void> {
  try {
    await deps.trash(id);
  } catch {
    problems.push(deps.m.importer.trashFailed(name));
  }
}

async function* importMarkdown(files: File[], target: ParentRef, deps: ImportDeps): AsyncGenerator<ImportProgress, ImportResult> {
  const { m } = deps;
  if (files.length > MAX_IMPORT_FILES) throw new ImportRefused(m.importer.tooManyFiles(MAX_IMPORT_FILES));
  if (files.some((f) => f.size > MARKDOWN_IMPORT_MAX_BYTES)) throw new ImportRefused(m.importer.fileTooLarge(MARKDOWN_IMPORT_MAX_BYTES / 1024));
  // Every file is read first: the progress counts each page and each append.
  const docs: { name: string; parts: string[] }[] = [];
  for (const f of files) {
    const text = await deps.readText(f);
    const md = isText(f.name) ? textToMarkdown(text) : text;
    docs.push({ name: f.name, parts: importMarkdownParts(md, deps.partChars ?? PART_CHARS) });
  }
  const total = docs.reduce((n, d) => n + 1 + d.parts.length, 0);
  const problems: string[] = [];
  let done = 0;
  let created = 0;
  const release = deps.startIoJob();
  try {
    yield { done, total };
    for (const doc of docs) {
      if (deps.cancelled()) return { created, problems, cancelled: true };
      let page: string | null = null;
      let left = 1 + doc.parts.length;
      try {
        page = (await deps.createPage(target, titleOf(doc.name))).id;
        left--;
        yield { done: ++done, total };
        for (const part of doc.parts) {
          if (deps.cancelled()) {
            await trashOrReport(deps, page, titleOf(doc.name), problems);
            return { created, problems, cancelled: true };
          }
          await deps.appendMarkdown(page, part);
          left--;
          yield { done: ++done, total };
        }
        created++;
      } catch (e) {
        problems.push(m.importer.fileProblem(doc.name, reasonOf(e, m)));
        if (page) await trashOrReport(deps, page, titleOf(doc.name), problems);
        done += left;
        yield { done, total };
      }
    }
    return { created, problems };
  } finally {
    release();
  }
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

/** Rows as import calls: at most IMPORT_CHUNK rows and IMPORT_BODY_LIMIT bytes of `{ columns, cells }` each. */
export function cellChunks(columns: (string | null)[], rows: string[][]): string[][][] {
  const frame = bytes({ columns, cells: [] });
  const out: string[][][] = [];
  let chunk: string[][] = [];
  let size = frame;
  for (const r of rows) {
    const add = bytes(r) + (chunk.length ? 1 : 0);
    if (chunk.length && (chunk.length >= IMPORT_CHUNK || size + add > IMPORT_BODY_LIMIT)) {
      out.push(chunk);
      chunk = [];
      size = frame;
    }
    size += bytes(r) + (chunk.length ? 1 : 0);
    chunk.push(r);
  }
  if (chunk.length) out.push(chunk);
  return out;
}

async function* importCsv(job: Exclude<ImportJob, { kind: 'markdown' }>, target: ParentRef, deps: ImportDeps): AsyncGenerator<ImportProgress, ImportResult> {
  const { m } = deps;
  if (job.file.size > CSV_IMPORT_MAX_BYTES) throw new ImportRefused(m.importer.fileTooLarge(CSV_IMPORT_MAX_BYTES / 1024));
  const { header, rows, lines, wide } = readCsv(await deps.readText(job.file));
  if (header.length === 0) throw new ImportRefused(m.importer.noHeader);
  if (rows.length === 0) throw new ImportRefused(m.importer.noRows);
  if (rows.length > CSV_IMPORT_MAX_ROWS || header.length > CSV_IMPORT_MAX_COLUMNS) throw new ImportRefused(m.importer.csvTooLarge(CSV_IMPORT_MAX_ROWS, CSV_IMPORT_MAX_COLUMNS));
  const plan = job.kind === 'csv_new' ? csvImportPlan(header, null, { title: m.database.defaultTitle, column: m.database.inline.column }) : null;
  if (job.kind === 'csv_merge' && job.columns.length !== header.length) throw new Error(m.unexpected);
  // Property ids are 8 characters: sized with stand-ins, a row that fits no call is known now.
  const sizing = job.kind === 'csv_merge' ? job.columns : header.map((_, i) => (i === 0 ? 'title' : `p${String(i).padStart(7, '0')}`));
  if (rows.some((r) => bytes({ columns: sizing, cells: [r] }) > IMPORT_BODY_LIMIT)) throw new ImportRefused(m.importer.rowTooLarge);
  const chunks = cellChunks(sizing, rows);
  const writes = rows.length * IMPORT_ROWS_WRITTEN_PER_ROW;
  if (writes > DAILY_ROWS_WRITTEN / 10 && !(await deps.confirm(m.importer.quota(rows.length, Math.round((writes / DAILY_ROWS_WRITTEN) * 100))))) {
    return { created: 0, problems: [], declined: true };
  }
  // Rows with more cells than the header lose the extra ones: said, not silent (review m1).
  const problems: string[] = wide.map((k) => m.importer.wideRow(lines[k]!));
  let created = 0;
  /** The server's problems of the call that began at row `start`, at the file line each row starts on (review m5). */
  const note = (start: number, list: ImportProblem[]) => {
    for (const p of list) {
      const line = lines[start + p.row] ?? start + p.row + 2;
      const column = header[p.column] ?? '';
      problems.push(p.code === 'cut' ? m.importer.cellCut(line, column) : m.importer.cellProblem(line, column));
    }
  };
  const release = deps.startIoJob();
  try {
    if (job.kind === 'csv_merge') {
      let done = 0;
      let start = 0;
      yield { done, total: chunks.length };
      for (const chunk of chunks) {
        if (deps.cancelled()) return { created, problems, cancelled: true };
        try {
          const r = await deps.importCells(job.database, job.columns, chunk);
          created += r.created;
          note(start, r.problems);
        } catch (e) {
          // The rows already added stay (a merge never takes rows back): say why it stopped.
          problems.push(reasonOf(e, m));
          return { created, problems };
        }
        start += chunk.length;
        yield { done: ++done, total: chunks.length };
      }
      return { created, problems };
    }

    // A new database: the title column and up to 49 text columns at create, the rest in schema calls.
    const columns = plan!.columns;
    const extra = columns.slice(1 + CREATE_PROPERTIES).map((c) => ({ op: 'add', property: { name: c.name, type: 'rich_text' } }));
    const schemaCalls: (typeof extra)[] = [];
    for (let i = 0; i < extra.length; i += SCHEMA_OPS) schemaCalls.push(extra.slice(i, i + SCHEMA_OPS));
    const total = 1 + schemaCalls.length + chunks.length;
    let done = 0;
    yield { done, total };
    if (deps.cancelled()) return { created, problems, cancelled: true };
    const made = await deps.createDatabase(target, {
      title: titleOf(job.file.name),
      title_name: columns[0]!.name,
      properties: columns.slice(1, 1 + CREATE_PROPERTIES).map((c) => ({ name: c.name, type: 'rich_text' as const })),
    });
    const title = titleOf(job.file.name);
    const gone = async (): Promise<ImportResult> => {
      await trashOrReport(deps, made.id, title, problems);
      return { created: 0, problems, cancelled: true };
    };
    try {
      yield { done: ++done, total };
      let schema = made.schema;
      // The first schema call is built on the new database's own schema_version (review m7).
      let version = schemaCalls.length ? await deps.schemaVersion(made.id) : 0;
      for (const ops of schemaCalls) {
        if (deps.cancelled()) return await gone();
        const r = await deps.patchSchema(made.id, ops, version);
        schema = r.schema;
        version = r.schema_version;
        yield { done: ++done, total };
      }
      // Columns by position (P5-R77 I2): the title, then the properties in the order they were made.
      const ids = schema.properties.map((p) => p.id);
      if (ids.length !== header.length) throw new Error(m.unexpected);
      let start = 0;
      for (const chunk of chunks) {
        if (deps.cancelled()) return await gone();
        const r = await deps.importCells(made.id, ids, chunk);
        created += r.created;
        note(start, r.problems);
        start += chunk.length;
        yield { done: ++done, total };
      }
      return { created, problems };
    } catch (e) {
      // The new database goes; the reason in the reader's words, and a failed trash said too.
      const after: string[] = [];
      await trashOrReport(deps, made.id, title, after);
      throw new ImportRefused([reasonOf(e, m), ...after].join(' '));
    }
  } finally {
    release();
  }
}
