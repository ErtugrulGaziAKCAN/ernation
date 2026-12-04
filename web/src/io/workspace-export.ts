import {
  blocksToMarkdown,
  buttonTemplate,
  exportBlocks,
  fileRefs,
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
import { api, type ExportCsvAnswer, type WorkspacePlanPage, type WorkspacePlanSpace } from '../api';
import { getLocale, messages, type Locale } from '../i18n';
import { startIoJob } from '../shell/leave-guard';

// The whole-workspace export (Plan 9 Task 7, P9-R76/F21), built in the browser for the owner. The
// plan comes from its one route (POST /api/export/workspace/plan: every page the owner can open,
// templates out); everything else goes through Plan 6's export routes unchanged: bodies through
// /api/export/pages, references to pages outside the plan through /api/export/visible (a page the
// owner cannot open is written as "Erişilemeyen sayfa", P6 F1), each database's CSV through
// /api/databases/:id/export with every row (`db_scope: 'all'`, no view), files through /api/files.
//
// Layout: `<Çalışma alanı>/<Teamspace>/<Sayfa>.md`, `<Çalışma alanı>/Özel/…`, a page shared with
// the owner from someone's private section under `Paylaşılanlar/`, an archived teamspace as
// `<Teamspace> (arşiv)`; sub-pages in `<Sayfa>/` (with `folders`) or beside it; a database as
// `DB.csv` with its rows' pages in `DB/<satır>.md` (a row with a body or pages under it); a page's
// files in its own folder. The parts are planned before the first is written: pages in plan order
// are packed by their planned bytes into parts of ≤ 480 MB, so the part count is known from the
// start. Every part has the same root folder: extracting them into one folder rebuilds the tree.
// Part 1 holds OKUBENI.txt / README.txt saying so.

export type WorkspaceExportOptions = { files: boolean; folders: boolean };
export type WorkspaceExportDeps = {
  /** A folder to write the parts into (`showDirectoryPicker`; Chromium and the desktop app); null: download them. */
  pickDirectory?: () => Promise<FileSystemDirectoryHandle | null>;
  /** Saves one part (an `<a download>`; the desktop app's Save dialog names the part, F35). */
  download(blob: Blob, name: string): void;
  /** "İptal": every request stops. */
  signal?: AbortSignal;
  /** The workspace's name: the root folder (the app's name when unset). */
  workspace?: string | null;
  /** For the CSVs' dates (the reader's zone) and the parts' names. */
  tz?: string;
  locale?: Locale;
  now?: Date;
};
export type WorkspaceExportProgress = { done: number; total: number; part: number };
export type WorkspaceExportResult = { parts: number; problems: string[] };

/** A part's size (O), and the planned bytes packed into one: room for what the plan does not count (CSV text, Markdown written from blocks). */
export const EXPORT_PART_BYTES = 500 * 1024 * 1024;
export const PART_PLANNED_BYTES = 480 * 1024 * 1024;
/** Markdown and CSV files one part holds at most: room in a ZIP's 65,535 entries for their files. */
const PART_MAX_NODES = 20_000;
const PAGE_IDS = 50;
const VISIBLE_IDS = 1000;
/** Times a database's CSV may start again because its rows changed meanwhile; after that it reads on (Plan 6 review M7). */
const MAX_RESTARTS = 3;
/** A file's path in the archive stays within this many characters (Windows' 260 with room to unpack into; Plan 6 review M3). */
const MAX_PATH = 240;
const MEDIA: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf']);

type Node = {
  id: string;
  kind: 'page' | 'database' | 'row';
  title: string;
  /** The folder its file sits in ('a/b/'), and its name without the extension. */
  dir: string;
  name: string;
  /** Its own folder (its files, and with `folders` its children). */
  folder: string;
  /** Its space's folder: where a page goes when its own folder would pass MAX_PATH. */
  space: string;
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

const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
};

const zone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/** `ErNation-YYYY-MM-DD-parca-<n>-<total>.zip` (the local date; the desktop app's Save dialog reads it, F35). */
export function partName(now: Date, n: number, total: number): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return `ErNation-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-parca-${n}-${total}.zip`;
}

/** Writes `blob` as `name` into the chosen folder. */
async function writeInto(dir: FileSystemDirectoryHandle, name: string, blob: Blob): Promise<void> {
  const file = await dir.getFileHandle(name, { create: true });
  const out = await file.createWritable();
  try {
    await out.write(blob);
  } finally {
    await out.close();
  }
}

/** Over the ZIP format's limits: the same refusal the server gives for too many pages. */
const tooLarge = () => Object.assign(new Error('export_too_large'), { code: 'export_too_large', params: { max: 50_000 } });

/**
 * Runs the whole-workspace export: it yields its progress (`done` of `total` pages and databases,
 * in `part`) and returns the parts written and the files it could not read (skipped and listed).
 * It holds the leave guard (Plan 6 F29) until it ends, fails or is stopped (`signal`, or the
 * generator's `return`).
 */
export async function* runWorkspaceExport(opts: WorkspaceExportOptions, deps: WorkspaceExportDeps): AsyncGenerator<WorkspaceExportProgress, WorkspaceExportResult> {
  const release = startIoJob();
  try {
    const { signal } = deps;
    const m = messages();
    const t = m.workspaceExport;
    const locale = deps.locale ?? getLocale();
    const tz = deps.tz ?? zone();
    const now = deps.now ?? new Date();
    const origin = typeof location === 'undefined' ? '' : location.origin;
    // The folder first, while the click that started the export still counts as the user's gesture.
    const dir = deps.pickDirectory ? await deps.pickDirectory() : null;
    aborted(signal);

    // --- the plan, in pages of 2,000 ---
    const plan: WorkspacePlanPage[] = [];
    let spaces: WorkspacePlanSpace[] = [];
    let cursor: string | null = null;
    do {
      const a = await api.export.workspacePlan(cursor, signal);
      aborted(signal);
      if (a.spaces) spaces = a.spaces;
      plan.push(...a.pages);
      cursor = a.next;
      yield { done: 0, total: plan.length, part: 1 };
    } while (cursor);

    // --- layout: the root, a folder per space, children under their parent ---
    const used = new Map<string, Set<string>>();
    const usedIn = (folder: string) => used.get(folder) ?? (used.set(folder, new Set()), used.get(folder)!);
    const root = `${safeName(deps.workspace ?? '', new Set(), m.appName)}/`;
    usedIn(root).add(t.readmeName.toLowerCase());
    const folderIn = (title: string) => {
      const name = safeName(title, usedIn(root), m.untitled);
      return `${root}${name}/`;
    };
    const spaceFolders = new Map<string, string>();
    for (const s of spaces) {
      spaceFolders.set(s.id, folderIn(s.kind === 'private' ? m.sidebar.private : s.archived ? t.archived(s.name) : s.name));
    }
    let sharedFolder: string | null = null;
    // A page whose space the owner may not know (shared with them from someone's private section).
    const spaceOf = (id: string | null) => (id !== null && spaceFolders.get(id)) || (sharedFolder ??= folderIn(m.sidebar.shared));

    const planned = new Map(plan.map((p) => [p.id, p]));
    const kids = new Map<string, WorkspacePlanPage[]>();
    const tops: WorkspacePlanPage[] = [];
    for (const p of plan) {
      if (p.parent_id !== null && planned.has(p.parent_id)) (kids.get(p.parent_id) ?? (kids.set(p.parent_id, []), kids.get(p.parent_id)!)).push(p);
      else tops.push(p);
    }
    // A row gets its own file when its body holds something or pages are under it (Plan 6's `has_body`/`has_pages`).
    const ownFile = (p: WorkspacePlanPage) => p.kind !== 'row' || p.bytes > 0 || kids.has(p.id);
    const nodes = new Map<string, Node>();
    const place = (p: WorkspacePlanPage, at: string, space: string): Node => {
      // A deep folder gets shorter names; past that, the page goes to its space's folder (Plan 6 review M3).
      const room = MAX_PATH - at.length - 5;
      const dirOf = room >= 16 ? at : space;
      const name = safeName(p.title, usedIn(dirOf), m.untitled, Math.min(100, Math.max(16, MAX_PATH - dirOf.length - 5)));
      const node: Node = { id: p.id, kind: p.kind, title: p.title, dir: dirOf, name, folder: `${dirOf}${name}/`, space };
      usedIn(node.folder);
      nodes.set(p.id, node);
      return node;
    };
    // Breadth-first from the tops (plan order is by id, so a child may come before its parent).
    const queue: [WorkspacePlanPage, string, string][] = tops.filter(ownFile).map((p) => [p, spaceOf(p.space_id), spaceOf(p.space_id)]);
    for (let i = 0; i < queue.length; i++) {
      const [p, at, space] = queue[i]!;
      const node = place(p, at, space);
      const childDir = opts.folders || node.kind === 'database' ? node.folder : node.dir;
      for (const c of kids.get(p.id) ?? []) if (ownFile(c)) queue.push([c, childDir, space]);
    }

    // --- parts: planned before the first is written ---
    const parts: { nodes: Node[]; bytes: number }[] = [];
    for (const p of plan) {
      const node = nodes.get(p.id);
      if (!node) continue;
      const last = parts.at(-1);
      if (!last || (last.nodes.length > 0 && (last.bytes + p.bytes > PART_PLANNED_BYTES || last.nodes.length >= PART_MAX_NODES))) parts.push({ nodes: [node], bytes: p.bytes });
      else {
        last.nodes.push(node);
        last.bytes += p.bytes;
      }
    }
    if (parts.length === 0) parts.push({ nodes: [], bytes: 0 });
    const total = nodes.size;
    let done = 0;

    const pathOf = (n: Node) => `${n.dir}${n.name}.${n.kind === 'database' ? 'csv' : 'md'}`;
    const enc = new TextEncoder();
    const problems: string[] = [];
    // Answers of /api/export/visible, kept across parts; every planned page is one the owner can open.
    const visible = new Map<string, boolean>();

    for (const [i, part] of parts.entries()) {
      const partNo = i + 1;
      const mtime = new Date();
      const entries: ZipEntry[] = [];
      if (i === 0) entries.push({ path: root + t.readmeName, data: enc.encode(t.readme(parts.length)), mtime });

      // --- bodies (Plan 6's route: ≤ 50 ids, ≤ 1.5 MB a call) ---
      const bodies = new Map<string, Block[]>();
      const want = part.nodes.filter((n) => n.kind !== 'database').map((n) => n.id).sort();
      for (let k = 0; k < want.length; k += PAGE_IDS) {
        let chunk = want.slice(k, k + PAGE_IDS);
        const size = chunk.length;
        while (chunk.length) {
          aborted(signal);
          const a = await api.export.pages(chunk, signal);
          for (const p of a.pages) bodies.set(p.id, Array.isArray(p.content) ? (p.content as Block[]) : []);
          chunk = a.next === null ? [] : chunk.filter((id) => id >= a.next!);
        }
        done += size;
        yield { done, total, part: partNo };
      }

      // --- which referenced pages outside the plan the owner can open (P6 F1) ---
      const ask = [...new Set([...bodies.values()].flatMap((b) => refIds(b)))].filter((id) => !planned.has(id) && !visible.has(id));
      for (let k = 0; k < ask.length; k += VISIBLE_IDS) {
        aborted(signal);
        const chunk = ask.slice(k, k + VISIBLE_IDS);
        const seen = new Set(await api.export.visible(chunk, signal));
        for (const id of chunk) visible.set(id, seen.has(id));
      }

      // --- files, next to their page (each once a part; a failed one is skipped and listed) ---
      const filePaths = new Map<string, Map<string, string>>();
      if (opts.files) {
        const jobs = new Map<string, { node: Node; name: string; pages: string[] }>();
        for (const node of part.nodes) {
          const blocks = bodies.get(node.id);
          if (!blocks) continue;
          const names = mediaNames(blocks);
          for (const url of fileRefs(blocks)) {
            if (!isOwnFileUrl(url)) continue;
            const job = jobs.get(url);
            if (job) job.pages.push(node.id);
            else jobs.set(url, { node, name: names.get(url) ?? url.split('/').pop()!, pages: [node.id] });
          }
        }
        for (const [url, job] of jobs) {
          aborted(signal);
          try {
            const data = await api.export.file(url, signal);
            const room = MAX_PATH - job.node.folder.length;
            const folder = room >= 16 ? job.node.folder : job.node.space;
            const path = folder + safeFileName(job.name, usedIn(folder), m.untitled, Math.min(100, MAX_PATH - folder.length));
            for (const id of job.pages) (filePaths.get(id) ?? (filePaths.set(id, new Map()), filePaths.get(id)!)).set(url, path);
            entries.push({ path, data, mtime });
          } catch (e) {
            if (signal?.aborted) throw e;
            problems.push(job.name);
          }
        }
      }

      // --- databases: every row the owner can open (db_scope 'all': no view), 1,000 a call ---
      for (const db of part.nodes.filter((n) => n.kind === 'database')) {
        let header: string[] = [];
        let text = '';
        let restarts = 0;
        let next: string | undefined;
        do {
          aborted(signal);
          const a: ExportCsvAnswer = await api.export.csv(db.id, { ...(next ? { cursor: next } : {}), ...(restarts >= MAX_RESTARTS ? { stale_ok: true } : {}), tz, locale }, signal);
          if (a.restarted) {
            restarts++;
            text = '';
          }
          if (a.header) header = a.header;
          text += a.csv;
          next = a.next_cursor ?? undefined;
        } while (next);
        entries.push({ path: pathOf(db), data: enc.encode(toCsv([header], { bom: true }) + text), mtime });
        done++;
        yield { done, total, part: partNo };
      }

      // --- Markdown ---
      for (const n of part.nodes) {
        if (n.kind === 'database') continue;
        const files = filePaths.get(n.id);
        const blocks = exportBlocks(bodies.get(n.id) ?? [], {
          origin,
          visible: (id) => planned.has(id) || visible.get(id) === true,
          pagePath: (id) => {
            const to = nodes.get(id);
            return to && to.kind !== 'database' ? relative(n.dir, pathOf(to)) : null;
          },
          databasePath: (id) => {
            const to = nodes.get(id);
            return to?.kind === 'database' ? relative(n.dir, pathOf(to)) : null;
          },
          filePath: (url) => {
            const path = files?.get(url);
            return path === undefined ? null : relative(n.dir, path);
          },
          inaccessible: m.exportDialog.inaccessible,
        });
        const md = blocksToMarkdown(blocks);
        entries.push({ path: pathOf(n), data: enc.encode(`${titleHeading(n.title || m.untitled)}\n\n${md}${md ? '\n' : ''}`), mtime });
      }

      // --- the part, saved before the next is read ---
      aborted(signal);
      let zip: Uint8Array[];
      try {
        zip = zipParts(entries);
      } catch (e) {
        if (e instanceof ZipTooLarge) throw tooLarge();
        throw e;
      }
      const blob = new Blob(zip as BlobPart[], { type: 'application/zip' });
      const name = partName(now, partNo, parts.length);
      if (dir) await writeInto(dir, name, blob);
      else deps.download(blob, name);
      yield { done, total, part: partNo };
    }
    return { parts: parts.length, problems };
  } finally {
    release();
  }
}
