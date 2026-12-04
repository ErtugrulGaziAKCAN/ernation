// Extract (Plan 8 Task 7): walks the workspace from the inventory's roots through Notion's REST API
// (read-only, through `NotionClient`) and caches every object as raw JSON in the private run folder:
// `extract/<kind>/<id>.json` for users, pages (rows included), databases, data sources, block trees,
// comments, views and property items, and the files' bytes under `files/`.
//
// Resumable (P8-R66): Notion rounds `last_edited_time` down to the minute, so an object is skipped
// only when its `last_edited_time` is unchanged *and* the cached copy was read after that minute had
// passed (`readCovers`, with a minute's margin for clock skew); anything edited at or after the
// previous read's minute is read again. A failure after the client gives up is recorded in the ledger
// and the walk goes on — into the failed object's subtree too; a file that fails never hides its page.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError, type MigrateConfig } from '../config';
import type { Inventory } from '../inventory';
import type { Ledger } from '../ledger';
import type { NotionClient } from '../notion/client';
import type { NotionBlockTree, NotionComment, NotionPage } from '../notion/types';
import { childObjects, eachBlock, fetchBlockTree, isSyncedReference, richTextBlockIds } from './blocks';
import { extractPageComments, extractRowBlockComments } from './comments';
import { extractDatabase } from './databases';
import { FileStore, NOTION_FILE_HOSTS, type FileOwner } from './files';
import { extractUsers } from './users';

/** `row_order`: each data source's rows in Notion's default query order (P8-R87), written by a full read. */
export const EXTRACT_KINDS = ['users', 'pages', 'databases', 'data_sources', 'blocks', 'comments', 'views', 'property_items', 'row_order'] as const;
export type ExtractKind = (typeof EXTRACT_KINDS)[number];

/** `extract` exits with this when any object failed; the next run retries only those and changed ones. */
export const EXIT_EXTRACT_FAILED = 2;

export type ExtractCtx = {
  client: NotionClient;
  ledger: Ledger;
  /** The run folder (`runDir`). */
  dir: string;
  inventory: Inventory;
  config: MigrateConfig;
  /** Delta mode: rows are queried with `last_edited_time on_or_after since` (use `overlapSince`). */
  since?: string;
  /** Downloads Notion-hosted files (never with the Notion token); tests pass a fake. */
  fetchFile?: typeof fetch;
  /** Host suffixes files may come from; default `NOTION_FILE_HOSTS`. */
  fileHosts?: readonly string[];
  /** The local clock for read times; tests pass a fixed one. */
  now?: () => Date;
};

export type ExtractResult = { objects: number; files: number; bytes: number; failures: number; commentCalls: number };

/** Something the extract could not do and the report must name (`report/extract-notes.json`). */
export type ExtractNote = { key: string; id: string; detail?: string };
export const NOTES_FILE = 'extract-notes.json';
/** What this run reached (`report/extract-reached.json`): cached objects not listed were not seen (M6). */
export const REACHED_FILE = 'extract-reached.json';

/** A row whose blocks are known, for the row block-comment pass that runs after the walk (F21). */
export type RowBlocks = { row: string; database: string; blocks: string[] };

const MINUTE_MS = 60_000;
/** Margin for the Mac's clock against Notion's (P8-R66). */
export const CLOCK_SKEW_MS = MINUTE_MS;

/**
 * The earliest `last_edited_time` an edit made at or after `readAt` can carry: Notion rounds it down to
 * the minute, so it is `readAt`'s minute, less a minute for clock skew. Task 10's delta passes the
 * previous extract's start through this as `since`.
 */
export function overlapSince(readAt: string | Date): string {
  const ms = new Date(readAt).getTime();
  return new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS - CLOCK_SKEW_MS).toISOString();
}

/** Whether a read that started at `readAt` saw every edit an object with this `last_edited_time` can have. */
export function readCovers(edited: string, readAt: string): boolean {
  const e = Date.parse(edited);
  return Number.isFinite(e) && e < Date.parse(overlapSince(readAt));
}

/**
 * N3: the `since` for a delta after the last finished extract of this run folder —
 * `overlapSince(<its start>)` — or null when no extract has finished here.
 */
export async function deltaSince(dir: string): Promise<string | null> {
  try {
    const reached = JSON.parse(await readFile(join(dir, 'report', REACHED_FILE), 'utf8')) as { started?: unknown };
    return typeof reached.started === 'string' ? overlapSince(reached.started) : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

const LEFTOVER = /^(?:.+\.[0-9a-f-]{36}\.tmp|\.[0-9a-f-]{36}\.part)$/;

/**
 * N5: temporary files a killed run left behind (`*.<uuid>.tmp` from `writePrivate`, `.<uuid>.part`
 * from a download). The run lock guarantees no other process is writing them.
 */
export async function removeLeftovers(dir: string): Promise<string[]> {
  const folders = [join(dir, 'files'), join(dir, 'report'), ...EXTRACT_KINDS.map((k) => join(dir, 'extract', k))];
  const removed: string[] = [];
  for (const folder of folders) {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    for (const name of names) {
      if (!LEFTOVER.test(name)) continue;
      await rm(join(folder, name), { force: true });
      removed.push(join(folder, name));
    }
  }
  return removed;
}

export async function extract(ctx: ExtractCtx): Promise<ExtractResult> {
  const w = await Walk.open(ctx);
  await w.unit('extract:users', async () => {
    await extractUsers(w);
    return undefined;
  });
  for (const root of ctx.inventory.roots) w.enqueue(root.kind, root.id, 'root');
  for (let next = w.queue.shift(); next; next = w.queue.shift()) {
    if (next.kind === 'page') await walkPage(w, next.id);
    else await extractDatabase(w, next.id, next.via);
  }
  await extractRowBlockComments(w);
  await fillMissingSynced(w);
  await w.finish();
  return w.result();
}

export function extractExitCode(r: ExtractResult): number {
  return r.failures > 0 ? EXIT_EXTRACT_FAILED : 0;
}

/**
 * A plain page (not a row): its object and block tree (cached, and its sub-pages and databases queued,
 * before anything else can fail), then its comments; then its files as a unit of their own.
 */
async function walkPage(w: Walk, id: string): Promise<void> {
  const key = `extract:page:${id}`;
  const found: { tree?: NotionBlockTree[] } = {};
  await w.unit(key, async () => {
    const page = await w.client.get<NotionPage>(`/v1/pages/${id}`);
    w.reached.pages.add(id);
    if (page.in_trash) {
      // Kept so the load can trash its copy; nothing under a trashed page is walked.
      if (w.isFresh(key, page.last_edited_time, 'pages', id)) return null;
      await w.store.write('pages', id, page);
      return page.last_edited_time;
    }
    if (w.isFresh(key, page.last_edited_time, 'blocks', id) && w.store.has('pages', id)) {
      // The object as read now: a move changes its parent, not always its own edit time (review I3).
      await w.store.write('pages', id, page);
      found.tree = await w.store.read<NotionBlockTree[]>('blocks', id);
      return null;
    }
    const blocks = await fetchBlockTree(w, id);
    await w.store.write('pages', id, page);
    await w.store.write('blocks', id, blocks);
    found.tree = blocks;
    await extractPageComments(w, id, richTextBlockIds(blocks));
    return page.last_edited_time;
  });
  // A failed page still leads to what is under it: the tree read now, else the one cached before.
  if (!found.tree && w.store.has('blocks', id) && w.ledger.get(key)?.stage === 'failed') found.tree = await w.store.read<NotionBlockTree[]>('blocks', id);
  if (found.tree) w.addTree(id, found.tree);
  await pageFiles(w, id);
}

/**
 * The files of a page or row (page object, blocks, comment attachments) as a unit keyed by the page's
 * read: downloaded once per read, retried on the next run when any failed, never failing the page.
 */
export async function pageFiles(w: Walk, id: string): Promise<void> {
  const page = w.ledger.get(`extract:page:${id}`);
  if (page?.stage !== 'extracted' || page.read === undefined) return;
  const key = `extract:files:${id}`;
  const done = w.ledger.get(key);
  if (done?.stage === 'extracted' && done.edited === page.read) return;
  await w.unit(key, async () => {
    const owners: FileOwner[] = [];
    if (w.store.has('pages', id)) owners.push(pageFileOwner(w, await w.store.read<NotionPage>('pages', id)));
    if (w.store.has('blocks', id)) owners.push(...blockFileOwners(w, await w.store.read<NotionBlockTree[]>('blocks', id)));
    if (w.store.has('comments', id)) owners.push(...(await w.store.read<NotionComment[]>('comments', id)).map((c) => commentFileOwner(w, c)));
    await w.files.downloadAll(owners);
    return page.read;
  });
}

/** Files on a page object (icon, cover, files properties); a fresh URL comes from the page again. */
export function pageFileOwner(w: Walk, page: NotionPage): FileOwner {
  return { value: { icon: page.icon, cover: page.cover, properties: page.properties }, refresh: () => w.client.get(`/v1/pages/${page.id}`) };
}

/** Files in a block tree (media blocks, callout icons); a fresh URL comes from the block again. */
export function blockFileOwners(w: Walk, tree: NotionBlockTree[]): FileOwner[] {
  const owners: FileOwner[] = [];
  eachBlock(tree, ({ children: _children, ...block }) => {
    owners.push({ value: block, refresh: () => w.client.get(`/v1/blocks/${block.id}`) });
  });
  return owners;
}

/** Attachments of a comment; a fresh URL comes from the comment again. */
export function commentFileOwner(w: Walk, c: NotionComment): FileOwner {
  return { value: c.attachments ?? [], refresh: () => w.client.get(`/v1/comments/${c.id}`) };
}

/**
 * I3 (P8-R66): a synced reference whose original is not in the extract (trashed, outside the roots,
 * not connected) gets its own children, so the transform keeps its content. Their files are downloaded
 * before the children are written into the page's tree: a failed file leaves the reference empty, so
 * the next run finds it again and retries (N1). A reference Notion will not serve (404
 * `object_not_found`) is noted `block:synced_missing` and is not a failure (N2): no rerun can fix it.
 */
async function fillMissingSynced(w: Walk): Promise<void> {
  for (const ref of w.syncedRefs) {
    if (w.blockIds.has(ref.original)) continue;
    const pageRead = w.ledger.get(`extract:page:${ref.page}`)?.read;
    const key = `extract:synced:${ref.block}`;
    const done = w.ledger.get(key);
    if (pageRead !== undefined && done?.stage === 'extracted' && done.edited === pageRead) continue;
    await w.unit(key, async () => {
      let children: NotionBlockTree[];
      try {
        children = await fetchBlockTree(w, ref.block);
      } catch (e) {
        if (!(e instanceof MigrateError)) throw e;
        w.note({ key: 'block:synced_missing', id: ref.block, detail: e.notionCode ?? e.code });
        if (e.notionCode === 'object_not_found') return null;
        throw e;
      }
      await w.files.downloadAll(blockFileOwners(w, children));
      const tree = await w.store.read<NotionBlockTree[]>('blocks', ref.page);
      eachBlock(tree, (b) => {
        if (b.id === ref.block) b.children = children;
      });
      await w.store.write('blocks', ref.page, tree);
      return pageRead;
    });
  }
}

/** The walk's state: queue, cache, files, ledger checks, counters and notes. */
export class Walk {
  readonly client: NotionClient;
  readonly ledger: Ledger;
  readonly inventory: Inventory;
  readonly config: MigrateConfig;
  readonly since?: string;
  readonly dir: string;
  readonly store: Store;
  readonly files: FileStore;
  readonly now: () => Date;
  /** When this run started; written to `extract-reached.json` for the next delta's `since` (N3). */
  readonly started: string;
  readonly queue: { kind: 'page' | 'database'; id: string; via: 'root' | 'block' }[] = [];
  readonly rows: RowBlocks[] = [];
  /** The rows in `rows` (a linked copy lists them again). */
  readonly rowIds = new Set<string>();
  /** Every block id in the trees this run holds, and the synced references among them (I3). */
  readonly blockIds = new Set<string>();
  readonly syncedRefs: { page: string; block: string; original: string }[] = [];
  readonly reached = { pages: new Set<string>(), databases: new Set<string>(), rows: new Set<string>() };
  /** Whether `GET /v1/views` exists; unknown until the first database needs its views (F20). */
  viewsEndpoint: boolean | undefined;
  commentCalls = 0;
  failures = 0;
  readonly #queued = new Set<string>();
  readonly #notes = new Map<string, ExtractNote>();

  private constructor(ctx: ExtractCtx, store: Store, files: FileStore) {
    this.client = ctx.client;
    this.ledger = ctx.ledger;
    this.inventory = ctx.inventory;
    this.config = ctx.config;
    if (ctx.since !== undefined) this.since = ctx.since;
    this.dir = ctx.dir;
    this.store = store;
    this.files = files;
    this.now = ctx.now ?? (() => new Date());
    this.started = this.now().toISOString();
  }

  static async open(ctx: ExtractCtx): Promise<Walk> {
    await removeLeftovers(ctx.dir);
    const store = new Store(join(ctx.dir, 'extract'));
    const files = await FileStore.open(join(ctx.dir, 'files'), {
      fetchFile: ctx.fetchFile ?? globalThis.fetch,
      maxFileMb: ctx.config.maxFileMb,
      hosts: ctx.fileHosts ?? NOTION_FILE_HOSTS,
    });
    return new Walk(ctx, store, files);
  }

  enqueue(kind: 'page' | 'database', rawId: string, via: 'root' | 'block'): void {
    const id = uuidOf(rawId);
    if (id === null || this.#queued.has(id)) return;
    this.#queued.add(id);
    this.queue.push({ kind, id, via });
  }

  /** A page's or row's tree is known: its sub-pages and databases are queued and its blocks indexed. */
  addTree(pageId: string, tree: NotionBlockTree[]): void {
    for (const c of childObjects(tree, this.inventory.overrides)) this.enqueue(c.kind, c.id, 'block');
    eachBlock(tree, (b) => {
      this.blockIds.add(b.id);
      if (isSyncedReference(b) && b.children.length === 0) {
        const from = (b.synced_block as { synced_from?: { block_id?: unknown } }).synced_from?.block_id;
        const original = typeof from === 'string' ? uuidOf(from) : null;
        if (original) this.syncedRefs.push({ page: pageId, block: b.id, original });
      }
    });
  }

  /**
   * The ledger says `key` was extracted at `edited` by a read that saw every edit of that minute
   * (`readCovers`), and its cache file is there.
   */
  isFresh(key: string, edited: string | undefined, kind: ExtractKind, id: string): boolean {
    const e = this.ledger.get(key);
    return (
      edited !== undefined &&
      e?.stage === 'extracted' &&
      e.edited === edited &&
      e.read !== undefined &&
      readCovers(edited, e.read) &&
      this.store.has(kind, id)
    );
  }

  /**
   * Runs one resumable unit. `fn` returns the `last_edited_time` it read (marked `extracted` with the
   * read's start time), or null when it read nothing new (the ledger is left as it was). On a
   * `MigrateError` (the client gave up, a file failed) the unit is `failed` with its code and the walk
   * goes on.
   */
  async unit(key: string, fn: () => Promise<string | undefined | null>): Promise<boolean> {
    const read = this.now().toISOString();
    try {
      const edited = await fn();
      if (edited !== null) await this.ledger.mark(key, 'extracted', edited === undefined ? { read } : { edited, read });
      return true;
    } catch (e) {
      if (!(e instanceof MigrateError)) throw e;
      this.failures++;
      await this.ledger.mark(key, 'failed', { code: e.code });
      return false;
    }
  }

  note(n: ExtractNote): void {
    this.#notes.set(`${n.key} ${n.id} ${n.detail ?? ''}`, n);
  }

  async finish(): Promise<void> {
    const report = join(this.dir, 'report');
    await mkdir(report, { recursive: true, mode: 0o700 });
    await writePrivate(join(report, NOTES_FILE), `${JSON.stringify([...this.#notes.values()], null, 2)}\n`);
    const sorted = (s: Set<string>) => [...s].sort();
    // A read with failures keeps the earlier start (review I8): the next delta's `since` must reach
    // back to what this read could not see.
    let started = this.started;
    if (this.failures > 0) {
      try {
        const before = JSON.parse(await readFile(join(report, REACHED_FILE), 'utf8')) as { started?: unknown };
        if (typeof before.started === 'string' && before.started < started) started = before.started;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    const reached = {
      started, since: this.since ?? null, failures: this.failures,
      pages: sorted(this.reached.pages), databases: sorted(this.reached.databases), rows: sorted(this.reached.rows),
    };
    await writePrivate(join(report, REACHED_FILE), `${JSON.stringify(reached)}\n`);
  }

  result(): ExtractResult {
    return {
      objects: this.store.written,
      files: this.files.downloaded,
      bytes: this.files.bytes,
      failures: this.failures,
      commentCalls: this.commentCalls,
    };
  }
}

/** `extract/<kind>/<id>.json`: written whole (temporary file, then rename), owner-only. */
export class Store {
  readonly #root: string;
  written = 0;

  constructor(root: string) {
    this.#root = root;
  }

  path(kind: ExtractKind, id: string): string {
    const safe = uuidOf(id);
    if (safe === null) throw new MigrateError('notion_bad_response', `Notion bir nesneye kimlik olmayan bir değer verdi (${kind}).`);
    return join(this.#root, kind, `${safe}.json`);
  }

  has(kind: ExtractKind, id: string): boolean {
    return existsSync(this.path(kind, id));
  }

  async read<T>(kind: ExtractKind, id: string): Promise<T> {
    return JSON.parse(await readFile(this.path(kind, id), 'utf8')) as T;
  }

  async write(kind: ExtractKind, id: string, value: unknown): Promise<void> {
    const path = this.path(kind, id);
    await mkdir(join(this.#root, kind), { recursive: true, mode: 0o700 });
    await writePrivate(path, JSON.stringify(value));
    this.written++;
  }

  async remove(kind: ExtractKind, id: string): Promise<void> {
    await rm(this.path(kind, id), { force: true });
  }
}

/**
 * Writes a file readable by the owner only, atomically: a crash leaves the old file or the new one. The
 * temporary name is unique, so two lanes writing the same path never share one (M1).
 */
export async function writePrivate(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** `&start_cursor=…` for a paginated GET, encoded for the client's read-only path rule. */
export function cursorParam(cursor: string | undefined): string {
  return cursor === undefined ? '' : `&start_cursor=${encodeQuery(cursor)}`;
}

/** Percent-encodes everything but letters, digits, `-` and `_` (the client's query alphabet is narrow). */
export function encodeQuery(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*.~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Runs `fn` over `items` with at most `n` at a time (the client spaces the requests themselves). The
 * first error stops every lane from taking more work; it is thrown once all lanes have stopped (M9).
 */
export async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  let failed = false;
  const lane = async () => {
    while (!failed && i < items.length) {
      try {
        await fn(items[i++]!);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(n, items.length) }, lane));
  const rejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (rejected) throw rejected.reason;
}
