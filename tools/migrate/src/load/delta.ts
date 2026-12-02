// The delta (Plan 8 Task 10): after the full load, what changed in Notion since `since`. The extract
// runs again with `since` (Task 7: rows queried with the timestamp filter, pages and their bodies
// read again only when edited at or after the previous read's minute), the records are built again
// and only those whose hash changed are sent (a root whose grants changed sends a `share` record).
// `POST /v1/search` sorted by `last_edited_time` lists what changed up to `since`: anything the walk
// did not reach (a page outside the inventory's roots) is named for the owner. Trash: every data
// source's current rows are listed (`query` with `filter_properties=title`); a row an earlier load
// sent that Notion no longer lists, and that is not in Notion's trash as the extract read it, becomes
// a `trash` record (stamped at import time by the server, F25). `commentsSweep` reads every page's
// page-level comments again (P8-R65: the cutover run's sweep for comments on unchanged pages).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { cursorParam, extract, writePrivate, type ExtractResult } from '../extract/walk';
import { INVENTORY_FILE, readInventory } from '../inventory';
import type { NotionClient } from '../notion/client';
import type { NotionComment, NotionPage } from '../notion/types';
import { load, type LoadCtx, type LoadResult } from './send';

export type DeltaCtx = LoadCtx & {
  /** The earliest `last_edited_time` to read again (`deltaSince(dir)`). */
  since: string;
  client: NotionClient;
  fetchFile?: typeof fetch;
  fileHosts?: readonly string[];
  /** The extract's clock (tests). */
  extractNow?: () => Date;
  /** `--comments-sweep`: read every page's page-level comments again. */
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
  const unreached = await changedOutside(ctx.client, ctx.dir, ctx.since);
  if (ctx.commentsSweep) await sweepComments(ctx.client, ctx.dir);
  const gone = await goneRows(ctx.client, ctx.dir, (id) => ctx.ledger.get(id)?.stage === 'loaded');
  const result = await load({ ...ctx, inventory, gone });
  return { ...result, trashed: [...gone].sort(), unreached, extract: ex };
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
 * Rows an earlier load sent (`loaded`) that their data source no longer lists and that the extract
 * does not hold as trashed: deleted for good or moved away in Notion.
 */
async function goneRows(client: NotionClient, dir: string, loaded: (id: string) => boolean): Promise<Set<string>> {
  const rows = extracted<NotionPage>(dir, 'pages').filter((p) => p.parent.type === 'data_source_id' && !p.in_trash);
  const bySource = new Map<string, string[]>();
  for (const r of rows) {
    const ds = (r.parent as { data_source_id: string }).data_source_id;
    bySource.set(ds, [...(bySource.get(ds) ?? []), r.id]);
  }
  const gone = new Set<string>();
  for (const [ds, ids] of bySource) {
    if (!existsSync(join(dir, 'extract', 'data_sources', `${ds}.json`))) continue;
    const listed = new Set<string>();
    const pages = client.paginate<{ object?: string; id?: unknown }>((cursor) =>
      client.request('POST', `/v1/data_sources/${ds}/query?filter_properties=title`, { page_size: QUERY_PAGE, ...(cursor === undefined ? {} : { start_cursor: cursor }) }),
    );
    for await (const p of pages) {
      const id = uuidOf(p.id);
      if (p.object === 'page' && id) listed.add(id);
    }
    for (const id of ids) if (!listed.has(id) && loaded(id)) gone.add(id);
  }
  return gone;
}

/** Every page's and row's page-level comments read again; block-level ones the extract read are kept. */
async function sweepComments(client: NotionClient, dir: string): Promise<void> {
  const pages = extracted<NotionPage>(dir, 'pages').filter((p) => !p.in_trash);
  for (const p of pages) {
    const fresh: NotionComment[] = [];
    const list = client.paginate<NotionComment>((cursor) => client.get(`/v1/comments?block_id=${p.id}&page_size=100${cursorParam(cursor)}`));
    for await (const c of list) fresh.push(c);
    const path = join(dir, 'extract', 'comments', `${p.id}.json`);
    const kept = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as NotionComment[]).filter((c) => c.parent.type === 'block_id') : [];
    const all = [...new Map([...fresh, ...kept].map((c) => [c.id, c])).values()];
    if (all.length === 0 && !existsSync(path)) continue;
    await mkdir(join(dir, 'extract', 'comments'), { recursive: true, mode: 0o700 });
    await writePrivate(path, JSON.stringify(all));
  }
}
