import {
  blocksToMarkdown,
  buttonTemplate,
  exportBlocks,
  fileRefs,
  fillRefTitles,
  isOwnFileUrl,
  refIds,
  safeFileName,
  safeName,
  titleHeading,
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
  /** The pages under rows (≤ 1,000 rows a call: those a CSV call flagged `has_pages`). */
  planRows(rows: string[], signal?: AbortSignal): Promise<ExportPlanPage[]>;
  /** `root`: the export's root (a page or a database): template content comes only when it is one (P6-R78). */
  pages(ids: string[], root: string, signal?: AbortSignal): Promise<{ pages: { id: string; title: string; content: unknown[] | null }[]; next: string | null }>;
  /** The ids the reader may export, with their titles (a body names pages by id only, P5b-R45; a bare list: no titles). */
  visible(ids: string[], root: string, signal?: AbortSignal): Promise<string[] | { visible: string[]; titles?: Record<string, string> }>;
  csv(db: string, body: { view?: string; link?: string; cursor?: string; stale_ok?: boolean; tz: string; locale: 'tr' | 'en' }, signal?: AbortSignal): Promise<ExportCsvAnswer>;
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
const PLAN_ROOTS = 1000;
/** Times a database's CSV may start again because its rows changed meanwhile; after that it reads on (review M7). */
const MAX_RESTARTS = 3;
/** A file's path in the archive stays within this many characters (Windows' 260 with room to unpack into; review M3). */
const MAX_PATH = 240;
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

const blocksOf = (content: unknown): Block[] => (Array.isArray(content) ? (content as Block[]) : []);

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
    // Every Markdown and CSV file counts against the cap, rows' files too, before any body is read (review I2).
    let files = plan.length;
    const count = (n: number) => {
      files += n;
      if (files > EXPORT_MAX_PAGES) throw new ExportTooLarge();
    };
    count(0);
    yield step();

    // --- layout: names per folder, children under their parent ---
    const used = new Map<string, Set<string>>();
    const usedIn = (dir: string) => used.get(dir) ?? (used.set(dir, new Set()), used.get(dir)!);
    const byId = new Map<string, Node>();
    const place = (p: { id: string; kind: Node['kind']; title: string }, at: string): Node => {
      // A deep folder gets shorter names; past that, the page goes to the top folder (review M3).
      const room = MAX_PATH - at.length - 5;
      const dir = room >= 16 ? at : '';
      const name = safeName(p.title, usedIn(dir), deps.text.untitled, Math.min(100, Math.max(16, room)));
      const node: Node = { id: p.id, kind: p.kind, title: p.title, dir, name, folder: `${dir}${name}/`, children: [] };
      usedIn(node.folder);
      byId.set(p.id, node);
      return node;
    };
    const childDir = (parent: Node) => (opts.folders || parent.kind === 'database' ? parent.folder : parent.dir);
    const [first, ...rest] = plan;
    const top = place(first!, '');
    // Breadth-first: a parent is placed before its children.
    const placeChildren = (list: ExportPlanPage[]) => {
      for (const p of list) {
        const parent = p.parent_id === null ? undefined : byId.get(p.parent_id);
        if (parent) parent.children.push(place(p, childDir(parent)));
      }
    };
    placeChildren(rest);

    // --- databases: CSV, and the rows that get their own file ---
    // Repeated until no new database turns up: a page under a row may hold a database of its own,
    // which the plan from rows lists (review N1). Every round counts against the same cap.
    const csvFiles = new Map<string, string>();
    const exported = new Set<string>();
    for (;;) {
      const fresh = [...byId.values()].filter((n) => n.kind === 'database' && !exported.has(n.id));
      if (fresh.length === 0) break;
      const withPages: string[] = [];
      for (const db of fresh) {
        exported.add(db.id);
        const own = 'database' in target && target.database === db.id && opts.db_scope === 'view';
        const view = own ? { ...(target.view ? { view: target.view } : {}), ...(target.link ? { link: target.link } : {}) } : {};
        let header: string[] = [];
        let text = '';
        let cursor: string | undefined;
        let restarts = 0;
        let rows: ExportCsvAnswer['rows'] = [];
        do {
          aborted(signal);
          total++;
          const a = await deps.csv(db.id, { ...view, ...(cursor ? { cursor } : {}), ...(restarts >= MAX_RESTARTS ? { stale_ok: true } : {}), tz: deps.tz, locale: deps.locale }, signal);
          if (a.restarted) {
            // Rows changed since the last call: this database starts again (review M7).
            restarts++;
            if (rowBodies) count(-rows.filter((r) => r.has_body || r.has_pages).length);
            text = '';
            rows = [];
          }
          if (a.header) header = a.header;
          text += a.csv;
          rows.push(...a.rows);
          if (rowBodies) count(a.rows.filter((r) => r.has_body || r.has_pages).length);
          cursor = a.next_cursor ?? undefined;
          yield step();
        } while (cursor);
        csvFiles.set(db.id, toCsv([header], { bom: true }) + text);
        if (rowBodies) {
          for (const r of rows) {
            if ((!r.has_body && !r.has_pages) || byId.has(r.id)) continue;
            db.children.push(place({ id: r.id, kind: 'row', title: r.title }, db.folder));
            if (r.has_pages && subpages) withPages.push(r.id);
          }
        }
      }
      // Pages under rows: planned from the rows the CSV flagged (review I2), counted before any body is read.
      for (let i = 0; i < withPages.length; i += PLAN_ROOTS) {
        aborted(signal);
        total++;
        const under = (await deps.planRows(withPages.slice(i, i + PLAN_ROOTS), signal)).filter((p) => !byId.has(p.id));
        count(under.length);
        placeChildren(under);
        yield step();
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
        const a = await deps.pages(chunk, root, signal);
        for (const p of a.pages) bodies.set(p.id, blocksOf(p.content));
        chunk = a.next === null ? [] : chunk.filter((id) => id >= a.next!);
      }
      yield step();
    }

    // --- which referenced pages the reader can see (F1): what the export holds, and what the server says ---
    const seen = new Set<string>(byId.keys());
    // Their titles (P5b-R45: a body keeps only ids): the exported pages' own, the others' as the server reads them.
    const titles = new Map<string, string>([...byId.values()].map((n) => [n.id, n.title]));
    const ask = [...new Set([...bodies.values()].flatMap((b) => refIds(b)))].filter((id) => !seen.has(id));
    for (let i = 0; i < ask.length; i += VISIBLE_IDS) {
      aborted(signal);
      total++;
      const answer = await deps.visible(ask.slice(i, i + VISIBLE_IDS), root, signal);
      const visible = new Set(Array.isArray(answer) ? answer : answer.visible);
      for (const id of visible) seen.add(id);
      // A title only for an id the server lists as visible: hidden == missing.
      if (!Array.isArray(answer)) for (const [id, title] of Object.entries(answer.titles ?? {})) if (visible.has(id)) titles.set(id, title);
      yield step();
    }

    // --- files ---
    const entries: ZipEntry[] = [];
    const problems: string[] = [];
    const filePaths = new Map<string, Map<string, string>>();
    if (opts.files) {
      let bytes = 0;
      // Each file once (review M5): kept beside the first page that shows it, the others link there.
      const jobs = new Map<string, { node: Node; name: string; pages: string[] }>();
      for (const node of byId.values()) {
        const blocks = bodies.get(node.id);
        if (!blocks) continue;
        const names = mediaNames(blocks);
        // Only a file of this workspace, by its exact address, is fetched (review M4).
        for (const url of fileRefs(blocks)) {
          if (!isOwnFileUrl(url)) continue;
          const job = jobs.get(url);
          if (job) job.pages.push(node.id);
          else jobs.set(url, { node, name: names.get(url) ?? url.split('/').pop()!, pages: [node.id] });
        }
      }
      total += jobs.size;
      for (const [url, job] of jobs) {
        aborted(signal);
        try {
          const data = await deps.file(url, signal);
          bytes += data.length;
          if (bytes > EXPORT_MAX_FILE_BYTES) throw new ExportTooLarge();
          // Within MAX_PATH as the pages are (review O1): a shorter name, or with too little room the top folder.
          const room = MAX_PATH - job.node.folder.length;
          const folder = room >= 16 ? job.node.folder : top.folder;
          const path = folder + safeFileName(job.name, usedIn(folder), deps.text.untitled, Math.min(100, MAX_PATH - folder.length));
          for (const id of job.pages) (filePaths.get(id) ?? (filePaths.set(id, new Map()), filePaths.get(id)!)).set(url, path);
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
        const blocks = exportBlocks(fillRefTitles(bodies.get(n.id) ?? [], (id) => (seen.has(id) ? titles.get(id) : undefined)), {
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
        texts.push({ path: pathOf(n), data: enc.encode(`${titleHeading(n.title || deps.text.untitled)}\n\n${md}${md ? '\n' : ''}`), mtime: new Date() });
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
