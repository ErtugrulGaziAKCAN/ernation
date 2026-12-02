import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type MigrateConfig } from '../src/config';
import { extract, extractExitCode, NOTES_FILE, type ExtractResult } from '../src/extract/walk';
import { sourceKeyOf, type FileEntry } from '../src/extract/files';
import type { Inventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import type { NotionBlockTree, NotionComment, NotionPage, NotionPropertyItemList } from '../src/notion/types';
import { runDir } from '../src/run-dir';
import { fakeNotion, line, type FakeNotion, type Req } from './fake-notion';
import { IDS, IMAGE_BYTES, IMAGE_URL, inventory, PROP, RELATED, workspace } from './fixtures/workspace';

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
async function run(fake: FakeNotion, o: { config?: Partial<MigrateConfig>; since?: string; inventory?: Inventory } = {}): Promise<ExtractResult> {
  const ledger = await Ledger.open(dir);
  return extract({
    client: fake.client(),
    ledger,
    dir,
    inventory: o.inventory ?? inventory(),
    config: { ...structuredClone(DEFAULT_CONFIG), ...o.config },
    ...(o.since ? { since: o.since } : {}),
    fetchFile: fake.fetchFile,
  });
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

    // The walk keeps to the configured rate: at 2.5/s the virtual clock ran ≥ 400 ms per request.
    // (Exact spacing of concurrent calls is the client's own test.)
    expect(fake.clock.t).toBeGreaterThanOrEqual((fake.log.length - 1) * 400);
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
    // No comment call for blocks without text (columns, an image without a caption).
    expect(targets).not.toContain(IDS.columns);
    expect(targets).not.toContain(IDS.image);
    for (const b of rowBlocks) expect(targets).not.toContain(b);
    const notes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string; id: string }[];
    expect(notes.filter((n) => n.key === 'comment:block_unscanned').map((n) => n.id)).toEqual([IDS.database]);
    expect(capped.commentCalls).toBe(targets.length);

    // `all` scans the row blocks too.
    await rm(dir, { recursive: true, force: true });
    dir = runDir('r', base);
    const all = fakeNotion(workspace());
    await run(all, { config: { blockComments: 'all' } });
    for (const b of rowBlocks) expect(commentTargets(all.log)).toContain(b);
    const allNotes = JSON.parse(await readFile(join(dir, 'report', NOTES_FILE), 'utf8')) as { key: string }[];
    expect(allNotes).toEqual([]);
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

  it('a file that still fails after the refresh is marked failed and fails its page', async () => {
    const ws = workspace();
    const fake = fakeNotion(ws);
    fake.expire(IMAGE_URL);
    // The block read again still carries the expired signature.
    fake.fail(`/v1/blocks/${IDS.image}`, 404, 'object_not_found');
    const result = await run(fake);
    expect(result.failures).toBe(1);
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toEqual({ failed: 'notion_http_error', name: 'foto.png' });
    const ledger = await Ledger.open(dir);
    expect(ledger.get(`extract:page:${IDS.private}`)).toMatchObject({ stage: 'failed', code: 'file_failed' });

    // Healed: the rerun reads the page again and gets the file.
    fake.heal(`/v1/blocks/${IDS.image}`);
    const again = await run(fake);
    expect(again.failures).toBe(0);
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toMatchObject({ size: IMAGE_BYTES.length });
  });

  it('a file over maxFileMb is downloaded but flagged too_large', async () => {
    const fake = fakeNotion(workspace());
    await run(fake, { config: { maxFileMb: IMAGE_BYTES.length / (1024 * 1024) / 2 } });
    expect((await readIndex())[sourceKeyOf(IMAGE_URL)]).toMatchObject({ size: IMAGE_BYTES.length, too_large: true });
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
    for (const l of fetched) expect(l.includes(IDS.child) || l.includes(IDS.childText), l).toBe(true);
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

  it('the Notion token never reaches the file host and no write request is made', async () => {
    const fake = fakeNotion(workspace());
    await run(fake);
    // The fake file host throws if it sees an authorization header; every request was a read.
    expect(fake.log.every((r) => r.method === 'GET' || /^\/v1\/data_sources\/[^/]+\/query$/.test(r.path))).toBe(true);
  });
});
