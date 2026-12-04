import {
  blocksToMarkdown,
  buttonTemplate,
  displayText,
  exportBlocks,
  fileRefs,
  fillRefTitles,
  isOwnFileUrl,
  nameKey,
  refIds,
  safeFileName,
  safeName,
  titleHeading,
  toCsv,
  zipParts,
  ZipTooLarge,
  type Block,
  type DisplayCtx,
  type PropertyDef,
  type ZipEntry,
} from '@ernation/shared';
import { api, type DbRow, type ExportCsvAnswer, type RowProperties, type WorkspacePlan, type WorkspacePlanPage, type WorkspacePlanSpace } from '../api';
import { getLocale, messages, type Locale } from '../i18n';
import { startIoJob } from '../shell/leave-guard';

// The whole-workspace export (Plan 9 Task 7, P9-R76/F21), built in the browser for the owner. The
// plan comes from its one route (POST /api/export/workspace/plan: every page the owner can open,
// templates and archived teamspaces out); everything else goes through the app's routes unchanged:
// bodies through /api/export/pages, references to pages outside the plan through
// /api/export/visible (a page the owner cannot open is written as "Erişilemeyen sayfa", P6 F1),
// each database's CSV through /api/databases/:id/export with every row (`db_scope: 'all'`, no
// view), files through /api/files, and the properties of a row whose database the owner cannot
// open through GET /api/pages/:id/properties (review F4).
//
// Layout: `<Çalışma alanı>/<Teamspace>/<Sayfa>.md`, `<Çalışma alanı>/Özel/…`, a page shared with
// the owner from someone's private section under `Paylaşılanlar/`; sub-pages in `<Sayfa>/` (with
// `folders`) or beside it; a database as `DB.csv` with its rows' pages in `DB/<satır>.md` (a row
// with a body by Plan 6's rule, or pages under it); a page's files in its own folder. A page's and
// a database's file names are kept apart from the files beside them (review F2). The parts are
// planned before the first is written: pages in plan order are packed by their planned bytes and
// ZIP entries (without files, by their bodies alone), so the part count is known from the start.
// Every part has the same root folder: extracting them into one folder rebuilds the tree. Part 1
// holds OKUBENI.txt / README.txt saying so. A body, CSV or properties call is retried; one that
// still fails, a file that cannot be read and a file that does not fit its part are listed in
// HATALAR.txt / ERRORS.txt in the last part, and the export goes on (review F1, F8).

export type WorkspaceExportOptions = { files: boolean; folders: boolean };
/** A part's limits: planned bytes and entries it is packed to, and the hard bytes and entries it is held to. */
export type PartLimits = { plannedBytes: number; plannedEntries: number; bytes: number; entries: number };
export type WorkspaceExportDeps = {
  /** A folder to write the parts into (`showDirectoryPicker`; Chromium and the desktop app); null: download them. */
  pickDirectory?: () => Promise<FileSystemDirectoryHandle | null>;
  /** Saves one part (an `<a download>`; the desktop app's Save dialog names the part, F35). */
  download(blob: Blob, name: string): void;
  /** "İptal": every request stops. */
  signal?: AbortSignal;
  /** The workspace's name: the root folder (the app's name when unset). */
  workspace?: string | null;
  /** For the CSVs' and properties' dates (the reader's zone) and the parts' names. */
  tz?: string;
  locale?: Locale;
  now?: Date;
  /** The first wait before a retry, doubled each time (ms; tests pass 0). */
  retryDelayMs?: number;
  /** Smaller limits for tests. */
  limits?: Partial<PartLimits>;
};
export type WorkspaceExportProgress = { done: number; total: number; part: number };
export type WorkspaceExportResult = { parts: number; problems: string[] };

/** A part's size (O). Parts are packed to 480 MB of planned bytes: room for what the plan does not count (CSV text, Markdown written from blocks). */
export const EXPORT_PART_BYTES = 500 * 1024 * 1024;
export const PART_PLANNED_BYTES = 480 * 1024 * 1024;
/** A ZIP holds 65,535 entries (no ZIP64): parts are packed to 65,000 and never pass 65,535. */
export const PART_PLANNED_ENTRIES = 65_000;
const ZIP_MAX_ENTRIES = 0xffff;
const LIMITS: PartLimits = { plannedBytes: PART_PLANNED_BYTES, plannedEntries: PART_PLANNED_ENTRIES, bytes: EXPORT_PART_BYTES, entries: ZIP_MAX_ENTRIES };
const PAGE_IDS = 50;
const VISIBLE_IDS = 1000;
/** A failed call is tried again this many times, after 1, 2 and 4 × `retryDelayMs` (review F8). */
const RETRIES = 3;
const RETRY_DELAY_MS = 1000;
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
  /** A row whose database is not in the export: written with its properties (review F4). */
  loose: boolean;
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

const abortError = (signal?: AbortSignal) => (signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortError(signal);
};

const wait = (ms: number, signal?: AbortSignal) =>
  ms <= 0
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => (clearTimeout(t), reject(abortError(signal))), { once: true });
      });

/** A failure worth trying again: the network, a timeout, 429 or a server error (a refusal is not). */
const retryable = (e: unknown) => {
  const status = (e as { status?: unknown })?.status;
  return typeof status !== 'number' || status === 0 || status === 429 || status >= 500;
};

/** `call`, tried again up to RETRIES times with doubling waits; a stop (`signal`) ends it at once. */
async function retried<T>(call: () => Promise<T>, signal: AbortSignal | undefined, delay: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (signal?.aborted || attempt >= RETRIES || !retryable(e)) throw e;
      await wait(delay * 2 ** attempt, signal);
    }
  }
}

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

/** The value of a property on a row: page fields for titles and times, else the row's values (database/cells `valueOf`). */
function valueOf(prop: PropertyDef, row: DbRow): unknown {
  switch (prop.type) {
    case 'title':
      return row.title;
    case 'created_time':
      return row.created_at;
    case 'last_edited_time':
      return row.edited_at;
    case 'created_by':
      return row.created_by;
    case 'last_edited_by':
      return row.edited_by;
    default:
      return row.values[prop.id];
  }
}

/** Text as a Markdown list item's plain text (no emphasis, links or HTML from a value). */
const mdText = (s: string) => s.replace(/\r?\n/g, ' ').replace(/([\\`*_[\]<>#|])/g, '\\$1');

/** A row's properties as a Markdown list, the title left out and empty values too; people by name, never by email. */
function propertyLines(props: RowProperties, ctx: DisplayCtx): string {
  const lines: string[] = [];
  for (const prop of props.database.schema.properties) {
    if (prop.type === 'title') continue;
    const text = displayText(prop, valueOf(prop, props.row), ctx);
    if (text) lines.push(`- ${mdText(prop.name)}: ${mdText(text)}`);
  }
  return lines.join('\n');
}

/**
 * Runs the whole-workspace export: it yields its progress (`done` of `total` pages and databases,
 * in `part`; `total` 0 while the plan is read, then fixed) and returns the parts written and the
 * problems listed in HATALAR.txt. It holds the leave guard (Plan 6 F29) until it ends, fails or is
 * stopped (`signal`, or the generator's `return`).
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
    const delay = deps.retryDelayMs ?? RETRY_DELAY_MS;
    const limits: PartLimits = { ...LIMITS, ...deps.limits };
    const origin = typeof location === 'undefined' ? '' : location.origin;
    const again = <T>(call: () => Promise<T>) => retried(call, signal, delay);
    // The folder first, while the click that started the export still counts as the user's gesture.
    const dir = deps.pickDirectory ? await deps.pickDirectory() : null;
    aborted(signal);

    // --- the plan, in pages of ≤ 2,000 (the total is not known yet: 0) ---
    const plan: WorkspacePlanPage[] = [];
    let spaces: WorkspacePlanSpace[] = [];
    let cursor: string | null = null;
    do {
      const after: string | null = cursor;
      const a: WorkspacePlan = await again(() => api.export.workspacePlan(after, signal));
      aborted(signal);
      if (a.spaces) spaces = a.spaces;
      plan.push(...a.pages);
      cursor = a.next;
      yield { done: 0, total: 0, part: 1 };
    } while (cursor);

    // --- layout: the root, a folder per space, children under their parent ---
    const used = new Map<string, Set<string>>();
    const usedIn = (folder: string) => used.get(folder) ?? (used.set(folder, new Set()), used.get(folder)!);
    /**
     * A page's or database's name in `dir`: its folder (`name`) and its file (`name` + `ext`) both
     * free there under the case fold (`nameKey`), so no file beside it takes either (review F2).
     */
    const reserve = (dir: string, title: string, ext: string, max = 100) => {
      const base = safeName(title, new Set(), m.untitled, max);
      const taken = usedIn(dir);
      for (let n = 1; ; n++) {
        const stem = n === 1 ? base : `${base} ${n}`;
        if (taken.has(nameKey(stem)) || taken.has(nameKey(stem + ext))) continue;
        taken.add(nameKey(stem));
        taken.add(nameKey(stem + ext));
        return stem;
      }
    };
    const root = `${safeName(deps.workspace ?? '', new Set(), m.appName)}/`;
    usedIn(root).add(nameKey(t.readmeName));
    usedIn(root).add(nameKey(t.errorsName));
    const folderIn = (title: string) => `${root}${reserve(root, title, '')}/`;
    const spaceFolders = new Map<string, string>();
    for (const s of spaces) spaceFolders.set(s.id, folderIn(s.kind === 'private' ? m.sidebar.private : s.name));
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
    // A row whose database is in the export gets its own file when its body holds something (Plan 6's
    // `has_body`, review F7) or pages are under it; one whose database is not always does (review F4).
    const loose = (p: WorkspacePlanPage) => p.kind === 'row' && !(p.parent_id !== null && planned.get(p.parent_id)?.kind === 'database');
    const ownFile = (p: WorkspacePlanPage) => p.kind !== 'row' || loose(p) || p.has_body === true || kids.has(p.id);
    const nodes = new Map<string, Node>();
    const place = (p: WorkspacePlanPage, at: string, space: string): Node => {
      // A deep folder gets shorter names; past that, the page goes to its space's folder (Plan 6 review M3).
      const room = MAX_PATH - at.length - 5;
      const dirOf = room >= 16 ? at : space;
      const name = reserve(dirOf, p.title, p.kind === 'database' ? '.csv' : '.md', Math.min(100, Math.max(16, MAX_PATH - dirOf.length - 8)));
      const node: Node = { id: p.id, kind: p.kind, title: p.title, dir: dirOf, name, folder: `${dirOf}${name}/`, space, loose: loose(p) };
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

    // --- parts: planned before the first is written, by bytes and by ZIP entries (review F1, F6) ---
    const parts: { nodes: Node[]; bytes: number; entries: number }[] = [];
    for (const p of plan) {
      const node = nodes.get(p.id);
      if (!node) continue;
      const bytes = opts.files ? p.bytes : Math.max(0, p.bytes - p.file_bytes);
      const entries = 1 + (opts.files ? p.files : 0);
      const last = parts.at(-1);
      if (!last || (last.nodes.length > 0 && (last.bytes + bytes > limits.plannedBytes || last.entries + entries > limits.plannedEntries))) {
        parts.push({ nodes: [node], bytes, entries });
      } else {
        last.nodes.push(node);
        last.bytes += bytes;
        last.entries += entries;
      }
    }
    if (parts.length === 0) parts.push({ nodes: [], bytes: 0, entries: 0 });
    const total = nodes.size;
    let done = 0;

    const pathOf = (n: Node) => `${n.dir}${n.name}.${n.kind === 'database' ? 'csv' : 'md'}`;
    const enc = new TextEncoder();
    const problems: string[] = [];
    // Answers of /api/export/visible, kept across parts; every planned page is one the owner can open.
    const visible = new Map<string, boolean>();
    // Titles of the pages a body names by id only (P5b-R45): the planned pages' own, the others' as the server reads them.
    const refTitles = new Map<string, string>(plan.map((p) => [p.id, p.title]));
    // People by name, never by email (Plan 6's CSV rule), read once for the rows written with their properties.
    let people: Map<string, { name: string; email: string }> | null = null;

    for (const [i, part] of parts.entries()) {
      const partNo = i + 1;
      const lastPart = partNo === parts.length;
      const mtime = new Date();
      const texts: ZipEntry[] = [];
      const files: ZipEntry[] = [];
      if (i === 0) texts.push({ path: root + t.readmeName, data: enc.encode(t.readme(parts.length)), mtime });

      // --- bodies (Plan 6's route: ≤ 50 ids, ≤ 1.5 MB a call); a chunk that keeps failing is asked id by id ---
      const bodies = new Map<string, Block[]>();
      const failedBodies = new Set<string>();
      const read = async (ids: string[]) => {
        let chunk = ids;
        while (chunk.length) {
          aborted(signal);
          const ask = chunk;
          const a = await again(() => api.export.pages(ask, null, signal));
          for (const p of a.pages) bodies.set(p.id, Array.isArray(p.content) ? (p.content as Block[]) : []);
          chunk = a.next === null ? [] : chunk.filter((id) => id >= a.next!);
        }
      };
      const want = part.nodes.filter((n) => n.kind !== 'database').map((n) => n.id).sort();
      for (let k = 0; k < want.length; k += PAGE_IDS) {
        const chunk = want.slice(k, k + PAGE_IDS);
        try {
          await read(chunk);
        } catch (e) {
          if (signal?.aborted) throw e;
          for (const id of chunk) {
            if (bodies.has(id)) continue;
            try {
              await read([id]);
            } catch (e2) {
              if (signal?.aborted) throw e2;
              failedBodies.add(id);
            }
          }
        }
        done += chunk.length;
        yield { done, total, part: partNo };
      }

      // --- which referenced pages outside the plan the owner can open (P6 F1); unanswered: not shown ---
      const ask = [...new Set([...bodies.values()].flatMap((b) => refIds(b)))].filter((id) => !planned.has(id) && !visible.has(id));
      let unchecked = 0;
      for (let k = 0; k < ask.length; k += VISIBLE_IDS) {
        aborted(signal);
        const chunk = ask.slice(k, k + VISIBLE_IDS);
        let seen: Set<string>;
        try {
          const answer = await again(() => api.export.visible(chunk, null, signal));
          seen = new Set(answer.visible);
          for (const [id, title] of Object.entries(answer.titles ?? {})) if (seen.has(id)) refTitles.set(id, title);
        } catch (e) {
          if (signal?.aborted) throw e;
          seen = new Set();
          unchecked += chunk.length;
        }
        for (const id of chunk) visible.set(id, seen.has(id));
      }
      if (unchecked) problems.push(t.failedVisible(unchecked));

      // --- rows written with their properties (their database is not in the export) ---
      const properties = new Map<string, string>();
      const looseRows = part.nodes.filter((n) => n.loose);
      if (looseRows.length && people === null) {
        try {
          people = new Map((await again(() => api.users())).map((u) => [u.id, { name: u.name, email: '' }]));
        } catch (e) {
          if (signal?.aborted) throw e;
          people = new Map();
        }
      }
      for (const n of looseRows) {
        aborted(signal);
        try {
          const props = await again(() => api.rowProperties(n.id, { tz, locale }));
          const users = new Map(people);
          for (const [id, name] of Object.entries(props.people ?? {})) users.set(id, { name, email: '' });
          properties.set(n.id, propertyLines(props, { locale, tz, now: Date.now(), users, titles: new Map(Object.entries(props.titles ?? {})) }));
        } catch (e) {
          if (signal?.aborted) throw e;
          problems.push(t.failedProps(pathOf(n)));
        }
      }

      // --- files, next to their page (each once a part); never past the part's entries or bytes (review F1) ---
      const filePaths = new Map<string, Map<string, string>>();
      if (opts.files) {
        // Room left for files: the Markdown and CSV files, OKUBENI.txt and HATALAR.txt come first.
        const room = limits.entries - part.nodes.length - (i === 0 ? 1 : 0) - 1;
        let fileBytes = 0;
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
          const space = MAX_PATH - job.node.folder.length;
          const folder = space >= 16 ? job.node.folder : job.node.space;
          if (files.length >= room) {
            problems.push(t.skippedFile(folder + job.name));
            continue;
          }
          let data: Uint8Array;
          try {
            data = await again(() => api.export.file(url, signal));
          } catch (e) {
            if (signal?.aborted) throw e;
            problems.push(t.failedFile(folder + job.name));
            continue;
          }
          if (fileBytes + data.length > limits.bytes) {
            problems.push(t.skippedFile(folder + job.name));
            continue;
          }
          fileBytes += data.length;
          const path = folder + safeFileName(job.name, usedIn(folder), m.untitled, Math.min(100, MAX_PATH - folder.length));
          for (const id of job.pages) (filePaths.get(id) ?? (filePaths.set(id, new Map()), filePaths.get(id)!)).set(url, path);
          files.push({ path, data, mtime });
        }
      }

      // --- databases: every row the owner can open (db_scope 'all': no view), 1,000 a call ---
      for (const db of part.nodes.filter((n) => n.kind === 'database')) {
        let header: string[] = [];
        let text = '';
        let restarts = 0;
        let next: string | undefined;
        try {
          do {
            aborted(signal);
            const body = { ...(next ? { cursor: next } : {}), ...(restarts >= MAX_RESTARTS ? { stale_ok: true } : {}), tz, locale };
            const a: ExportCsvAnswer = await again(() => api.export.csv(db.id, body, signal));
            if (a.restarted) {
              restarts++;
              text = '';
            }
            if (a.header) header = a.header;
            text += a.csv;
            next = a.next_cursor ?? undefined;
          } while (next);
          texts.push({ path: pathOf(db), data: enc.encode(toCsv([header], { bom: true }) + text), mtime });
        } catch (e) {
          if (signal?.aborted) throw e;
          problems.push(t.failedCsv(pathOf(db)));
        }
        done++;
        yield { done, total, part: partNo };
      }

      // --- Markdown ---
      for (const n of part.nodes) {
        if (n.kind === 'database') continue;
        if (failedBodies.has(n.id)) problems.push(t.failedPage(pathOf(n)));
        const own = filePaths.get(n.id);
        const blocks = exportBlocks(fillRefTitles(bodies.get(n.id) ?? [], (id) => (planned.has(id) || visible.get(id) === true ? refTitles.get(id) : undefined)), {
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
            const path = own?.get(url);
            return path === undefined ? null : relative(n.dir, path);
          },
          inaccessible: m.exportDialog.inaccessible,
        });
        // The title, a loose row's properties, then the body.
        const rest = [properties.get(n.id) ?? '', blocksToMarkdown(blocks)].filter(Boolean).join('\n\n');
        texts.push({ path: pathOf(n), data: enc.encode(`${titleHeading(n.title || m.untitled)}\n\n${rest}${rest ? '\n' : ''}`), mtime });
      }

      // --- what could not be exported, in the last part (review F8) ---
      if (lastPart && problems.length) texts.push({ path: root + t.errorsName, data: enc.encode(`${t.errorsHeader}\r\n\r\n${problems.join('\r\n')}\r\n`), mtime });

      // --- the part, saved before the next is read ---
      aborted(signal);
      let zip: Uint8Array[];
      try {
        zip = zipParts([...texts, ...files]);
      } catch (e) {
        // The limits above keep a part inside the format; this is a last guard with its own words.
        if (e instanceof ZipTooLarge) throw new Error(t.zipTooLarge);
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
