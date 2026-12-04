import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type MigrateConfig } from '../src/config';
import { createHash } from 'node:crypto';
import { deltaSince, extract, extractExitCode, NOTES_FILE, overlapSince, pool, REACHED_FILE, readCovers, writePrivate, type ExtractResult } from '../src/extract/walk';
import { FileStore, sourceKeyOf, type FileEntry } from '../src/extract/files';
import type { Inventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import type { NotionBlockTree, NotionComment, NotionPage, NotionPropertyItemList } from '../src/notion/types';
import { runDir } from '../src/run-dir';
import { fakeNotion, line, type FakeNotion, type Req } from './fake-notion';
import { id, IDS, IMAGE_BYTES, IMAGE_URL, inventory, PROP, RELATED, text, workspace } from './fixtures/workspace';

// Plan 8 Task 7: the resumable extract over an invented workspace served by an in-memory Notion.
// Nothing here reaches api.notion.com or a real file host.

const RUNS = join(import.meta.dirname, '..', '.runs');
let base: string;
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'extract-'));
  dir = runDir('r', base);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** One `migrate extract` process: a fresh ledger read from disk, as after a restart. */
async function run(
  fake: FakeNotion,
  o: { config?: Partial<MigrateConfig>; since?: string; inventory?: Inventory; now?: string; fileHosts?: string[] } = {},
): Promise<ExtractResult> {
  const ledger = await Ledger.open(dir);
  return fake.drive(
    extract({
      client: fake.client(),
      ledger,
      dir,
      inventory: o.inventory ?? inventory(),
      config: { ...structuredClone(DEFAULT_CONFIG), ...o.config },
      ...(o.since ? { since: o.since } : {}),
      ...(o.now ? { now: () => new Date(o.now!) } : {}),
      fetchFile: fake.fetchFile,
      fileHosts: o.fileHosts ?? ['notion.test'],
    }),
  );
}

const ids = async (kind: string) => ((await readdir(join(dir, 'extract', kind)).catch(() => [])) as string[]).map((f) => f.replace(/\.json$/, '')).sort();
const read = async <T>(kind: string, id: string): Promise<T> => JSON.parse(await readFile(join(dir, 'extract', kind, `${id}.json`), 'utf8')) as T;
const readIndex = async () => JSON.parse(await readFile(join(dir, 'files', 'index.json'), 'utf8')) as Record<string, FileEntry>;
const mode = async (p: string) => (await stat(p)).mode & 0o777;
const commentTargets = (log: Req[]) => log.filter((r) => r.path === '/v1/comments').map((r) => r.search.get('block_id'));

/** Requests that only list or check: the users, each object's own read, and the row queries. */
function isListing(r: Req): boolean {
  if (r.method === 'POST') return /^\/v1\/data_sources\/[^/]+\/query$/.test(r.path);
  return r.path === '/v1/users' || /^\/v1\/(pages|databases|data_sources)\/[^/]+$/.test(r.path);
}

describe('extract', () => {
  it('extract writes every object of the fixture workspace', async () => {
    const fake = fakeNotion(workspace());
    const result = await run(fake);

    expect(result.failures).toBe(0);
    expect(extractExitCode(result)).toBe(0);
    expect(await ids('users')).toEqual([IDS.ayse, IDS.bora]);
    const pages = await Promise.all((await ids('pages')).map((p) => read<NotionPage>('pages', p)));
    expect(pages.filter((p) => p.parent.type !== 'data_source_id').map((p) => p.id).sort()).toEqual([IDS.root, IDS.child, IDS.private, IDS.nested].sort());
    expect(pages.filter((p) => p.parent.type === 'data_source_id').map((p) => p.id).sort()).toEqual([IDS.row1, IDS.row2, IDS.row3]);
    expect(await ids('databases')).toEqual([IDS.database]);
    expect(await ids('data_sources')).toEqual([IDS.dataSource]);
    expect(await ids('blocks')).toEqual([IDS.root, IDS.child, IDS.private, IDS.nested, IDS.row1, IDS.row2, IDS.row3].sort());
    expect(await ids('comments')).toEqual([IDS.private]);
    expect((await read<NotionComment[]>('comments', IDS.private)).map((c) => c.id)).toEqual([IDS.comment]);
    expect(await ids('views')).toEqual([IDS.database]);

    // One Notion-hosted file, named by the sha256 of its bytes; the external link is not downloaded.
    const index = await readIndex();
    expect(Object.keys(index)).toEqual([sourceKeyOf(`${IMAGE_URL}?sig=1`)]);
    const entry = Object.values(index)[0] as Extract<FileEntry, { sha: string }>;
    expect(entry).toMatchObject({ size: IMAGE_BYTES.length, name: 'foto.png', mime: 'image/png' });
    expect(new Uint8Array(await readFile(join(dir, 'files', entry.sha)))).toEqual(IMAGE_BYTES);
    expect(result).toMatchObject({ files: 1, bytes: IMAGE_BYTES.length });
    expect(fake.fileLog.map((f) => f.url)).toEqual([`${IMAGE_URL}?sig=1`]);

    // Private: folders 0700, files 0600.
    expect(await mode(join(dir, 'extract', 'pages'))).toBe(0o700);
    expect(await mode(join(dir, 'extract', 'pages', `${IDS.root}.json`))).toBe(0o600);
    expect(await mode(join(dir, 'files', entry.sha))).toBe(0o600);
    expect(await mode(join(dir, 'files', 'index.json'))).toBe(0o600);

    // The walk keeps to the configured rate across its row lanes: at 2.5/s every two requests are at
    // least 400 ms apart on the virtual clock (M11).
    const gaps = fake.log.slice(1).map((r, i) => r.at - fake.log[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(400);
    expect(result.commentCalls).toBe(fake.log.filter((r) => r.path === '/v1/comments').length);
  });

  it('children of toggles, columns, tables and synced originals are fetched; a synced reference fetches nothing extra', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    const asked = new Set(fake.log.filter((r) => r.path.endsWith('/children')).map((r) => r.path.split('/')[3]));
    for (const parent of [IDS.toggle, IDS.nestedToggle, IDS.columns, IDS.column1, IDS.innerColumns, IDS.innerColumn1, IDS.innerColumn2, IDS.column2, IDS.synced, IDS.table]) {
      expect(asked.has(parent), parent).toBe(true);
    }
    expect(asked.has(IDS.syncedRef)).toBe(false);
    // Overridden linked view: not walked as a database.
    expect(fake.log.some((r) => r.path.includes(IDS.linkedView))).toBe(false);

    const tree = await read<NotionBlockTree[]>('blocks', IDS.root);
    const byId = new Map<string, NotionBlockTree>();
    const index = (nodes: NotionBlockTree[]) => nodes.forEach((n) => (byId.set(n.id, n), index(n.children)));
    index(tree);
    expect(byId.get(IDS.synced)!.children.map((c) => c.id)).toEqual([IDS.syncedText]);
    expect(byId.get(IDS.syncedRef)!.children).toEqual([]);
    expect(byId.get(IDS.innerColumn2)!.children.map((c) => c.id)).toEqual([IDS.innerText2]);
    expect(byId.get(IDS.table)!.children.map((c) => c.id)).toEqual([IDS.tableRow1, IDS.tableRow2]);
    expect(byId.get(IDS.nestedToggle)!.children.map((c) => c.id)).toEqual([IDS.nestedToggleText]);
    // A sub-page inside a toggle is walked as a page of its own.
    expect(byId.get(IDS.nested)!.children).toEqual([]);
    expect(existsSync(join(dir, 'extract', 'blocks', `${IDS.nested}.json`))).toBe(true);
  });

  it('a 30-item relation is completed through property items', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    const items = await read<Record<string, NotionPropertyItemList>>('property_items', IDS.row1);
    const relation = items[PROP.related]!;
    expect(relation.object).toBe('list');
    expect(relation.results.map((r) => (r.relation as { id: string }).id)).toEqual(RELATED);
    expect(relation.has_more).toBe(false);
    // The page object itself still says 25 + has_more (kept raw for verify).
    expect((await read<NotionPage>('pages', IDS.row1)).properties['İlgili']!.has_more).toBe(true);
    // Rows with short relations need no property items.
    expect(existsSync(join(dir, 'extract', 'property_items', `${IDS.row2}.json`))).toBe(false);
  });

  it('a formula reading a 30-item relation is fetched as a property item', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    const items = await read<Record<string, { object: string; type: string; formula?: { number: number } }>>('property_items', IDS.row1);
    expect(items[PROP.count]).toMatchObject({ object: 'property_item', type: 'formula', formula: { number: 30 } });
    // A formula that reads no relation is left to the page object.
    expect(items[PROP.double]).toBeUndefined();
    expect(fake.log.filter((r) => r.path.includes('/properties/')).map((r) => r.path.split('/')[5])).not.toContain(PROP.double);
  });

  it('a second run fetches nothing when nothing changed', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    fake.log.length = 0;
    fake.fileLog.length = 0;
    const second = await run(fake);

    expect(second.failures).toBe(0);
    expect(fake.log.filter((r) => !isListing(r)).map(line)).toEqual([]);
    expect(fake.fileLog).toEqual([]);
    expect(second.commentCalls).toBe(0);
    // Plain pages are checked once each; rows come from the query alone.
    expect(fake.log.filter((r) => /^\/v1\/pages\/[^/]+$/.test(r.path)).map((r) => r.path.split('/')[3]).sort()).toEqual([IDS.root, IDS.child, IDS.private, IDS.nested].sort());
  });

  it('a changed row is fetched again on the next run, and nothing else is', async () => {
    const ws = workspace();
    const fake = fakeNotion(ws);
    await run(fake);
    fake.log.length = 0;
    ws.pages.get(IDS.row3)!.last_edited_time = '2026-11-30T09:00:00.000Z';
    await run(fake);
    const fetched = fake.log.filter((r) => !isListing(r)).map(line);
    expect(fetched.length).toBeGreaterThan(0);
    for (const l of fetched) expect(l.includes(IDS.row3) || l.includes(IDS.row3Text), l).toBe(true);
  });

  it('delta mode queries rows with last_edited_time on_or_after since', async () => {
    const fake = fakeNotion(workspace());
    const since = '2026-11-24T00:00:00.000Z';
    await run(fake, { since });
    const queries = fake.log.filter((r) => r.method === 'POST');
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) {
      expect(q.body).toMatchObject({ page_size: 100, filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } } });
    }
    // Only the row edited after `since` is walked.
    expect(fake.log.some((r) => r.path === `/v1/blocks/${IDS.row2}/children`)).toBe(true);
    expect(fake.log.some((r) => r.path === `/v1/blocks/${IDS.row1}/children`)).toBe(false);
  });

  it('block-level comments run on non-row pages always and on rows only under the call cap', async () => {
    const rowBlocks = [IDS.row1Text, IDS.row2Text, IDS.row2Item, IDS.row3Text];
    const fake = fakeNotion(workspace());
    const capped = await run(fake, { config: { blockComments: 'auto', blockCommentCallCap: 2 } });
    const targets = commentTargets(fake.log);
    // Page-level for every page and row; block-level for text blocks of plain pages.
    for (const p of [IDS.root, IDS.child, IDS.nested, IDS.private, IDS.row1, IDS.row2, IDS.row3]) expect(targets).toContain(p);
    for (const b of [IDS.toggleText, IDS.innerText1, IDS.syncedText, IDS.tableRow1, IDS.childText, IDS.privateText]) expect(targets).toContain(b);
    // No comment call for a column list; an image without a caption can hold a comment (review 11).
    expect(targets).not.toContain(IDS.columns);
    expect(targets).toContain(IDS.image);
    for (const b of rowBlocks) expect(targets).not.toContain(b);
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string }[];
    expect(notes.filter((n) => n.key === 'comment:block_unscanned').map((n) => n.id)).toEqual([IDS.database]);
    expect(capped.commentCalls).toBe(targets.length);

    // `all` (the default since Task 11b, P8-R95 g: every block comment is read) scans the row blocks too.
    await rm(dir, { recursive: true, force: true });
    dir = runDir('r', base);
    const all = fakeNotion(workspace());
    await run(all);
    for (const b of rowBlocks) expect(commentTargets(all.log)).toContain(b);
    const allNotes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string }[];
    expect(allNotes).toEqual([]);
  });

  // Review 12: a linked copy lists the same rows again; each row's blocks count once.
  it('the block-comment estimate counts each row once when a linked copy lists the same rows', async () => {
    const ws = workspace();
    const LINKED = id(0x370);
    ws.dataSources.get(IDS.dataSource)!.parent = { type: 'database_id', database_id: IDS.database };
    ws.databases.set(LINKED, { ...ws.databases.get(IDS.database)!, id: LINKED, title: text('Kopya'), data_sources: [{ id: IDS.dataSource, name: 'Görevler' }] });
    ws.blocks.set(LINKED, { object: 'block', id: LINKED, type: 'child_database', has_children: false, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, child_database: { title: 'Kopya' }, parent: { type: 'block_id', block_id: IDS.root } });
    ws.children.set(IDS.root, [...ws.children.get(IDS.root)!, LINKED]);
    const fake = fakeNotion(ws);
    await run(fake, { config: { blockComments: 'auto', blockCommentCallCap: 1 } });
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string; detail?: string }[];
    const unscanned = notes.filter((n) => n.key === 'comment:block_unscanned');
    expect(unscanned.map((n) => n.detail)).toEqual(['4 çağrı tahmini; blockComments auto']);
  });

  it('a row block comment is merged with the row page comments', async () => {
    const ws = workspace();
    const page = ws.comments[0]!;
    ws.comments.push(
      { ...page, id: '00000000-0000-4000-8000-000000000a01', discussion_id: '00000000-0000-4000-8000-000000000a02', parent: { type: 'page_id', page_id: IDS.row2 } },
      { ...page, id: '00000000-0000-4000-8000-000000000a03', discussion_id: '00000000-0000-4000-8000-000000000a04', parent: { type: 'block_id', block_id: IDS.row2Item } },
    );
    await run(fakeNotion(ws));
    expect((await read<NotionComment[]>('comments', IDS.row2)).map((c) => c.id)).toEqual(['00000000-0000-4000-8000-000000000a01', '00000000-0000-4000-8000-000000000a03']);
  });

  it('an expired file URL is refreshed from its block once', async () => {
    const fake = fakeNotion(workspace());
    fake.expire(IMAGE_URL);
    const result = await run(fake);
    expect(result.failures).toBe(0);
    expect(fake.fileLog).toEqual([
      { url: `${IMAGE_URL}?sig=1`, status: 403 },
      { url: `${IMAGE_URL}?sig=2`, status: 200 },
    ]);
    expect(fake.log.filter((r) => r.path === `/v1/blocks/${IDS.image}`)).toHaveLength(1);
    const entry = (await readIndex())[sourceKeyOf(IMAGE_URL)];
    expect(entry).toMatchObject({ size: IMAGE_BYTES.length, name: 'foto.png' });
  });

  it('a file that still fails after the refresh is marked failed; the page stays extracted and the rerun retries only the file', async () => {
    const ws = workspace();
    const fake = fakeNotion(ws);
    fake.expire(IMAGE_URL);
    // The block read again fails too.
    fake.fail(`/v1/blocks/${IDS.image}`, 404, 'object_not_found');
    const result = await run(fake);
    expect(result.failures).toBe(1);
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toEqual({ failed: 'notion_http_error', name: 'foto.png' });
    const ledger = await Ledger.open(dir);
    expect(ledger.get(`extract:files:${IDS.private}`)).toMatchObject({ stage: 'failed', code: 'file_failed' });
    expect(ledger.get(`extract:page:${IDS.private}`)).toMatchObject({ stage: 'extracted' });
    expect(await ids('blocks')).toContain(IDS.private);

    // Healed: the rerun does not read the page again; the file's block gives a fresh URL.
    fake.heal(`/v1/blocks/${IDS.image}`);
    fake.log.length = 0;
    const again = await run(fake);
    expect(again.failures).toBe(0);
    expect(fake.log.filter((r) => !isListing(r)).map(line)).toEqual([`GET /v1/blocks/${IDS.image}`]);
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toMatchObject({ size: IMAGE_BYTES.length });
  });

  it('a file over maxFileMb is reported too_large from Content-Length and not downloaded', async () => {
    const fake = fakeNotion(workspace());
    const result = await run(fake, { config: { maxFileMb: IMAGE_BYTES.length / (1024 * 1024) / 2 } });
    expect(result.failures).toBe(0);
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toEqual({ too_large: true, size: IMAGE_BYTES.length, name: 'foto.png', mime: 'image/png' });
    expect(result).toMatchObject({ files: 0, bytes: 0 });
    expect((await readdir(join(dir, 'files'))).sort()).toEqual(['index.json']);
  });

  it('429 waits Retry-After', async () => {
    const fake = fakeNotion(workspace());
    fake.rateLimitOnce(`/v1/blocks/${IDS.root}/children`, 2);
    const result = await run(fake);
    expect(result.failures).toBe(0);
    const tries = fake.log.filter((r) => r.path === `/v1/blocks/${IDS.root}/children` && !r.search.has('start_cursor'));
    expect(tries).toHaveLength(2);
    expect(tries[1]!.at - tries[0]!.at).toBeGreaterThanOrEqual(2000);
    expect(await ids('blocks')).toContain(IDS.root);
  });

  it('a failing object is recorded and the walk continues; exit code 2; the rerun fetches only it', async () => {
    const fake = fakeNotion(workspace());
    fake.fail(`/v1/blocks/${IDS.child}/children`, 404, 'object_not_found');
    const first = await run(fake);
    expect(first.failures).toBe(1);
    expect(extractExitCode(first)).toBe(2);
    const ledger = await Ledger.open(dir);
    expect(ledger.get(`extract:page:${IDS.child}`)).toMatchObject({ stage: 'failed', code: 'notion_http_error' });
    // The walk went on past it.
    for (const p of [IDS.root, IDS.private, IDS.nested, IDS.row1]) expect(await ids('blocks')).toContain(p);
    expect(await ids('blocks')).not.toContain(IDS.child);

    fake.heal(`/v1/blocks/${IDS.child}/children`);
    fake.log.length = 0;
    const second = await run(fake);
    expect(second.failures).toBe(0);
    expect(extractExitCode(second)).toBe(0);
    const fetched = fake.log.filter((r) => !isListing(r)).map(line);
    expect(fetched.length).toBeGreaterThan(0);
    // The page itself, its comments and the synced reference on it — nothing else.
    for (const l of fetched) expect(l.includes(IDS.child) || l.includes(IDS.childText) || l.includes(IDS.orphanRef), l).toBe(true);
    expect(await ids('blocks')).toContain(IDS.child);
  });

  it('without a views endpoint, views come from the inventory; with neither, views is null', async () => {
    const mcpViews = [{ name: 'Pano', type: 'board', group_by: 'Durum' }];
    const inv = { ...inventory(), views: { [IDS.database]: mcpViews } };
    const fake = fakeNotion(workspace());
    await run(fake, { inventory: inv });
    expect(await read('views', IDS.database)).toEqual({ database_id: IDS.database, source: 'mcp', views: mcpViews });
    // One probe, answered 400, and no second try.
    expect(fake.log.filter((r) => r.path === '/v1/views')).toHaveLength(1);

    await rm(dir, { recursive: true, force: true });
    dir = runDir('r', base);
    await run(fakeNotion(workspace()));
    expect(await read('views', IDS.database)).toEqual({ database_id: IDS.database, source: null, views: null });

    await rm(dir, { recursive: true, force: true });
    dir = runDir('r', base);
    const rest = fakeNotion(workspace(), { viewsEndpoint: true });
    await run(rest, { inventory: inv });
    expect(await read('views', IDS.database)).toMatchObject({ source: 'rest', views: [{ object: 'view', name: 'Tablo', type: 'table' }] });
  });

  // Task 11b (P8-R95 d): the rehearsal's views list answered every view as `{ object, id }`; each
  // such partial view is read whole with `GET /v1/views/:id` (one call per view).
  it('a view the list answers partially is read whole by its id', async () => {
    const ws = workspace();
    const listed = ws.views.get(IDS.database)!;
    const fake = fakeNotion(ws, { viewsEndpoint: true, partialViews: true });
    await run(fake);
    expect(await read('views', IDS.database)).toMatchObject({ source: 'rest', views: listed.map((v) => ({ id: (v as { id: string }).id, type: (v as { type: string }).type })) });
    expect(fake.log.filter((r) => r.path.startsWith('/v1/views/')).map((r) => r.path)).toEqual(listed.map((v) => `/v1/views/${(v as { id: string }).id}`));
  });

  // Review 13: a run whose cached views are references (an older extract) reads them again even
  // when the database itself did not change.
  it('cached views that are references are read again on the next extract of the same run', async () => {
    const ws = workspace();
    const fake = fakeNotion(ws, { viewsEndpoint: true });
    await run(fake);
    const path = join(dir, 'extract', 'views', `${IDS.database}.json`);
    const cached = JSON.parse(await readFile(path, 'utf8')) as { views: { id: string }[] };
    await writeFile(path, JSON.stringify({ ...cached, views: cached.views.map((v) => ({ object: 'view', id: v.id })) }));
    const before = fake.log.filter((r) => r.path === '/v1/views').length;
    await run(fake, { now: '2026-11-26T12:00:00.000Z' });
    expect(fake.log.filter((r) => r.path === '/v1/views').length).toBe(before + 1);
    expect(await read('views', IDS.database)).toMatchObject({ views: [{ type: 'table' }] });
  });

  it('the Notion token never reaches the file host and no write request is made', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    // The fake file host throws if it sees an authorization header; every request was a read.
    expect(fake.log.every((r) => r.method === 'GET' || /^\/v1\/data_sources\/[^/]+\/query$/.test(r.path))).toBe(true);
  });

  // --- Fix round 1 (P8-R66) -------------------------------------------------------------------

  it('overlapSince floors to the read minute less a minute; readCovers needs the edit minute to have passed', () => {
    expect(overlapSince('2026-11-20T10:00:30.500Z')).toBe('2026-11-20T09:59:00.000Z');
    expect(overlapSince(new Date('2026-11-20T10:01:00.000Z'))).toBe('2026-11-20T10:00:00.000Z');
    // Read in the edit's minute, or the next one (clock margin): an edit may be missing.
    expect(readCovers('2026-11-20T10:00:00.000Z', '2026-11-20T10:00:30.000Z')).toBe(false);
    expect(readCovers('2026-11-20T10:00:00.000Z', '2026-11-20T10:01:30.000Z')).toBe(false);
    expect(readCovers('2026-11-20T10:00:00.000Z', '2026-11-20T10:02:00.000Z')).toBe(true);
  });

  it('an edit in the same minute as the previous read is fetched again (I1)', async () => {
    const ws = workspace();
    const fake = fakeNotion(ws);
    // First read at 10:00:30, in the minute the fixture objects were last edited (10:00).
    await run(fake, { now: '2026-11-20T10:00:30.000Z' });
    // Someone edits the sub-page at 10:00:40: Notion still says 10:00.
    const para = ws.blocks.get(IDS.childText)! as Record<string, unknown>;
    para.paragraph = { rich_text: text('Aynı dakikada düzeltildi'), color: 'default' };
    fake.log.length = 0;
    await run(fake, { now: '2026-12-01T00:00:00.000Z' });
    const tree = await read<NotionBlockTree[]>('blocks', IDS.child);
    expect(JSON.stringify(tree)).toContain('Aynı dakikada düzeltildi');
    expect(fake.log.some((r) => r.path === `/v1/blocks/${IDS.child}/children`)).toBe(true);

    // That read started long after 10:00: the next run trusts the cache.
    fake.log.length = 0;
    await run(fake, { now: '2026-12-01T00:05:00.000Z' });
    expect(fake.log.filter((r) => !isListing(r)).map(line)).toEqual([]);
  });

  it('a page whose file cannot be downloaded still has its sub-page and inline database extracted (I2)', async () => {
    const ws = workspace();
    const broken = '00000000-0000-4000-8000-0000000002f0';
    ws.blocks.set(broken, { object: 'block', id: broken, type: 'file', has_children: false, file: { type: 'file', file: { url: 'https://files.notion.test/space/gone/eski.pdf?sig=1' }, name: 'eski.pdf', caption: [] } });
    ws.children.get(IDS.root)!.unshift(broken);
    const fake = fakeNotion(ws);
    const result = await run(fake);
    expect(result.failures).toBe(1);
    const ledger = await Ledger.open(dir);
    expect(ledger.get(`extract:page:${IDS.root}`)).toMatchObject({ stage: 'extracted' });
    expect(ledger.get(`extract:files:${IDS.root}`)).toMatchObject({ stage: 'failed', code: 'file_failed' });
    expect((await readIndex())[sourceKeyOf('https://files.notion.test/space/gone/eski.pdf')]).toEqual({ failed: 'file_http_404', name: 'eski.pdf' });
    for (const p of [IDS.child, IDS.nested, IDS.row1, IDS.row2, IDS.row3]) expect(await ids('blocks')).toContain(p);
    expect(await ids('databases')).toEqual([IDS.database]);
  });

  it('a page whose comments fail is failed, but its tree is cached and its subtree walked (I2)', async () => {
    const fake = fakeNotion(workspace());
    fake.fail(`/v1/comments?block_id=${IDS.root}`, 404, 'object_not_found');
    const result = await run(fake);
    expect(result.failures).toBe(1);
    expect((await Ledger.open(dir)).get(`extract:page:${IDS.root}`)).toMatchObject({ stage: 'failed', code: 'notion_http_error' });
    for (const p of [IDS.root, IDS.child, IDS.nested, IDS.row1]) expect(await ids('blocks')).toContain(p);
    expect(await ids('databases')).toEqual([IDS.database]);

    // A failed page whose tree cannot be read again still leads to its cached subtree.
    fake.heal(`/v1/comments?block_id=${IDS.root}`);
    fake.fail(`/v1/blocks/${IDS.root}/children`, 404, 'object_not_found');
    fake.log.length = 0;
    await rm(join(dir, 'extract', 'blocks', `${IDS.child}.json`));
    await run(fake);
    expect(await ids('blocks')).toContain(IDS.child);
  });

  it('a synced reference whose original is not in the extract gets its own children (I3)', async () => {
    const fake = fakeNotion(workspace());
    const result = await run(fake);
    expect(result.failures).toBe(0);
    expect(fake.log.filter((r) => r.path === `/v1/blocks/${IDS.orphanRef}/children`)).toHaveLength(1);
    const tree = await read<NotionBlockTree[]>('blocks', IDS.child);
    expect(tree.find((b) => b.id === IDS.orphanRef)!.children.map((c) => c.id)).toEqual([IDS.orphanText]);
    // The reference to an original that is extracted stays empty and unread.
    expect(fake.log.some((r) => r.path === `/v1/blocks/${IDS.syncedRef}/children`)).toBe(false);
  });

  it('a synced reference Notion will not serve is noted block:synced_missing, not a failure (I3, N2)', async () => {
    const fake = fakeNotion(workspace());
    fake.fail(`/v1/blocks/${IDS.orphanRef}/children`, 404, 'object_not_found');
    const result = await run(fake);
    expect(result.failures).toBe(0);
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string }[];
    expect(notes).toContainEqual({ key: 'block:synced_missing', id: IDS.orphanRef, detail: 'object_not_found' });
    expect((await read<NotionBlockTree[]>('blocks', IDS.child)).find((b) => b.id === IDS.orphanRef)!.children).toEqual([]);
    // A transient failure stays a failure.
    fake.fail(`/v1/blocks/${IDS.orphanRef}/children`, 403, 'restricted_resource');
    expect((await run(fake)).failures).toBe(1);
  });

  it('a file under a filled orphan reference that fails is retried on the next run (N1)', async () => {
    const ws = workspace();
    const pic = '00000000-0000-4000-8000-0000000002a2';
    const picUrl = 'https://files.notion.test/space/orphan/resim.png';
    ws.blocks.set(pic, { object: 'block', id: pic, type: 'image', has_children: false, image: { type: 'file', file: { url: `${picUrl}?sig=1` }, caption: [] } });
    ws.children.get(IDS.orphanRef)!.push(pic);
    const fake = fakeNotion(ws);
    const tries = () => fake.fileLog.filter((f) => f.url.startsWith(picUrl)).length;

    // The file host has no such file yet: the unit fails and the reference stays empty.
    expect((await run(fake)).failures).toBe(1);
    expect((await read<NotionBlockTree[]>('blocks', IDS.child)).find((b) => b.id === IDS.orphanRef)!.children).toEqual([]);
    const first = tries();
    expect(first).toBeGreaterThan(0);

    // Second run: tried again, still failing, still exit 2.
    const second = await run(fake);
    expect(second.failures).toBe(1);
    expect(extractExitCode(second)).toBe(2);
    expect(tries()).toBeGreaterThan(first);

    // The file appears: the third run fills the reference and downloads it.
    ws.files.set(picUrl, { bytes: new TextEncoder().encode('orphan picture'), mime: 'image/png' });
    expect((await run(fake)).failures).toBe(0);
    expect((await read<NotionBlockTree[]>('blocks', IDS.child)).find((b) => b.id === IDS.orphanRef)!.children.map((c) => c.id)).toEqual([IDS.orphanText, pic]);
    expect((await readIndex())[sourceKeyOf(picUrl)]).toMatchObject({ size: 14 });
  });

  it('a refused property-item path is noted path_refused with the property id (N4)', async () => {
    const ws = workspace();
    const row = ws.pages.get(IDS.row1)!;
    row.properties['İlgili']!.id = 'a%2Fb';
    const result = await run(fakeNotion(ws));
    expect(result.failures).toBe(1);
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string; detail?: string }[];
    expect(notes).toContainEqual({ key: 'path_refused', id: IDS.row1, detail: 'property a%2Fb' });
  });

  it('temporary files a killed run left behind are removed on start (N5)', async () => {
    const leftovers = [
      join(dir, 'files', '.00000000-0000-4000-8000-00000000abcd.part'),
      join(dir, 'files', 'index.json.00000000-0000-4000-8000-00000000abce.tmp'),
      join(dir, 'extract', 'pages', `${IDS.root}.json.00000000-0000-4000-8000-00000000abcf.tmp`),
    ];
    await mkdir(join(dir, 'extract', 'pages'), { recursive: true });
    for (const f of leftovers) await writeFile(f, 'half');
    await writeFile(join(dir, 'files', 'keep.txt'), 'not ours');
    await run(fakeNotion(workspace()));
    for (const f of leftovers) expect(existsSync(f), f).toBe(false);
    expect(existsSync(join(dir, 'files', 'keep.txt'))).toBe(true);
  });

  it('a linked child_database without an override is named, not a failure (M10)', async () => {
    const inv = inventory();
    inv.overrides = {};
    const result = await run(fakeNotion(workspace()), { inventory: inv });
    expect(result.failures).toBe(0);
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string }[];
    expect(notes).toContainEqual({ key: 'database:linked_without_override', id: IDS.linkedView, detail: 'object_not_found' });
  });

  it('a 404 for one database\'s views neither fails it nor turns REST views off (M3)', async () => {
    const ws = workspace();
    ws.views.clear();
    const fake = fakeNotion(ws, { viewsEndpoint: true });
    const result = await run(fake, { inventory: { ...inventory(), views: { [IDS.database]: [{ name: 'Pano' }] } } });
    expect(result.failures).toBe(0);
    expect(await read('views', IDS.database)).toEqual({ database_id: IDS.database, source: 'mcp', views: [{ name: 'Pano' }] });
  });

  it('the merged rollup or relation list keeps the last page\'s aggregate (M5)', async () => {
    await run(fakeNotion(workspace()));
    const items = await read<Record<string, NotionPropertyItemList>>('property_items', IDS.row1);
    expect(items[PROP.related]!.property_item).toMatchObject({ served_from: 28 });
  });

  it('the run records when it started and which pages, databases and rows it reached (M6, N3)', async () => {
    expect(await deltaSince(dir)).toBeNull();
    await run(fakeNotion(workspace()));
    const reached = JSON.parse(await readFile(join(dir, 'report', REACHED_FILE), 'utf8')) as Record<string, unknown>;
    expect(reached).toMatchObject({ started: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(await deltaSince(dir)).toBe(overlapSince(reached.started as string));
    expect(reached).toEqual({
      started: reached.started,
      since: null,
      failures: 0,
      pages: [IDS.root, IDS.child, IDS.private, IDS.nested].sort(),
      databases: [IDS.database],
      rows: [IDS.row1, IDS.row2, IDS.row3],
    });
  });

  it('a read with failures keeps the earlier start, so the next delta reaches back to it (Task 10 review I8)', async () => {
    await run(fakeNotion(workspace()), { now: '2026-11-26T09:00:00.000Z' });
    const first = JSON.parse(await readFile(join(dir, 'report', REACHED_FILE), 'utf8')) as { started: string };
    const fake = fakeNotion(workspace());
    fake.fail(`/v1/pages/${IDS.child}`, 404, 'object_not_found');
    await run(fake, { now: '2026-11-26T12:00:00.000Z' });
    const second = JSON.parse(await readFile(join(dir, 'report', REACHED_FILE), 'utf8')) as { started: string; failures: number };
    expect(second.started).toBe(first.started);
    expect(second.failures).toBeGreaterThan(0);
  });

  it('the page object is written again on every read, and a full read keeps each data source\'s row order (Task 10 review I3, I5)', async () => {
    const ws = workspace();
    await run(fakeNotion(ws), { now: '2026-11-26T09:00:00.000Z' });
    ws.pages.get(IDS.child)!.parent = { type: 'page_id', page_id: IDS.private };
    const row1 = ws.pages.get(IDS.row1)!;
    ws.pages.delete(IDS.row1);
    ws.pages.set(IDS.row1, row1);
    await run(fakeNotion(ws), { now: '2026-11-26T12:00:00.000Z' });
    expect((await read<NotionPage>('pages', IDS.child)).parent).toEqual({ type: 'page_id', page_id: IDS.private });
    expect(await read<string[]>('row_order', IDS.dataSource)).toEqual([IDS.row2, IDS.row3, IDS.row1]);
  });

  it('the source key is the sha256 of the URL without its query, as Task 9 computes it (M4)', () => {
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    expect(sourceKeyOf(`${IMAGE_URL}?sig=1`)).toBe(sha(IMAGE_URL));
    expect(sourceKeyOf(IMAGE_URL)).toBe(sha(IMAGE_URL));
  });

  it('two lanes writing the same file at once both succeed (M1)', async () => {
    const path = join(dir, 'same.json');
    await Promise.all(Array.from({ length: 8 }, (_, i) => writePrivate(path, `{"n":${i}}`)));
    expect(JSON.parse(await readFile(path, 'utf8'))).toHaveProperty('n');
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('pool stops taking work after the first error (M9)', async () => {
    const started: number[] = [];
    const p = pool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      started.push(n);
      await new Promise((r) => setTimeout(r, 5));
      if (n === 2) throw new Error('boom');
    });
    await expect(p).rejects.toThrow('boom');
    expect(started.length).toBeLessThanOrEqual(4);
  });
});

describe('FileStore (I4, M7, M8)', () => {
  const MB = 1024 * 1024;
  const url = 'https://files.notion.test/space/x/video.mp4?sig=1';
  const key = sourceKeyOf(url);

  async function store(fetchFile: typeof fetch, o: { maxFileMb?: number; idleTimeoutMs?: number } = {}) {
    return FileStore.open(join(dir, 'files'), { fetchFile, maxFileMb: o.maxFileMb ?? 2, hosts: ['notion.test'], idleTimeoutMs: o.idleTimeoutMs ?? 1000 });
  }
  const leftovers = async () => (await readdir(join(dir, 'files'))).filter((f) => f !== 'index.json');
  const noRefresh = async () => {
    throw new Error('no refresh expected');
  };

  /** A body of `chunks` pieces of `size` bytes, each after `delayMs`; counts what was pulled. */
  function body(chunks: number, size: number, delayMs = 0) {
    const pulled = { n: 0 };
    const stream = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (pulled.n >= chunks) return c.close();
        pulled.n++;
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        c.enqueue(new Uint8Array(size).fill(pulled.n));
      },
    });
    return { stream, pulled };
  }

  it('a Content-Length over the limit is too_large and the body is never read', async () => {
    const b = body(100, MB);
    const fs = await store((async () => new Response(b.stream, { headers: { 'content-length': String(100 * MB), 'content-type': 'video/mp4' } })) as typeof fetch);
    await fs.download({ url, name: 'video.mp4' }, noRefresh);
    expect(fs.entry(key)).toEqual({ too_large: true, size: 100 * MB, name: 'video.mp4', mime: 'video/mp4' });
    expect(b.pulled.n).toBeLessThanOrEqual(1);
    expect(await leftovers()).toEqual([]);
    expect(fs.downloaded).toBe(0);
  });

  it('without Content-Length the streamed bytes stop the transfer at the limit, keeping nothing', async () => {
    const b = body(100, MB);
    const fs = await store((async () => new Response(b.stream)) as typeof fetch);
    await fs.download({ url, name: 'video.mp4' }, noRefresh);
    expect(fs.entry(key)).toMatchObject({ too_large: true, size: 3 * MB });
    expect(b.pulled.n).toBeLessThanOrEqual(4);
    expect(await leftovers()).toEqual([]);
  });

  it('a stalled body fails after the idle timeout and leaves no partial file', async () => {
    let n = 0;
    const stalled = new ReadableStream<Uint8Array>({
      pull(c) {
        if (n++ === 0) c.enqueue(new Uint8Array(10));
        return new Promise(() => undefined); // never another chunk
      },
    });
    const fs = await store((async () => new Response(stalled)) as typeof fetch, { idleTimeoutMs: 50 });
    await expect(fs.download({ url, name: 'video.mp4' }, noRefresh)).rejects.toMatchObject({ code: 'file_stalled' });
    expect(fs.entry(key)).toEqual({ failed: 'file_stalled', name: 'video.mp4' });
    expect(await leftovers()).toEqual([]);
  });

  it('a slow but steady body longer than the idle timeout completes, streamed to disk under its sha', async () => {
    const b = body(6, 1000, 25);
    const fs = await store((async () => new Response(b.stream)) as typeof fetch, { idleTimeoutMs: 60 });
    await fs.download({ url, name: 'video.mp4' }, noRefresh);
    const bytes = new Uint8Array(6000);
    for (let i = 0; i < 6; i++) bytes.fill(i + 1, i * 1000, (i + 1) * 1000);
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(fs.entry(key)).toEqual({ sha, size: 6000, name: 'video.mp4', mime: 'application/octet-stream' });
    expect(new Uint8Array(await readFile(join(dir, 'files', sha)))).toEqual(bytes);
    expect(await mode(join(dir, 'files', sha))).toBe(0o600);
    expect(await leftovers()).toEqual([sha]);
  });

  it('an owner with several expired files is read again once (M7)', async () => {
    const urls = ['https://files.notion.test/a/1.png', 'https://files.notion.test/a/2.png'];
    const fs = await store((async (input: string | URL | Request) => {
      const u = String(input);
      return u.endsWith('sig=2') ? new Response(new TextEncoder().encode(u)) : new Response('denied', { status: 403 });
    }) as typeof fetch);
    let refreshes = 0;
    const value = urls.map((u) => ({ type: 'file', file: { url: `${u}?sig=1` } }));
    await fs.downloadAll([{ value, refresh: async () => (refreshes++, urls.map((u) => ({ type: 'file', file: { url: `${u}?sig=2` } }))) }]);
    expect(refreshes).toBe(1);
    expect(fs.downloaded).toBe(2);
  });

  it('a file on a host that is not Notion\'s is refused without a request (M8)', async () => {
    let calls = 0;
    const fs = await store((async () => (calls++, new Response('x'))) as typeof fetch);
    await expect(fs.download({ url: 'https://evil.test/x.png?sig=1', name: 'x.png' }, noRefresh)).rejects.toMatchObject({ code: 'file_host_refused' });
    await expect(fs.download({ url: 'http://files.notion.test/x.png', name: 'x.png' }, noRefresh)).rejects.toMatchObject({ code: 'file_url_refused' });
    expect(calls).toBe(0);
  });

  it('redirects are followed by hand, each target checked before it is requested, at most 5 hops (N6)', async () => {
    const asked: string[] = [];
    const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
    const routes: Record<string, () => Response> = {
      'https://files.notion.test/a': () => redirect('/b'),
      'https://files.notion.test/b': () => new Response(new TextEncoder().encode('ok')),
      'https://files.notion.test/evil': () => redirect('https://evil.test/x'),
      'https://files.notion.test/loop': () => redirect('/loop'),
    };
    const fs = await store((async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      asked.push(String(input));
      return routes[String(input)]!();
    }) as typeof fetch);
    await fs.download({ url: 'https://files.notion.test/a', name: 'a' }, noRefresh);
    expect(asked).toEqual(['https://files.notion.test/a', 'https://files.notion.test/b']);
    expect(fs.entry(sourceKeyOf('https://files.notion.test/a'))).toMatchObject({ size: 2 });

    asked.length = 0;
    await expect(fs.download({ url: 'https://files.notion.test/evil', name: 'e' }, noRefresh)).rejects.toMatchObject({ code: 'file_host_refused' });
    expect(asked).toEqual(['https://files.notion.test/evil']);

    asked.length = 0;
    await expect(fs.download({ url: 'https://files.notion.test/loop', name: 'l' }, noRefresh)).rejects.toMatchObject({ code: 'file_too_many_redirects' });
    expect(asked).toHaveLength(6);
  });
});
