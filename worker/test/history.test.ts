import { createExecutionContext, createScheduledController, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { FRAGMENT, readBlocks, writeBlocks, type Block, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import worker from '../src/index';
import type { Env } from '../src/env';
import { HEX_CHUNK_BYTES, joinHexChunks, RESTORES_PER_HOUR, SNAPSHOT_CHUNKS } from '../src/history/routes';
import { thinHistory } from '../src/history/thin';
import { room, type PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, send, type Who } from './helpers';
import { connectRoom, until, type RoomClient } from './room-client';

// Version history (Plan 3 Task 10; spec §4, parity §2.17): the page room's gzip Yjs snapshots
// listed newest first with the editors' names, one version's Yjs update, a restore through the
// room (the state before it is kept as a version, the restored one is a `restore` row naming
// its source) and the daily thinning above 70 % of the D1 database's size.

const e = env as unknown as Env;
const DAY = 86_400_000;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@gecmis.test');
  ali = await newUser(owner, 'ali@gecmis.test', 'member');
  bea = await newUser(owner, 'bea@gecmis.test', 'member');
  ts = await createTeamspace(owner, 'Geçmiş alanı', 'closed');
});

/** A page of the teamspace with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], content: string | null = null): Promise<string> {
  const id = await insertPage({ title: 'Geçmiş sayfası', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1, content_json = ?2 WHERE id = ?1`).bind(id, content),
    ...grants.map(([who, level]) =>
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const texts = (blocks: Block[]) => blocks.map((b) => (b.content as { text: string }[] | undefined)?.map((c) => c.text).join('') ?? '');
const docTexts = (doc: Y.Doc) => texts(readBlocks(doc));

async function gzip(data: Uint8Array): Promise<ArrayBuffer> {
  return new Response(new Response(data).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}
async function gunzip(data: ArrayBuffer | number[]): Promise<Uint8Array> {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data);
  return new Uint8Array(await new Response(new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

/** A Yjs update of a document holding `blocks`. */
function updateOf(blocks: Block[]): Uint8Array {
  const d = new Y.Doc();
  writeBlocks(d, blocks, 'replace');
  return Y.encodeStateAsUpdate(d);
}

/** Inserts a history row directly (as the room writes it); returns its id. */
async function addVersion(
  pageId: string, at: number, actors: string[], blocks: Block[], kind: 'auto' | 'restore' = 'auto', restoredFrom: string | null = null, restoredFromAt: number | null = null,
) {
  const id = crypto.randomUUID();
  const gz = await gzip(updateOf(blocks));
  await e.DB.prepare(
    `INSERT INTO history (id, page_id, at, actors, kind, restored_from, restored_from_at, snapshot, bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(id, pageId, at, JSON.stringify(actors), kind, restoredFrom, restoredFromAt, gz, gz.byteLength).run();
  return id;
}

type Version = { id: string; at: number; actors: { id: string; name: string }[]; kind: 'auto' | 'restore'; restored_from: string | null };
async function list(who: Who, pageId: string, query = ''): Promise<{ versions: Version[]; next: number | null }> {
  const res = await send('GET', `/api/pages/${pageId}/history${query}`, who);
  expect(res.status).toBe(200);
  return (await res.json()) as { versions: Version[]; next: number | null };
}
async function errorOf(res: Response) {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}
const restore = (who: Who, pageId: string, vid: string) => send('POST', `/api/pages/${pageId}/history/${vid}/restore`, who, {});
const historyRows = (pageId: string) =>
  e.DB.prepare('SELECT id, at, actors, kind, restored_from, snapshot FROM history WHERE page_id = ? ORDER BY at')
    .bind(pageId).all<{ id: string; at: number; actors: string; kind: string; restored_from: string | null; snapshot: number[] }>()
    .then((r) => r.results);
async function rowTexts(snapshot: number[]): Promise<string[]> {
  const d = new Y.Doc();
  Y.applyUpdate(d, await gunzip(snapshot));
  return docTexts(d);
}

/** One editor of the page: its client's document replaced with these paragraphs (sent to the room). */
function typeOnly(client: RoomClient, ...lines: string[]) {
  writeBlocks(client.doc, lines.map(para), 'replace');
}
const roomOf = (pageId: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId));
const roomTexts = (pageId: string) => runInDurableObject(roomOf(pageId), (inst: PageRoom) => docTexts(inst.document));

/**
 * Swaps the room's D1 binding for one that calls `hook` before every write of a statement whose SQL
 * matches `match` (it may throw, to fail that write, or change the document meanwhile). The room's
 * writes are batches (`roomBatch`, Plan 9 Task 2), so a batch holding such a statement runs the hook once.
 */
const STATEMENT_SQL = Symbol('sql');
function hookRuns(inst: PageRoom, match: RegExp, hook: () => void | Promise<void>) {
  const holder = inst as unknown as { env: Env };
  const real = holder.env;
  const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(st, {
      get(target, key) {
        if (key === STATEMENT_SQL) return sql;
        if (key === 'bind') return (...v: unknown[]) => wrap(target.bind(...v), sql);
        if (key === 'run' && match.test(sql)) return async () => {
          await hook();
          return target.run();
        };
        const val = Reflect.get(target, key);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  const db = new Proxy(real.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (statements.some((st) => match.test(String((st as unknown as Record<symbol, unknown>)[STATEMENT_SQL] ?? '')))) await hook();
          return target.batch(statements);
        };
      }
      const val = Reflect.get(target, key);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  holder.env = { ...real, DB: db };
  return () => void (holder.env = real);
}
/** A server-side edit by `uid` (as a connected editor's update would land): one more paragraph. */
const roomEdit = (inst: PageRoom, uid: string, text: string) => writeBlocks(inst.document, [para(text)], 'append', { uid });
const contentOf = async (page: string) =>
  texts(JSON.parse((await e.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(page).first<{ content_json: string }>())!.content_json) as Block[]);
/** A page whose room holds `lines` typed by `who` and copied to D1, with no version of them yet. */
async function typedPage(who: Who, ...lines: string[]): Promise<string> {
  const page = await pageFor([[who, 'edit']]);
  await runInDurableObject(await room(e, page), async (inst: PageRoom) => {
    writeBlocks(inst.document, lines.map(para), 'replace', { uid: who.id });
    await inst.runDue(Date.now(), { force: true });
  });
  return page;
}

async function open(pageId: string, who: Who): Promise<RoomClient> {
  const c = await connectRoom(pageId, { cookie: who.cookie });
  await c.synced;
  return c;
}

describe('GET /api/pages/:id/history', () => {
  it('lists newest first with editor names and pages with before', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'edit']]);
    const t = Date.now() - 10 * DAY;
    const v1 = await addVersion(page, t, [ali.id], [para('bir')]);
    const v2 = await addVersion(page, t + 1000, [ali.id, bea.id], [para('iki')]);
    const v3 = await addVersion(page, t + 2000, [bea.id], [para('bir')], 'restore', v1, t);
    // Another page's versions never show.
    await addVersion(await pageFor([[ali, 'edit']]), t + 1500, [ali.id], [para('başka')]);

    const all = await list(ali, page);
    expect(all.next).toBeNull();
    expect(all.versions).toEqual([
      { id: v3, at: t + 2000, actors: [{ id: bea.id, name: `Kişi bea@gecmis.test` }], kind: 'restore', restored_from: v1, restored_from_at: t },
      { id: v2, at: t + 1000, actors: [{ id: ali.id, name: 'Kişi ali@gecmis.test' }, { id: bea.id, name: 'Kişi bea@gecmis.test' }], kind: 'auto', restored_from: null, restored_from_at: null },
      { id: v1, at: t, actors: [{ id: ali.id, name: 'Kişi ali@gecmis.test' }], kind: 'auto', restored_from: null, restored_from_at: null },
    ]);

    const first = await list(ali, page, '?limit=2');
    expect(first.versions.map((v) => v.id)).toEqual([v3, v2]);
    expect(first.next).toBe(t + 1000);
    const second = await list(ali, page, `?limit=2&before=${first.next}`);
    expect(second.versions.map((v) => v.id)).toEqual([v1]);
    expect(second.next).toBeNull();
  });

  it('refuses a limit or a cursor that is not a whole number in range', async () => {
    const page = await pageFor([[ali, 'edit']]);
    for (const q of ['?limit=0', '?limit=51', '?limit=abc', '?before=-1', '?before=1.5']) {
      expect(await errorOf(await send('GET', `/api/pages/${page}/history${q}`, ali))).toEqual({ status: 400, code: 'invalid_request' });
    }
  });

  it('a viewer gets 403', async () => {
    const page = await pageFor([[ali, 'view'], [bea, 'comment']]);
    const vid = await addVersion(page, Date.now(), [owner.id], [para('gizli')]);
    for (const who of [ali, bea]) {
      expect(await errorOf(await send('GET', `/api/pages/${page}/history`, who))).toEqual({ status: 403, code: 'forbidden' });
      expect(await errorOf(await send('GET', `/api/pages/${page}/history/${vid}`, who))).toEqual({ status: 403, code: 'forbidden' });
      expect(await errorOf(await restore(who, page, vid))).toEqual({ status: 403, code: 'forbidden' });
    }
    // No access at all: the page does not exist for them.
    const hidden = await pageFor([[bea, 'edit']]);
    expect(await errorOf(await send('GET', `/api/pages/${hidden}/history`, ali))).toEqual({ status: 404, code: 'page_not_found' });
  });
});

describe('GET /api/pages/:id/history/:vid', () => {
  it("GET version returns an update that decodes to that version's blocks", async () => {
    const page = await pageFor([[ali, 'edit_content']]);
    const blocks = [para('Toplantı notları'), para('İkinci satır')];
    const vid = await addVersion(page, Date.now(), [ali.id], blocks);
    const res = await send('GET', `/api/pages/${page}/history/${vid}`, ali);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    // The stored gzip bytes go out as they are, marked gzip; fetch (here as in a browser) inflates
    // them, so the body read is the Yjs update itself.
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes]).toEqual([...(await gunzip((await historyRows(page))[0]!.snapshot))]);
    const d = new Y.Doc();
    Y.applyUpdate(d, bytes);
    expect(readBlocks(d).map((b) => b.id)).toEqual(blocks.map((b) => b.id));
    expect(docTexts(d)).toEqual(['Toplantı notları', 'İkinci satır']);
  });

  it('a 1.5 MB snapshot is read in chunks each within the 2,000,000-byte string cap of D1', async () => {
    const page = await pageFor([[ali, 'edit_content']]);
    // Random bytes do not compress: about 1.5 MB of gzip, the size of a large page's version.
    const raw = new Uint8Array(1_500_000);
    for (let i = 0; i < raw.length; i += 65_536) crypto.getRandomValues(raw.subarray(i, i + 65_536));
    const gz = new Uint8Array(await gzip(raw));
    expect(gz.byteLength).toBeGreaterThan(1_400_000);
    const vid = crypto.randomUUID();
    await e.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, '[]', 'auto', ?4, ?5)`)
      .bind(vid, page, Date.now(), gz, gz.byteLength).run();
    // Local D1 allows SQLite's default string length; remote D1 refuses any value over 2,000,000 bytes.
    const TOO_BIG = 2_000_000;
    const capped = new Proxy(e.DB, {
      get(target, key) {
        if (key === 'batch') return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch(stmts);
          for (const r of results) for (const row of r.results as Record<string, unknown>[]) {
            for (const v of Object.values(row)) if (typeof v === 'string' && v.length > TOO_BIG) throw new Error('D1_ERROR: string or blob too big: SQLITE_TOOBIG');
          }
          return results;
        };
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`https://ernation.test/api/pages/${page}/history/${vid}`, { headers: { cookie: ali.cookie } }),
      { ...e, DB: capped } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    // Not passed through fetch here: the bytes as sent are the stored gzip bytes.
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(gz);
  });

  it('the hex chunks cover the largest snapshot and each stays under 1.8 MB of hex', () => {
    expect(HEX_CHUNK_BYTES * 2).toBeLessThanOrEqual(1_800_000);
    expect(SNAPSHOT_CHUNKS * HEX_CHUNK_BYTES).toBeGreaterThanOrEqual(1_800_000);
    const chunk = (hex: string | null) => ({ results: hex === null ? [] : [{ hex }] }) as unknown as D1Result;
    expect(joinHexChunks([chunk('0A1B'), chunk('FF'), chunk('')])).toEqual(new Uint8Array([0x0a, 0x1b, 0xff]));
    expect(joinHexChunks([chunk(null), chunk(null)])).toBeNull();
  });

  it('unknown version → 404 version_not_found', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const other = await pageFor([[ali, 'edit']]);
    const elsewhere = await addVersion(other, Date.now(), [ali.id], [para('başka sayfa')]);
    const body = { status: 404, code: 'version_not_found' };
    for (const vid of [crypto.randomUUID(), elsewhere, 'bozuk']) {
      expect(await errorOf(await send('GET', `/api/pages/${page}/history/${vid}`, ali))).toEqual(body);
      expect(await errorOf(await restore(ali, page, vid))).toEqual(body);
    }
    const res = await send('GET', `/api/pages/${page}/history/${crypto.randomUUID()}`, ali);
    expect(((await res.json()) as { error: string }).error).toBe('Sürüm bulunamadı.');
  });
});

describe('POST /api/pages/:id/history/:vid/restore', () => {
  it('restore replaces live content, a connected client receives it, and a restore row names the source', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'edit']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    typeOnly(a, 'Eski metin');
    await until(async () => (await roomTexts(page)).includes('Eski metin'), 3000, 'the first edit');
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const [old] = await historyRows(page);
    expect(old!.kind).toBe('auto');
    // Saved after the version: nothing left to snapshot before the restore.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    typeOnly(b, 'Yeni metin');
    await until(async () => (await roomTexts(page)).includes('Yeni metin'), 3000, 'the second edit');
    const changes = await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<number>('n');
    const seq = await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value');

    const res = await restore(ali, page, old!.id);
    expect(res.status).toBe(200);
    const { edited_at } = (await res.json()) as { edited_at: number };
    expect(edited_at).toBeGreaterThan(old!.at);

    expect(await roomTexts(page)).toEqual(['Eski metin']);
    // Both editors get it as a Yjs update.
    await until(() => docTexts(a.doc).join() === 'Eski metin' && docTexts(b.doc).join() === 'Eski metin', 3000, 'the restored text in both clients');
    // D1 holds it at once, with the content's own time; a content save is no tree change.
    const row = await e.DB.prepare('SELECT content_json, content_edited_at, content_edited_by FROM pages WHERE id = ?').bind(page)
      .first<{ content_json: string; content_edited_at: number; content_edited_by: string }>();
    expect(texts(JSON.parse(row!.content_json) as Block[])).toEqual(['Eski metin']);
    expect(row!.content_edited_at).toBe(edited_at);
    expect(row!.content_edited_by).toBe(ali.id);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<number>('n')).toBe(changes);
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value')).toBe(seq);

    const rows = await historyRows(page);
    const last = rows.at(-1)!;
    expect(last).toMatchObject({ kind: 'restore', restored_from: old!.id, actors: JSON.stringify([ali.id]) });
    expect(await rowTexts(last.snapshot)).toEqual(['Eski metin']);
    // The restore row is the version of the restored state: no auto snapshot of it follows.
    expect(await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.clock.snapFirstAt)).toBeNull();
    // Typing goes on after it.
    typeOnly(b, 'Sonra yazıldı');
    await until(async () => (await roomTexts(page)).includes('Sonra yazıldı'), 3000, 'an edit after the restore');
    a.close();
    b.close();
  });

  it('restore keeps the pre-restore state as a version when it had unsaved edits', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const c = await open(page, ali);
    typeOnly(c, 'Birinci');
    await until(async () => (await roomTexts(page)).includes('Birinci'), 3000, 'the first edit');
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    typeOnly(c, 'İkinci, kaydedilmedi');
    await until(async () => (await roomTexts(page)).includes('İkinci, kaydedilmedi'), 3000, 'the unsaved edit');
    const [first] = await historyRows(page);

    expect((await restore(ali, page, first!.id)).status).toBe(200);
    const rows = await historyRows(page);
    expect(rows.map((r) => r.kind)).toEqual(['auto', 'auto', 'restore']);
    expect(await rowTexts(rows[1]!.snapshot)).toEqual(['İkinci, kaydedilmedi']);
    expect(rows[1]!.at).toBeLessThan(rows[2]!.at);
    expect(await rowTexts(rows[2]!.snapshot)).toEqual(['Birinci']);
    expect(await roomTexts(page)).toEqual(['Birinci']);
    c.close();
  });

  it('a restore without unsaved edits writes no extra version', async () => {
    const page = await pageFor([[ali, 'edit']], JSON.stringify([para('Başlangıç')]));
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    expect((await restore(ali, page, vid)).status).toBe(200);
    expect((await historyRows(page)).map((r) => r.kind)).toEqual(['auto', 'restore']);
    expect(await roomTexts(page)).toEqual(['Eski hâli']);
  });

  it('restore recovers a frozen room: writable again, D1 copied, clients told', async () => {
    // D1 content the room could not read: the room started empty, read-only, "too large".
    const page = await pageFor([[ali, 'edit'], [bea, 'view']], '{bozuk json');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Kurtarılan metin')]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    await until(() => a.custom.some((m) => m.type === 'too_large') && a.custom.some((m) => m.type === 'readonly'), 3000, 'the frozen state');
    // The read-only viewer was never writable: it is not told it is.
    expect(b.custom.map((m) => m.type)).toEqual(['hello', 'too_large']);
    // REST writes are refused while frozen.
    expect(await errorOf(await send('PUT', `/api/pages/${page}/content`, ali, { mode: 'replace', markdown: 'x' }))).toEqual({ status: 409, code: 'page_content_frozen' });

    expect((await restore(ali, page, vid)).status).toBe(200);
    await until(() => a.custom.some((m) => m.type === 'writable') && a.custom.some((m) => m.type === 'fits'), 3000, 'writable and fits');
    await until(() => b.custom.some((m) => m.type === 'fits'), 3000, 'fits for the viewer');
    expect(b.custom.map((m) => m.type)).not.toContain('writable');
    expect(docTexts(a.doc)).toEqual(['Kurtarılan metin']);
    const clock = await runInDurableObject(roomOf(page), (inst: PageRoom) => ({ ...inst.clock }));
    expect(clock.seedRejected).toBe(false);
    expect(clock.oversize).toBe(false);
    const row = await e.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(page).first<{ content_json: string }>();
    expect(texts(JSON.parse(row!.content_json) as Block[])).toEqual(['Kurtarılan metin']);
    // The room takes the editor's typing again.
    typeOnly(a, 'Yeniden yazılabilir');
    await until(async () => (await roomTexts(page)).includes('Yeniden yazılabilir'), 3000, 'an edit after the recovery');
    a.close();
    b.close();
  });

  it('restore of a trashed page or a database is refused; the body must be JSON', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const vid = await addVersion(page, Date.now(), [ali.id], [para('çöp')]);
    expect(await errorOf(await send('POST', `/api/pages/${page}/history/${vid}/restore`, ali))).toEqual({ status: 415, code: 'json_required' });
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    expect(await errorOf(await restore(ali, page, vid))).toEqual({ status: 404, code: 'page_not_found' });
  });
});

describe('restore: fix round 1', () => {
  it('a locked page refuses restore with 409 page_locked for edit_content and edit alike; nothing changes', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'edit']], JSON.stringify([para('Kilitli içerik')]));
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(page).run();
    for (const who of [ali, bea]) expect(await errorOf(await restore(who, page, vid))).toEqual({ status: 409, code: 'page_locked' });
    expect((await historyRows(page)).map((r) => r.kind)).toEqual(['auto']);
    expect(await contentOf(page)).toEqual(['Kilitli içerik']);
  });

  it('a snapshot given up before (snapLost) is kept as a version before the restore', async () => {
    const page = await typedPage(ali, 'Sürümü olmayan metin');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    // The alarm's third failed snapshot in a row: it gave the snapshot up.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      inst.clock.snapFirstAt = null;
      inst.clock.snapActors = [];
      inst.clock.snapLost = true;
    });
    expect((await restore(ali, page, vid)).status).toBe(200);
    const rows = await historyRows(page);
    expect(rows.map((r) => r.kind)).toEqual(['auto', 'auto', 'restore']);
    expect(await rowTexts(rows[1]!.snapshot)).toEqual(['Sürümü olmayan metin']);
    expect(await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.clock.snapLost)).toBe(false);
  });

  it('a failed write of the current state refuses restore_unsaved and leaves the content untouched', async () => {
    const page = await typedPage(ali, 'Kaydedilmemiş metin');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    const before = await historyRows(page);
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      const undo = hookRuns(inst, /INSERT INTO history/, () => {
        throw new Error('D1_ERROR: network');
      });
      try {
        return await inst.restore(vid, ali.id);
      } finally {
        undo();
      }
    });
    expect(r).toEqual({ ok: false, code: 'restore_unsaved' });
    expect(await roomTexts(page)).toEqual(['Kaydedilmemiş metin']);
    expect(await contentOf(page)).toEqual(['Kaydedilmemiş metin']);
    expect(await historyRows(page)).toHaveLength(before.length);
    // The alarm keeps the state as a version later.
    expect(await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.clock.snapFirstAt)).not.toBeNull();
  });

  it('a current state too large for any version is restored without it (logged), and the room fits again', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Küçük eski hâl')]);
    // Random letters do not compress: well over the 1.8 MB a row may hold, gzipped. The room is
    // "too large" (no D1 copy) and its snapshot was given up: this state can never be stored.
    const noise = Array.from({ length: 2_600_000 }, () => String.fromCharCode(33 + Math.floor(Math.random() * 90))).join('');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await runInDurableObject(await room(e, page), async (inst: PageRoom) => {
        writeBlocks(inst.document, [para(noise)], 'replace', { uid: ali.id });
        await inst.runDue(Date.now(), { force: true, snapshot: true });
        expect(inst.clock.oversize).toBe(true);
        expect(inst.clock.snapLost).toBe(true);
        return inst.restore(vid, ali.id);
      });
      expect(r.ok).toBe(true);
      expect(warn.mock.calls.some((c) => c[0] === 'ROOM_RESTORE_UNKEPT' && c[1] === page)).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(await roomTexts(page)).toEqual(['Küçük eski hâl']);
    expect(await contentOf(page)).toEqual(['Küçük eski hâl']);
    const clock = await runInDurableObject(roomOf(page), (inst: PageRoom) => ({ ...inst.clock }));
    expect(clock).toMatchObject({ oversize: false, snapLost: false, snapFirstAt: null });
    expect((await historyRows(page)).map((x) => x.kind)).toEqual(['auto', 'restore']);
  });

  it('a frozen room whose state is too large is restored and becomes writable', async () => {
    const page = await pageFor([[ali, 'edit']], '{bozuk json');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Kurtarılan küçük metin')]);
    const noise = Array.from({ length: 2_600_000 }, () => String.fromCharCode(33 + Math.floor(Math.random() * 90))).join('');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await runInDurableObject(await room(e, page), async (inst: PageRoom) => {
        expect(inst.clock.seedRejected).toBe(true);
        // A state over the cap in the frozen room, whose snapshot was given up.
        writeBlocks(inst.document, [para(noise)], 'replace', { uid: ali.id });
        inst.clock.snapLost = true;
        return inst.restore(vid, ali.id);
      });
      expect(r.ok).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const clock = await runInDurableObject(roomOf(page), (inst: PageRoom) => ({ ...inst.clock }));
    expect(clock).toMatchObject({ seedRejected: false, oversize: false });
    expect(await contentOf(page)).toEqual(['Kurtarılan küçük metin']);
    // Writable again: an editor's typing is taken.
    const c = await open(page, ali);
    expect(c.custom.map((m) => m.type)).not.toContain('readonly');
    typeOnly(c, 'Yeniden yazılabilir');
    await until(async () => (await roomTexts(page)).includes('Yeniden yazılabilir'), 3000, 'an edit after the recovery');
    c.close();
  });

  it('a restore row that cannot be written puts the page back as it was and refuses restore_unsaved', async () => {
    const page = await typedPage(ali, 'Önceki metin');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      const undo = hookRuns(inst, /'restore'/, () => {
        throw new Error('D1_ERROR: network');
      });
      try {
        return await inst.restore(vid, ali.id);
      } finally {
        undo();
      }
    });
    expect(r).toEqual({ ok: false, code: 'restore_unsaved' });
    expect(await roomTexts(page)).toEqual(['Önceki metin']);
    // The state before it was kept as a version all the same.
    expect((await historyRows(page)).map((x) => x.kind)).toEqual(['auto', 'auto']);
  });

  it('a page deleted for good while the current state is saved refuses page_not_found and writes nothing', async () => {
    const page = await typedPage(ali, 'Silinecek sayfa');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      const undo = hookRuns(inst, /INSERT INTO history .*'auto'/s, async () => {
        await e.DB.prepare('DELETE FROM pages WHERE id = ?').bind(page).run();
      });
      try {
        return await inst.restore(vid, ali.id);
      } finally {
        undo();
      }
    });
    expect(r).toEqual({ ok: false, code: 'page_not_found' });
    expect(await roomTexts(page)).toEqual(['Silinecek sayfa']);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM history WHERE page_id = ? AND kind = 'auto' AND id <> ?`).bind(page, vid).first<number>('n')).toBe(0);
  });

  it('typing while the current state is saved is taken into the same version: no extra versions, the restore goes on', async () => {
    const page = await typedPage(ali, 'İlk metin');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      let n = 0;
      const undo = hookRuns(inst, /INTO history .*'auto'|UPDATE history/s, () => {
        if (n++ < 2) roomEdit(inst, bea.id, `Kayıt sırasında ${n}`);
      });
      try {
        return await inst.restore(vid, ali.id);
      } finally {
        undo();
      }
    });
    expect(r.ok).toBe(true);
    const rows = await historyRows(page);
    expect(rows.map((x) => x.kind)).toEqual(['auto', 'auto', 'restore']);
    expect(await rowTexts(rows[1]!.snapshot)).toEqual(['İlk metin', 'Kayıt sırasında 1', 'Kayıt sırasında 2']);
    expect(JSON.parse(rows[1]!.actors)).toEqual([ali.id, bea.id]);
    expect(await roomTexts(page)).toEqual(['Eski hâli']);
  });

  it('when typing never stops while the current state is saved, the restore refuses restore_busy and changes nothing', async () => {
    const page = await typedPage(ali, 'Durmayan yazı');
    const vid = await addVersion(page, Date.now() - 1000, [ali.id], [para('Eski hâli')]);
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      let n = 0;
      const undo = hookRuns(inst, /INTO history .*'auto'|UPDATE history/s, () => roomEdit(inst, bea.id, `Tuş ${++n}`));
      try {
        return await inst.restore(vid, ali.id);
      } finally {
        undo();
      }
    });
    expect(r).toEqual({ ok: false, code: 'restore_busy' });
    expect((await roomTexts(page))[0]).toBe('Durmayan yazı');
    // One version of the state before, rewritten on each try, not one per try.
    expect((await historyRows(page)).map((x) => x.kind)).toEqual(['auto', 'auto']);
  });

  it('the restore row keeps the restored version time, and the answer names the restored state', async () => {
    const page = await pageFor([[ali, 'edit']], JSON.stringify([para('Şimdiki')]));
    const at = Date.now() - 5000;
    const vid = await addVersion(page, at, [ali.id], [para('Eski hâli')]);
    const res = await restore(ali, page, vid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { edited_at: number; state: { client: number; clock: number } };
    expect(body.state.client).toEqual(expect.any(Number));
    expect(body.state.clock).toBeGreaterThan(0);
    // Thinning (or anything) removes the restored version: the label's time stays.
    await e.DB.prepare('DELETE FROM history WHERE id = ?').bind(vid).run();
    const [row] = (await list(ali, page)).versions;
    expect(row).toMatchObject({ kind: 'restore', restored_from: vid, restored_from_at: at });
  });

  it(`at most ${RESTORES_PER_HOUR} restores a person and page an hour: 429 restore_limited with Retry-After`, async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']], JSON.stringify([para('Sınır')]));
    const vid = await addVersion(page, Date.now() - 7_200_000, [ali.id], [para('Eski')]);
    const now = Date.now();
    // An older restore (more than an hour ago) does not count; nine recent ones by Ali do.
    await addVersion(page, now - 3_700_000, [ali.id], [para('çok eski')], 'restore', vid);
    for (let i = 0; i < RESTORES_PER_HOUR - 1; i++) await addVersion(page, now - 600_000 + i, [ali.id], [para(`r${i}`)], 'restore', vid);
    expect((await restore(ali, page, vid)).status).toBe(200);
    const res = await restore(ali, page, vid);
    expect(await errorOf(res.clone())).toEqual({ status: 429, code: 'restore_limited' });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(2900);
    expect(((await res.json()) as { error: string }).error).toBe(`Bu sayfada bir saatte en çok ${RESTORES_PER_HOUR} kez geri yükleme yapabilirsiniz; biraz sonra yeniden deneyin.`);
    // Another person is counted on their own.
    expect((await restore(bea, page, vid)).status).toBe(200);
  });
});

describe('thinHistory', () => {
  it('above 70 %: every version under 7 days stays, one per page and day from 7 to 90 days, one per page and week older; logged', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const now = Date.UTC(2027, 5, 15, 12);
    const day = (n: number) => Math.floor((now - n * DAY) / DAY) * DAY; // the start of the UTC day n days back
    const week = (n: number) => Math.floor((now - n * 7 * DAY) / (7 * DAY)) * (7 * DAY); // the start of a week n weeks back
    const ids = {
      fresh1: await addVersion(page, now - 2 * DAY, [ali.id], [para('a')]),
      fresh2: await addVersion(page, now - 2 * DAY + 60_000, [ali.id], [para('b')]),
      midEarly: await addVersion(page, day(30) + 3_600_000, [ali.id], [para('c')]),
      midLate: await addVersion(page, day(30) + 20 * 3_600_000, [ali.id], [para('d')]),
      midOtherDay: await addVersion(page, day(31) + 3_600_000, [ali.id], [para('e')]),
      oldWeekA: await addVersion(page, week(30) + DAY, [ali.id], [para('f')]),
      oldWeekB: await addVersion(page, week(30) + 3 * DAY, [ali.id], [para('g')]),
      oldWeekLast: await addVersion(page, week(30) + 5 * DAY, [ali.id], [para('h')]),
      oldOtherWeek: await addVersion(page, week(32) + DAY, [ali.id], [para('i')]),
    };
    const other = await pageFor([[ali, 'edit']]);
    const otherA = await addVersion(other, week(30) + 2 * DAY, [ali.id], [para('j')]);
    const otherB = await addVersion(other, week(30) + 4 * DAY, [ali.id], [para('k')]);
    // (Earlier tests of this file left versions of their own pages, which this run thins too.)
    const kept = async () =>
      new Set((await e.DB.prepare('SELECT id FROM history WHERE page_id IN (?1, ?2)').bind(page, other).all<{ id: string }>()).results.map((r) => r.id));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Far under 70 % of the limit: nothing is touched and nothing is logged.
    expect(await thinHistory(e.DB, now, { limitBytes: 1e15 })).toMatchObject({ deleted: 0 });
    for (const id of [...Object.values(ids), otherA, otherB]) expect((await kept()).has(id)).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    // Over it.
    expect((await thinHistory(e.DB, now, { limitBytes: 1 })).deleted).toBeGreaterThanOrEqual(4);
    const left = await kept();
    expect(left.size).toBe(7);
    for (const id of [ids.midEarly, ids.oldWeekA, ids.oldWeekB, otherA]) expect(left.has(id), id).toBe(false);
    for (const id of [ids.fresh1, ids.fresh2, ids.midLate, ids.midOtherDay, ids.oldWeekLast, ids.oldOtherWeek, otherB]) expect(left.has(id), id).toBe(true);
    // The log line: the database size, the limit and what history holds.
    expect(warn).toHaveBeenCalledWith('D1_ABOVE_70', expect.objectContaining({ bytes: expect.any(Number), limit: 1, historyBytes: expect.any(Number), historyRows: expect.any(Number) }));
    // Already thin: a second run deletes nothing.
    expect(await thinHistory(e.DB, now, { limitBytes: 1 })).toMatchObject({ deleted: 0 });
    warn.mockRestore();
  });

  it('the thinning is at most 2 D1 calls', async () => {
    const counted = countingDb(e.DB);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await thinHistory(counted.db, Date.now(), { limitBytes: 1 });
    vi.restoreAllMocks();
    expect(counted.calls()).toBeLessThanOrEqual(2);
    const { THIN_D1_CALLS } = await import('../src/history/thin');
    expect(THIN_D1_CALLS).toBe(2);
  });

  it('the daily cron runs the thinning (under the default limit it deletes nothing)', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const now = Date.now();
    const a = await addVersion(page, now - 400 * DAY, [ali.id], [para('eski 1')]);
    const b = await addVersion(page, now - 400 * DAY + 1000, [ali.id], [para('eski 2')]);
    await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
    const left = (await e.DB.prepare('SELECT id FROM history WHERE page_id = ?').bind(page).all<{ id: string }>()).results.map((r) => r.id);
    expect(left.sort()).toEqual([a, b].sort());
  });
});

// The room's restore on its own (the route checks access; the room checks the version is this page's).
describe('PageRoom.restore', () => {
  it("refuses another page's version", async () => {
    const page = await pageFor([[ali, 'edit']]);
    const other = await pageFor([[ali, 'edit']]);
    const vid = await addVersion(other, Date.now(), [ali.id], [para('başka')]);
    const stub = await room(e, page);
    expect(await stub.restore(vid, ali.id)).toEqual({ ok: false, code: 'version_not_found' });
    expect(await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.document.getXmlFragment(FRAGMENT).length)).toBeGreaterThan(0);
  });
});
