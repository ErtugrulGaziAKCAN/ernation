import {
  blocksToMarkdown,
  buttonTemplate,
  exportBlocks,
  fileRefs,
  refIds,
  safeFileName,
  safeName,
  toCsv,
  zipParts,
  ZipTooLarge,
  type Block,
  type ZipEntry,
} from '@ernation/shared';
import type { ExportCsvAnswer, ExportPlanPage } from '../api';
import { startIoJob } from '../shell/leave-guard';

// An export, built in the browser (Plan 6 Task 9): the server answers what the reader may see
// (POST /api/export/plan, /pages, /visible and /api/databases/:id/export) and the files
// (GET /api/files/…); here they become Markdown and CSV files and, when there is more than one, a
// store-only ZIP. Layout: `Title.md`; with `folders`, sub-pages in `Title/Child.md` (flat without);
// a page's files in `Title/<file>`; a database as `DB.csv` and its rows' bodies as `DB/<row>.md`.

export type ExportOptions = { subpages: boolean; folders: boolean; files: boolean; db_scope: 'view' | 'all'; row_bodies: boolean };
/** What to export: a page with what is under it, or a database (`view`: its current view, `link`: of that linked view block). */
export type ExportTarget = { page: string } | { database: string; view?: string; link?: string };
export type { ExportCsvAnswer, ExportPlanPage };
export type ExportDeps = {
  plan(root: string, subpages: boolean, signal?: AbortSignal): Promise<ExportPlanPage[]>;
  pages(ids: string[], signal?: AbortSignal): Promise<{ pages: { id: string; title: string; content_json: string | null }[]; next: string | null }>;
  visible(ids: string[], signal?: AbortSignal): Promise<string[]>;
  csv(db: string, body: { view?: string; link?: string; cursor?: string; tz: string; locale: 'tr' | 'en' }, signal?: AbortSignal): Promise<ExportCsvAnswer>;
  file(url: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** The workspace's address, for pages and files the export does not hold. */
  origin: string;
  tz: string;
  locale: 'tr' | 'en';
  text: { inaccessible: string; untitled: string };
  /** "İptal": every request stops. */
  signal?: AbortSignal;
};
export type ExportResult = { blob: Blob; name: string; problems: string[] };

/** Caps (O): pages (the server's 5,000) and the bytes of the files an export carries. */
export const EXPORT_MAX_PAGES = 5000;
export const EXPORT_MAX_FILE_BYTES = 500 * 1024 * 1024;

/** Over a cap: the dialog says so and nothing is downloaded. */
export class ExportTooLarge extends Error {
  constructor() {
    super('export_too_large');
    this.name = 'ExportTooLarge';
  }
}

const PAGE_IDS = 50;
const VISIBLE_IDS = 1000;
const FILES = '/api/files/';
const MEDIA: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf']);
const MIME: Record<string, string> = { md: 'text/markdown;charset=utf-8', csv: 'text/csv;charset=utf-8' };

/** One file of the export. */
type Node = {
  id: string;
  kind: 'page' | 'database' | 'row';
  title: string;
  /** The folder the file sits in ('' or 'a/b/'), and its name without the extension. */
  dir: string;
  name: string;
  /** Its own folder (files, and with `folders` its children). */
  folder: string;
  children: Node[];
};

/** `to` relative to folder `fromDir`. */
function relative(fromDir: string, to: string): string {
  const from = fromDir.split('/').filter(Boolean);
  const path = to.split('/');
  let i = 0;
  while (i < from.length && i < path.length - 1 && from[i] === path[i]) i++;
  return [...Array<string>(from.length - i).fill('..'), ...path.slice(i)].join('/');
}

/** The media file names of a body (button templates included), by address: the first name wins. */
function mediaNames(blocks: Block[], out = new Map<string, string>()): Map<string, string> {
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const url = b.props?.url;
    if (MEDIA.has(b.type) && typeof url === 'string' && typeof b.props.name === 'string' && b.props.name && !out.has(url)) out.set(url, b.props.name);
    if (b.type === 'button') mediaNames(buttonTemplate(b), out);
    if (Array.isArray(b.children)) mediaNames(b.children, out);
  }
  return out;
}

function parseBody(json: string | null): Block[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as Block[]) : [];
  } catch {
    return [];
  }
}

const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
};

/**
 * Runs an export: it yields its progress (`done` of `total` steps: the plan, body chunks,
 * visibility checks, files and CSV calls) and returns the file to save. It holds the leave guard
 * (F29) until it ends, fails or is stopped (`signal`, or the generator's `return`).
 */
export async function* runExport(target: ExportTarget, opts: ExportOptions, deps: ExportDeps): AsyncGenerator<{ done: number; total: number }, ExportResult> {
  const release = startIoJob();
  try {
    const { signal } = deps;
    let done = 0;
    let total = 1;
    const step = () => ({ done: ++done, total: Math.max(total, done) });
    const root = 'page' in target ? target.page : target.database;
    // Rows' own files (and the pages under rows): asked for in a database's window, and in a page's
    // with its sub-pages (Notion writes a database's row pages beside its CSV).
    const rowBodies = 'page' in target ? opts.subpages : opts.row_bodies;
    const subpages = 'page' in target ? opts.subpages : opts.row_bodies;
    const plan = await deps.plan(root, subpages, signal);
    aborted(signal);
    if (plan.length > EXPORT_MAX_PAGES) throw new ExportTooLarge();
    yield step();

    // --- layout: names per folder, children under their parent ---
    const used = new Map<string, Set<string>>();
    const usedIn = (dir: string) => used.get(dir) ?? (used.set(dir, new Set()), used.get(dir)!);
    const byId = new Map<string, Node>();
    const place = (p: { id: string; kind: Node['kind']; title: string }, dir: string): Node => {
      const name = safeName(p.title, usedIn(dir), deps.text.untitled);
      const node: Node = { id: p.id, kind: p.kind, title: p.title, dir, name, folder: `${dir}${name}/`, children: [] };
      usedIn(node.folder);
      byId.set(p.id, node);
      return node;
    };
    const childDir = (parent: Node) => (opts.folders || parent.kind === 'database' ? parent.folder : parent.dir);
    const [first, ...rest] = plan;
    const top = place(first!, '');
    // Breadth-first: a parent is placed before its children; a page under a row waits for its row.
    const underRows: ExportPlanPage[] = [];
    const placeChildren = (list: ExportPlanPage[]) => {
      const waiting: ExportPlanPage[] = [];
      for (const p of list) {
        const parent = p.parent_id === null ? undefined : byId.get(p.parent_id);
        if (parent) parent.children.push(place(p, childDir(parent)));
        else waiting.push(p);
      }
      return waiting;
    };
    underRows.push(...placeChildren(rest));

    // --- databases: CSV, and the rows that get their own file ---
    const csvFiles = new Map<string, string>();
    for (const db of [...byId.values()].filter((n) => n.kind === 'database')) {
      const own = 'database' in target && target.database === db.id && opts.db_scope === 'view';
      const view = own ? { ...(target.view ? { view: target.view } : {}), ...(target.link ? { link: target.link } : {}) } : {};
      let header: string[] = [];
      let text = '';
      let cursor: string | undefined;
      const rows: ExportCsvAnswer['rows'] = [];
      do {
        aborted(signal);
        total++;
        const a = await deps.csv(db.id, { ...view, ...(cursor ? { cursor } : {}), tz: deps.tz, locale: deps.locale }, signal);
        if (a.header) header = a.header;
        text += a.csv;
        rows.push(...a.rows);
        cursor = a.next_cursor ?? undefined;
        yield step();
      } while (cursor);
      csvFiles.set(db.id, toCsv([header], { bom: true }) + text);
      if (rowBodies) {
        const withPages = new Set(underRows.map((p) => p.parent_id));
        for (const r of rows) if (r.has_body || withPages.has(r.id)) db.children.push(place({ id: r.id, kind: 'row', title: r.title }, db.folder));
      }
    }
    // Pages under rows: only under a row that got its own file.
    if (underRows.length) {
      let left = underRows;
      for (let n = 0; left.length && n < 100; n++) {
        const before = left.length;
        left = placeChildren(left);
        if (left.length === before) break;
      }
    }

    // --- bodies ---
    const bodies = new Map<string, Block[]>();
    const want = [...byId.values()].filter((n) => n.kind !== 'database').map((n) => n.id).sort();
    total += Math.ceil(want.length / PAGE_IDS);
    for (let i = 0; i < want.length; i += PAGE_IDS) {
      let chunk = want.slice(i, i + PAGE_IDS);
      while (chunk.length) {
        aborted(signal);
        const a = await deps.pages(chunk, signal);
        for (const p of a.pages) bodies.set(p.id, parseBody(p.content_json));
        chunk = a.next === null ? [] : chunk.filter((id) => id >= a.next!);
      }
      yield step();
    }

    // --- which referenced pages the reader can see (F1): what the export holds, and what the server says ---
    const seen = new Set<string>(byId.keys());
    const ask = [...new Set([...bodies.values()].flatMap((b) => refIds(b)))].filter((id) => !seen.has(id));
    for (let i = 0; i < ask.length; i += VISIBLE_IDS) {
      aborted(signal);
      total++;
      for (const id of await deps.visible(ask.slice(i, i + VISIBLE_IDS), signal)) seen.add(id);
      yield step();
    }

    // --- files ---
    const entries: ZipEntry[] = [];
    const problems: string[] = [];
    const filePaths = new Map<string, Map<string, string>>();
    if (opts.files) {
      let bytes = 0;
      const jobs: { node: Node; url: string; name: string }[] = [];
      for (const node of byId.values()) {
        const blocks = bodies.get(node.id);
        if (!blocks) continue;
        const names = mediaNames(blocks);
        for (const url of fileRefs(blocks)) if (url.startsWith(FILES)) jobs.push({ node, url, name: names.get(url) ?? url.split('/').pop()! });
      }
      total += jobs.length;
      for (const job of jobs) {
        aborted(signal);
        try {
          const data = await deps.file(job.url, signal);
          bytes += data.length;
          if (bytes > EXPORT_MAX_FILE_BYTES) throw new ExportTooLarge();
          const path = job.node.folder + safeFileName(job.name, usedIn(job.node.folder), deps.text.untitled);
          (filePaths.get(job.node.id) ?? (filePaths.set(job.node.id, new Map()), filePaths.get(job.node.id)!)).set(job.url, path);
          entries.push({ path, data, mtime: new Date() });
        } catch (e) {
          if (e instanceof ExportTooLarge || signal?.aborted) throw e;
          problems.push(job.name);
        }
        yield step();
      }
    }

    // --- Markdown and CSV ---
    const enc = new TextEncoder();
    const texts: ZipEntry[] = [];
    const pathOf = (n: Node) => `${n.dir}${n.name}.${n.kind === 'database' ? 'csv' : 'md'}`;
    const written = new Set<string>();
    const write = (n: Node) => {
      written.add(n.id);
      if (n.kind === 'database') {
        texts.push({ path: pathOf(n), data: enc.encode(csvFiles.get(n.id) ?? ''), mtime: new Date() });
      } else {
        const files = filePaths.get(n.id);
        const blocks = exportBlocks(bodies.get(n.id) ?? [], {
          origin: deps.origin,
          visible: (id) => seen.has(id),
          pagePath: (id) => {
            const to = byId.get(id);
            return to && to.kind !== 'database' ? relative(n.dir, pathOf(to)) : null;
          },
          databasePath: (id) => {
            const to = byId.get(id);
            return to?.kind === 'database' ? relative(n.dir, pathOf(to)) : null;
          },
          filePath: (url) => {
            const path = files?.get(url);
            return path === undefined ? null : relative(n.dir, path);
          },
          inaccessible: deps.text.inaccessible,
        });
        const md = blocksToMarkdown(blocks);
        texts.push({ path: pathOf(n), data: enc.encode(`# ${n.title || deps.text.untitled}\n\n${md}${md ? '\n' : ''}`), mtime: new Date() });
      }
      for (const c of n.children) write(c);
    };
    write(top);
    for (const n of byId.values()) if (!written.has(n.id)) write(n);
    const all = [...texts, ...entries];
    aborted(signal);
    if (all.length === 1) {
      const one = all[0]!;
      const ext = one.path.split('.').pop()!;
      return { blob: new Blob([one.data as BlobPart], { type: MIME[ext] ?? 'application/octet-stream' }), name: one.path, problems };
    }
    let parts: Uint8Array[];
    try {
      parts = zipParts(all);
    } catch (e) {
      if (e instanceof ZipTooLarge) throw new ExportTooLarge();
      throw e;
    }
    return { blob: new Blob(parts as BlobPart[], { type: 'application/zip' }), name: `${top.name}.zip`, problems };
  } finally {
    release();
  }
}

/** Saves `result` through an `<a download>` (the desktop app's Save dialog offers zip, csv and md: Task 7's FILTERS). */
export function downloadExport(result: ExportResult): void {
  const url = URL.createObjectURL(result.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = result.name;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
