// Extract (Plan 8 Task 7): walks the workspace from the inventory's roots through Notion's REST API
// (read-only, through `NotionClient`) and caches every object as raw JSON in the private run folder:
// `extract/<kind>/<id>.json` for users, pages (rows included), databases, data sources, block trees,
// comments, views and property items, and the files' bytes under `files/`. Resumable: an object whose
// cached `last_edited_time` equals Notion's and whose ledger stage is `extracted` is not fetched again
// (its blocks included). A failure after the client gives up is recorded in the ledger and the walk
// goes on; the next run retries only failed and changed objects.
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError, type MigrateConfig } from '../config';
import type { Inventory } from '../inventory';
import type { Ledger } from '../ledger';
import type { NotionClient } from '../notion/client';
import type { NotionBlockTree, NotionPage } from '../notion/types';
import { childObjects, fetchBlockTree, richTextBlockIds } from './blocks';
import { extractPageComments, extractRowBlockComments } from './comments';
import { extractDatabase } from './databases';
import { FileStore, type FileOwner } from './files';
import { extractUsers } from './users';

export const EXTRACT_KINDS = ['users', 'pages', 'databases', 'data_sources', 'blocks', 'comments', 'views', 'property_items'] as const;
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
  /** Delta mode: rows are queried with `last_edited_time on_or_after since`. */
  since?: string;
  /** Downloads Notion-hosted files (never with the Notion token); tests pass a fake. */
  fetchFile?: typeof fetch;
};

export type ExtractResult = { objects: number; files: number; bytes: number; failures: number; commentCalls: number };

/** Something the extract could not do and the report must name (`report/extract-notes.json`). */
export type ExtractNote = { key: string; id: string; detail?: string };
export const NOTES_FILE = 'extract-notes.json';

/** A row whose blocks are known, for the row block-comment pass that runs after the walk (F21). */
export type RowBlocks = { row: string; database: string; edited: string; blocks: string[] };

export async function extract(ctx: ExtractCtx): Promise<ExtractResult> {
  const w = await Walk.open(ctx);
  await w.unit('extract:users', async () => {
    await extractUsers(w);
    return undefined;
  });
  for (const root of ctx.inventory.roots) w.enqueue(root.kind, root.id);
  for (let next = w.queue.shift(); next; next = w.queue.shift()) {
    if (next.kind === 'page') await walkPage(w, next.id);
    else await extractDatabase(w, next.id);
  }
  await extractRowBlockComments(w);
  await w.finish();
  return w.result();
}

export function extractExitCode(r: ExtractResult): number {
  return r.failures > 0 ? EXIT_EXTRACT_FAILED : 0;
}

/** A plain page (not a row): its object, block tree, comments and files, then its sub-pages and databases. */
async function walkPage(w: Walk, id: string): Promise<void> {
  const key = `extract:page:${id}`;
  const found: { tree?: NotionBlockTree[] } = {};
  await w.unit(key, async () => {
    const page = await w.client.get<NotionPage>(`/v1/pages/${id}`);
    if (page.in_trash) {
      // Kept so the load can trash its copy; nothing under a trashed page is walked.
      if (!w.isFresh(key, page.last_edited_time, 'pages', id)) await w.store.write('pages', id, page);
      found.tree = [];
      return page.last_edited_time;
    }
    if (w.isFresh(key, page.last_edited_time, 'blocks', id) && w.store.has('pages', id)) {
      found.tree = await w.store.read<NotionBlockTree[]>('blocks', id);
      return page.last_edited_time;
    }
    const blocks = await fetchBlockTree(w, id);
    await w.files.downloadAll([pageFileOwner(w, page), ...blockFileOwners(w, blocks)]);
    await extractPageComments(w, id, richTextBlockIds(blocks));
    await w.store.write('blocks', id, blocks);
    await w.store.write('pages', id, page);
    found.tree = blocks;
    return page.last_edited_time;
  });
  if (found.tree) w.enqueueChildren(found.tree);
}

/** Files on a page object (icon, cover, files properties); a fresh URL comes from the page again. */
export function pageFileOwner(w: Walk, page: NotionPage): FileOwner {
  return { value: page, refresh: () => w.client.get(`/v1/pages/${page.id}`) };
}

/** Files in a block tree (media blocks, callout icons); a fresh URL comes from the block again. */
export function blockFileOwners(w: Walk, tree: NotionBlockTree[]): FileOwner[] {
  const owners: FileOwner[] = [];
  const visit = (nodes: NotionBlockTree[]) => {
    for (const { children, ...block } of nodes) {
      owners.push({ value: block, refresh: () => w.client.get(`/v1/blocks/${block.id}`) });
      visit(children);
    }
  };
  visit(tree);
  return owners;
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
  readonly queue: { kind: 'page' | 'database'; id: string }[] = [];
  readonly rows: RowBlocks[] = [];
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
  }

  static async open(ctx: ExtractCtx): Promise<Walk> {
    const store = new Store(join(ctx.dir, 'extract'));
    const files = await FileStore.open(join(ctx.dir, 'files'), { fetchFile: ctx.fetchFile ?? globalThis.fetch, maxFileMb: ctx.config.maxFileMb });
    return new Walk(ctx, store, files);
  }

  enqueue(kind: 'page' | 'database', rawId: string): void {
    const id = uuidOf(rawId);
    if (id === null || this.#queued.has(id)) return;
    this.#queued.add(id);
    this.queue.push({ kind, id });
  }

  /** Sub-pages and databases found in a block tree; blocks the inventory overrides are not walked. */
  enqueueChildren(tree: NotionBlockTree[]): void {
    for (const c of childObjects(tree, this.inventory.overrides)) this.enqueue(c.kind, c.id);
  }

  /** The ledger says `key` was extracted at `edited`, and its cache file is there. */
  isFresh(key: string, edited: string | undefined, kind: ExtractKind, id: string): boolean {
    const e = this.ledger.get(key);
    return edited !== undefined && e?.stage === 'extracted' && e.edited === edited && this.store.has(kind, id);
  }

  /**
   * Runs one resumable unit: `extracted` (with the `last_edited_time` it returns) on success; on a
   * `MigrateError` (the client gave up, a file failed) `failed` with its code, and the walk goes on.
   */
  async unit(key: string, fn: () => Promise<string | undefined>): Promise<boolean> {
    try {
      const edited = await fn();
      await this.ledger.mark(key, 'extracted', edited === undefined ? {} : { edited });
      return true;
    } catch (e) {
      if (!(e instanceof MigrateError)) throw e;
      this.failures++;
      await this.ledger.mark(key, 'failed', { code: e.code });
      return false;
    }
  }

  note(n: ExtractNote): void {
    this.#notes.set(`${n.key} ${n.id}`, n);
  }

  async finish(): Promise<void> {
    const report = join(this.dir, 'report');
    await mkdir(report, { recursive: true, mode: 0o700 });
    await writePrivate(join(report, NOTES_FILE), `${JSON.stringify([...this.#notes.values()], null, 2)}\n`);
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

/** Writes a file readable by the owner only, atomically: a crash leaves the old file or the new one. */
export async function writePrivate(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** `&start_cursor=…` for a paginated GET, encoded for the client's read-only path rule. */
export function cursorParam(cursor: string | undefined): string {
  return cursor === undefined ? '' : `&start_cursor=${encodeQuery(cursor)}`;
}

/** Percent-encodes everything but letters, digits, `-` and `_` (the client's query alphabet is narrow). */
export function encodeQuery(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*.~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Runs `fn` over `items` with at most `n` at a time (the client spaces the requests themselves). */
export async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const lane = async () => {
    while (i < items.length) await fn(items[i++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
