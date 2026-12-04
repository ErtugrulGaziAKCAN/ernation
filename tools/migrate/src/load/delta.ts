// The delta (Plan 8 Task 10): after the full load, what changed in Notion since `since`. The extract
// runs again with `since` (Task 7: rows queried with the timestamp filter, pages and their bodies
// read again only when edited at or after the previous read's minute), the records are built again
// and only those whose hash changed are sent (a root whose grants changed sends a `share` record).
// `POST /v1/search` sorted by `last_edited_time` lists what changed up to `since`: anything the walk
// did not reach (a page outside the inventory's roots) is named for the owner. Trash: every data
// source's current rows are listed (`query` with `filter_properties=title`); a row an earlier load
// sent that Notion no longer lists, and that is not in Notion's trash as the extract read it, becomes
// a `trash` record (stamped at import time by the server, F25). `commentsSweep` reads every page's
// and row's comments again, page-level and on every block (P8-R65, P8-R99: the cutover run's sweep
// for comments on unchanged pages).
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { cursorParam, extract, writePrivate, type ExtractResult } from '../extract/walk';
import { FileStore, NOTION_FILE_HOSTS } from '../extract/files';
import { INVENTORY_FILE, readInventory } from '../inventory';
import type { NotionClient } from '../notion/client';
import type { NotionBlockTree, NotionComment, NotionPage } from '../notion/types';
import { richTextBlockIds } from '../extract/blocks';
import type { Ledger } from '../ledger';
import { MigrateError } from '../config';
import { unreachedNodes } from './plan';
import { assertExtractComplete, EXIT_RECORDS_FAILED, INCOMPLETE_EXTRACT_MESSAGE, load, LoadStop, type LoadCtx, type LoadResult } from './send';

export type DeltaCtx = LoadCtx & {
  /** The earliest `last_edited_time` to read again (`deltaSince(dir)`). */
  since: string;
  client: NotionClient;
  fetchFile?: typeof fetch;
  fileHosts?: readonly string[];
  /** The extract's clock (tests). */
  extractNow?: () => Date;
  /** `--comments-sweep`: read every page's comments again, page-level and on every block (P8-R99). */
  commentsSweep?: boolean;
};

export type DeltaResult = LoadResult & { trashed: string[]; unreached: string[]; extract: ExtractResult };

const QUERY_PAGE = 100;

function extracted<T>(dir: string, kind: string): T[] {
  const folder = join(dir, 'extract', kind);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(folder, f), 'utf8')) as T);
}

export async function delta(ctx: DeltaCtx): Promise<DeltaResult> {
  const inventory = ctx.inventory ?? readInventory(join(ctx.dir, INVENTORY_FILE));
  // A delta starts from a finished, clean read (review I8).
  assertExtractComplete(ctx.dir, ctx.ledger);
  const ex = await extract({
    client: ctx.client,
    ledger: ctx.ledger,
    dir: ctx.dir,
    inventory,
    config: ctx.config,
    since: ctx.since,
    ...(ctx.fetchFile ? { fetchFile: ctx.fetchFile } : {}),
    ...(ctx.fileHosts ? { fileHosts: ctx.fileHosts } : {}),
    ...(ctx.extractNow ? { now: ctx.extractNow } : {}),
  });
  // A read with failures loads nothing; its start stays the next `since` (walk.ts), so nothing it
  // missed is lost (review I8).
  if (ex.failures > 0) throw new LoadStop(EXIT_RECORDS_FAILED, 'extract_incomplete', `${INCOMPLETE_EXTRACT_MESSAGE} (${ex.failures} nesne)`);
  const loaded = (id: string) => ctx.ledger.get(id)?.stage === 'loaded';
  const unreached = await changedOutside(ctx.client, ctx.dir, ctx.since);
  await writePrivate(join(ctx.dir, 'report', 'delta-unreached.json'), `${JSON.stringify(unreached)}\n`);
  await writePrivate(join(ctx.dir, 'report', 'delta-gone.json'), `${JSON.stringify(await classifyUnreached(ctx.client, ctx.dir, loaded))}\n`);
  // A plain delta after a stopped sweep voids that pass: Notion was in use meanwhile (P8-R103).
  if (!ctx.commentsSweep) await voidSweep(ctx.dir);
  if (ctx.commentsSweep) {
    const swept = await sweepComments(ctx, ctx.extractNow ?? (() => new Date(ctx.now?.() ?? Date.now())));
    if (swept.failed > 0) ctx.log?.(`Yorum taraması: ${swept.failed} sayfanın yorumları okunamadı (report/${SWEEP_NOTES}); bir sonraki çalıştırma yeniden dener.`);
  }
  const gone = await goneRows(ctx.client, ctx.dir, loaded);
  const result = await load({ ...ctx, inventory, gone });
  return { ...result, trashed: [...gone].sort(), unreached, extract: ex };
}

/**
 * Plain pages and databases an earlier load sent that this read did not reach (review I2): Notion
 * trashed them, deleted them for good, or moved them out of the roots. buildRecords sends each to the
 * trash; this names which, for `report/delta-gone.json`.
 */
async function classifyUnreached(client: NotionClient, dir: string, loaded: (id: string) => boolean): Promise<{ trashed: string[]; deleted: string[]; out_of_roots: string[] }> {
  const out = { trashed: [] as string[], deleted: [] as string[], out_of_roots: [] as string[] };
  const unreached = unreachedNodes(dir);
  const candidates: { id: string; path: string }[] = [
    ...extracted<NotionPage>(dir, 'pages').filter((p) => unreached.has(p.id)).map((p) => ({ id: p.id, path: `/v1/pages/${p.id}` })),
    ...extracted<{ id: string }>(dir, 'databases').filter((d) => unreached.has(d.id)).map((d) => ({ id: d.id, path: `/v1/databases/${d.id}` })),
  ];
  for (const c of candidates) {
    if (!loaded(c.id)) continue;
    try {
      const obj = await client.get<{ in_trash?: boolean; archived?: boolean }>(c.path);
      (obj.in_trash || obj.archived ? out.trashed : out.out_of_roots).push(c.id);
    } catch (e) {
      if (e instanceof MigrateError && (e.status === 404 || e.notionCode === 'object_not_found')) out.deleted.push(c.id);
      else throw e;
    }
  }
  for (const list of Object.values(out)) list.sort();
  return out;
}

/** Pages and databases Notion's search lists as edited at or after `since` that the extract does not hold. */
async function changedOutside(client: NotionClient, dir: string, since: string): Promise<string[]> {
  const have = (id: string) => existsSync(join(dir, 'extract', 'pages', `${id}.json`)) || existsSync(join(dir, 'extract', 'databases', `${id}.json`));
  const out: string[] = [];
  const from = Date.parse(since);
  const results = client.paginate<{ id?: unknown; last_edited_time?: unknown }>((cursor) =>
    client.search({ sort: { timestamp: 'last_edited_time', direction: 'descending' }, page_size: QUERY_PAGE, ...(cursor === undefined ? {} : { start_cursor: cursor }) }),
  );
  for await (const r of results) {
    if (typeof r.last_edited_time !== 'string' || Date.parse(r.last_edited_time) < from) break;
    const id = uuidOf(r.id);
    if (id && !have(id)) out.push(id);
  }
  return out.sort();
}

/**
 * Every data source's rows listed again in Notion's default order (`filter_properties=title`): the
 * order is kept for the load (P8-R87), and a row an earlier load sent (`loaded`) that its data source
 * no longer lists, and that the extract does not hold as trashed, is gone: deleted for good or moved
 * away (a row moved to another data source is listed there and moves, review M7).
 */
async function goneRows(client: NotionClient, dir: string, loaded: (id: string) => boolean): Promise<Set<string>> {
  const rows = extracted<NotionPage>(dir, 'pages').filter((p) => p.parent.type === 'data_source_id' && !p.in_trash);
  // Data sources of databases Notion trashed or deleted are not asked (their rows go with the database).
  const unreached = unreachedNodes(dir);
  const skip = new Set<string>();
  for (const db of extracted<{ id: string; in_trash?: boolean; data_sources?: { id: string }[] }>(dir, 'databases')) {
    if (db.in_trash || unreached.has(db.id)) for (const ref of db.data_sources ?? []) skip.add(uuidOf(ref.id) ?? ref.id);
  }
  const listed = new Set<string>();
  const answered = new Set<string>();
  for (const ds of extracted<{ id: string }>(dir, 'data_sources')) {
    if (skip.has(ds.id)) continue;
    const order: string[] = [];
    const pages = client.paginate<{ object?: string; id?: unknown }>((cursor) =>
      client.request('POST', `/v1/data_sources/${ds.id}/query?filter_properties=title`, { page_size: QUERY_PAGE, ...(cursor === undefined ? {} : { start_cursor: cursor }) }),
    );
    try {
      for await (const p of pages) {
        const id = uuidOf(p.id);
        if (p.object === 'page' && id) {
          listed.add(id);
          order.push(id);
        }
      }
    } catch (e) {
      // Notion no longer serves the data source: it is gone, and every row of it with it (review round 2).
      if (e instanceof MigrateError && (e.status === 404 || e.notionCode === 'object_not_found')) continue;
      throw e;
    }
    answered.add(ds.id);
    await mkdir(join(dir, 'extract', 'row_order'), { recursive: true, mode: 0o700 });
    await writePrivate(join(dir, 'extract', 'row_order', `${ds.id}.json`), JSON.stringify(order));
  }
  const gone = new Set<string>();
  for (const r of rows) {
    const ds = uuidOf((r.parent as { data_source_id: string }).data_source_id) ?? '';
    if (skip.has(ds)) continue;
    if (!listed.has(r.id) && loaded(r.id)) gone.add(r.id);
  }
  return gone;
}

/** Where an unfinished comment sweep keeps the start of its pass (P8-R99). */
export const SWEEP_FILE = 'comments-sweep.json';
/** When the current edit freeze started (P8-R103): written by `migrate freeze`, or by the first sweep that finds none. */
export const FREEZE_FILE = 'freeze.json';
/** Reads that failed in the sweep, by page: retried by the next run, a difference for verify until then. */
export const SWEEP_NOTES = 'sweep-notes.json';

/** Records that the edit freeze starts at `at` (the owner's `migrate freeze`, the cutover runbook's step): a new freeze gets a new id, which every sweep pass carries. */
export async function recordFreeze(dir: string, at: Date): Promise<void> {
  await mkdir(join(dir, 'map'), { recursive: true, mode: 0o700 });
  await writePrivate(join(dir, 'map', FREEZE_FILE), JSON.stringify({ started: at.toISOString(), id: randomUUID() }));
}

const readJsonFile = <T>(path: string, empty: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : empty);

type SweepMarker = { started?: string; done?: boolean; freeze?: string; voided?: boolean };

/** An unfinished sweep pass is not resumed after a plain `delta`/`load` ran (Notion was in use between): its marker is voided. */
export async function voidSweep(dir: string): Promise<void> {
  const path = join(dir, 'map', SWEEP_FILE);
  const open = readJsonFile<SweepMarker>(path, {});
  if (open.started !== undefined && open.done !== true && open.voided !== true) await writePrivate(path, JSON.stringify({ ...open, voided: true }));
}

/**
 * Whether a comment sweep finished after the latest freeze (P8-R103): the freeze record has an id and
 * the last pass carries that id, ran to the end with no failed read. `reason` names what is missing.
 */
export function sweepStatus(dir: string): { complete: boolean; reason: 'no_freeze' | 'no_sweep' | 'unfinished' | 'other_freeze' | null } {
  const freeze = readJsonFile<{ id?: string }>(join(dir, 'map', FREEZE_FILE), {}).id;
  if (typeof freeze !== 'string' || freeze === '') return { complete: false, reason: 'no_freeze' };
  const marker = readJsonFile<SweepMarker>(join(dir, 'map', SWEEP_FILE), {});
  if (marker.started === undefined) return { complete: false, reason: 'no_sweep' };
  if (marker.freeze !== freeze) return { complete: false, reason: 'other_freeze' };
  if (marker.done !== true) return { complete: false, reason: 'unfinished' };
  return { complete: true, reason: null };
}

/**
 * Every page's and row's comments read again (P8-R65, P8-R99, P8-R103): the page-level list and the
 * list of every block a comment can sit on (`richTextBlockIds` over the page's extracted tree), so a
 * comment added after the full read on a page or row whose edit time did not move is not lost; their
 * attachments are downloaded through the extract's file store. Each page is a ledger unit keyed by
 * the start of the pass (`map/comments-sweep.json`). An unfinished pass is resumed only when it began
 * under the current freeze (the freeze id in `map/freeze.json`, carried by the pass; a plain delta or
 * load voids it); otherwise the pass starts afresh. A read that
 * fails (a 404, the 429 limit used up, a server error) is a note on its page (`report/sweep-notes.json`,
 * `comment:sweep_failed`) and the page is left for the next run, never fatal. A file that cannot be
 * downloaded is recorded in the file index, which the load reports (`file:failed`). Calls: one per
 * page and row plus one per such block (≈ 60k for the rehearsal workspace, ~6 h 40 min at 2.5 rps).
 */
async function sweepComments(ctx: DeltaCtx, now: () => Date): Promise<{ failed: number }> {
  const { client, dir, ledger } = ctx;
  await mkdir(join(dir, 'map'), { recursive: true, mode: 0o700 });
  const freezePath = join(dir, 'map', FREEZE_FILE);
  if (!existsSync(freezePath)) await recordFreeze(dir, now());
  let freezeId = readJsonFile<{ id?: string }>(freezePath, {}).id;
  if (typeof freezeId !== 'string' || freezeId === '') {
    // A freeze record from before ids: tied to nothing, so it is renewed.
    await recordFreeze(dir, now());
    freezeId = readJsonFile<{ id?: string }>(freezePath, {}).id!;
  }
  const marker = join(dir, 'map', SWEEP_FILE);
  const open = readJsonFile<SweepMarker>(marker, {});
  // An unfinished pass is resumed only when it belongs to this very freeze and no plain run voided it.
  const resume = open.started !== undefined && open.done !== true && open.voided !== true && open.freeze === freezeId;
  const started = resume ? open.started! : now().toISOString();
  await writePrivate(marker, JSON.stringify({ started, done: false, freeze: freezeId }));
  const notesPath = join(dir, 'report', SWEEP_NOTES);
  const notes = new Map((resume ? readJsonFile<{ key: string; id: string; detail?: string }[]>(notesPath, []) : []).map((n) => [n.id, n]));
  const saveNotes = async () => {
    await mkdir(join(dir, 'report'), { recursive: true, mode: 0o700 });
    await writePrivate(notesPath, `${JSON.stringify([...notes.values()], null, 2)}\n`);
  };
  const files = await FileStore.open(join(dir, 'files'), { fetchFile: ctx.fetchFile ?? globalThis.fetch, maxFileMb: ctx.config.maxFileMb, hosts: ctx.fileHosts ?? NOTION_FILE_HOSTS });
  const list = async (blockId: string): Promise<NotionComment[]> => {
    const out: NotionComment[] = [];
    for await (const c of client.paginate<NotionComment>((cursor) => client.get(`/v1/comments?block_id=${blockId}&page_size=100${cursorParam(cursor)}`))) out.push(c);
    return out;
  };
  let failed = 0;
  const pages = extracted<NotionPage>(dir, 'pages').filter((p) => !p.in_trash);
  for (const p of pages) {
    const key = `sweep:comments:${p.id}`;
    if (ledger.get(key)?.stage === 'extracted' && ledger.get(key)?.edited === started) continue;
    const treePath = join(dir, 'extract', 'blocks', `${p.id}.json`);
    const tree = existsSync(treePath) ? (JSON.parse(readFileSync(treePath, 'utf8')) as NotionBlockTree[]) : [];
    let fresh: NotionComment[];
    try {
      fresh = await list(p.id);
      for (const b of richTextBlockIds(tree)) fresh.push(...(await list(b)));
    } catch (e) {
      if (!(e instanceof MigrateError)) throw e;
      failed++;
      notes.set(p.id, { key: 'comment:sweep_failed', id: p.id, detail: e.notionCode ?? e.code });
      await saveNotes();
      continue;
    }
    const path = join(dir, 'extract', 'comments', `${p.id}.json`);
    const all = [...new Map(fresh.map((c) => [c.id, c])).values()];
    if (all.length > 0 || existsSync(path)) {
      await mkdir(join(dir, 'extract', 'comments'), { recursive: true, mode: 0o700 });
      await writePrivate(path, JSON.stringify(all));
    }
    try {
      await files.downloadAll(all.filter((c) => (c.attachments ?? []).length > 0).map((c) => ({ value: c.attachments ?? [], refresh: () => client.get(`/v1/comments/${c.id}`) })));
    } catch (e) {
      // The file index holds the failure; the load reports it (file:failed).
      if (!(e instanceof MigrateError)) throw e;
    }
    if (notes.delete(p.id)) await saveNotes();
    await ledger.mark(key, 'extracted', { edited: started, read: now().toISOString() });
  }
  await saveNotes();
  await writePrivate(marker, JSON.stringify({ started, done: failed === 0, freeze: freezeId }));
  return { failed };
}
