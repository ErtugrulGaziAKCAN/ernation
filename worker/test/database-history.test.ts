import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import { RESTORE_MAX_PURGED_ROWS, SNAPSHOT_MAX_GZIP_BYTES } from '../src/databases/versions';
import type { Env } from '../src/env';
import { HEX_CHUNK_BYTES, RESTORES_PER_HOUR } from '../src/history/routes';
import { purgeTrash } from '../src/pages/write';
import { drainRoomPurges } from '../src/rooms/purge';
import { room } from '../src/rooms/page-room';
import { dbHelpers, json, ops as dbOps, pid, rows as dbRows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, ORIGIN, send, type Who } from './helpers';
import { connectRoom, until } from './room-client';
import { FRAGMENT } from '@ernation/shared';
import * as Y from 'yjs';

// Database versions (Plan 4 Task 9, P4-R15/R16/R18/R44): the Workspace DO snapshots a database
// after its writes (gzip JSON in `history`, format 'database'), the history routes list, preview
// and restore them with `edit` on the database, and a restore brings back the schema, the views
// and the rows' titles, icons and values (never their bodies), as Plan 3's page restores do.

const e = env as unknown as Env;
const DAY = 86_400_000;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@dbgecmis.test');
  ali = await newUser(owner, 'ali@dbgecmis.test', 'member');
  bea = await newUser(owner, 'bea@dbgecmis.test', 'member');
  can = await newUser(owner, 'can@dbgecmis.test', 'member');
  ts = await createTeamspace(owner, 'Veritabanı geçmişi', 'closed');
});

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace; ali makes the databases. */
const fixtures = dbHelpers(() => ({ owner, teamspace: ts, parentTitle: 'Üst' }));
const pageFor = fixtures.pageFor;
const newDb = (title: string, properties: unknown[] = [], others: [Who, Level][] = []) => fixtures.newDb(ali, title, properties, others);
const ops = (db: string, list: unknown[]) => dbOps(ali, db, list);
const rows = (db: string, list: unknown[], who: Who = ali) => dbRows<{ id: string; title: string }>(who, db, list);
async function refusal(res: Response) {
  const body = (await res.json()) as { code: string };
  return { status: res.status, code: body.code };
}
async function write(row: string, values: Record<string, unknown>) {
  const res = await send('PATCH', `/api/pages/${row}/properties`, ali, { values });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
}
const stored = async (row: string) => {
  const r = await e.DB.prepare('SELECT title, props, trashed_at, content_json FROM pages WHERE id = ?').bind(row).first<{ title: string; props: string | null; trashed_at: number | null; content_json: string | null }>();
  return r ? { ...r, props: JSON.parse(r.props ?? '{}') as Record<string, any> } : null;
};
const text = (t: string) => [{ type: 'text', text: t, styles: {} }];
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Makes every due database snapshot due now and runs the DO's alarm work. */
const snapshotNow = () =>
  runInDurableObject(ws(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
const versions = async (db: string, who: Who = ali) => {
  const res = await send('GET', `/api/pages/${db}/history`, who);
  expect(res.status).toBe(200);
  return (await json(res)).versions as { id: string; at: number; kind: string; restored_from: string | null; restored_from_at: number | null; actors: { id: string; name: string }[] }[];
};
const restore = (db: string, vid: string, who: Who = ali) => send('POST', `/api/pages/${db}/history/${vid}/restore`, who, {});
/** Trashes rows and deletes them for good (purgeTrash a day past the 30), their rooms queued. */
async function purge(ids: string[]) {
  for (const id of ids) expect((await send('DELETE', `/api/pages/${id}`, ali)).status).toBe(200);
  await e.DB.prepare(`UPDATE pages SET trashed_at = 1 WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).run();
  await purgeTrash(e.DB, 31 * DAY + 10);
}

describe('scheduled database versions (P4-R44)', () => {
  it('value writes schedule a database version after the idle time', async () => {
    const { id: db, schema } = await newDb('Zamanlanan', [{ name: 'Adet', type: 'number' }]);
    const [a] = await rows(db, [{ title: 'Bir' }]);
    const before = Date.now();
    await write(a!.id, { [pid(schema, 'Adet')]: 3 });
    const { due, alarm } = await runInDurableObject(ws(), async (_inst: Workspace, state) => ({
      due: state.storage.sql.exec<{ db_id: string; first_at: number; last_at: number }>('SELECT db_id, first_at, last_at FROM snapshot_due WHERE db_id = ?', db).toArray()[0],
      alarm: await state.storage.getAlarm(),
    }));
    expect(due).toBeDefined();
    expect(due!.last_at).toBeGreaterThanOrEqual(before);
    // The idle time (2 minutes, as a page's) after the last write, never later than first + 10 minutes.
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(due!.last_at + 120_000);
    expect(alarm!).toBeGreaterThan(Date.now());
    expect(await versions(db)).toHaveLength(0);
    await snapshotNow();
    const list = await versions(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'auto', restored_from: null, actors: [{ id: ali.id, name: expect.any(String) }] });
    const row = await e.DB.prepare(`SELECT format, bytes FROM history WHERE id = ?`).bind(list[0]!.id).first<{ format: string; bytes: number }>();
    expect(row).toMatchObject({ format: 'database' });
    expect(row!.bytes).toBeGreaterThan(0);
  });

  it('no snapshot when the database version did not change since the last one', async () => {
    const { id: db } = await newDb('Aynı sürüm');
    await rows(db, [{ title: 'Bir' }]);
    await snapshotNow();
    expect(await versions(db)).toHaveLength(1);
    // Due again without any change (a reconcile, a restarted alarm): nothing new is written.
    await runInDurableObject(ws(), (_inst: Workspace, state) => {
      state.storage.sql.exec('INSERT OR REPLACE INTO snapshot_due (db_id, first_at, last_at, actors) VALUES (?, 0, 0, ?)', db, JSON.stringify([ali.id]));
    });
    await snapshotNow();
    expect(await versions(db)).toHaveLength(1);
  });

  it('a snapshot over the size cap is skipped and logged', async () => {
    const { id: db } = await newDb('Çok büyük');
    await rows(db, [{ title: 'Bir' }, { title: 'İki' }]);
    expect(SNAPSHOT_MAX_GZIP_BYTES).toBe(1_800_000);
    const logged = await runInDurableObject(ws(), async (inst: Workspace, state) => {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cap = inst.snapshotMaxBytes;
      inst.snapshotMaxBytes = 10;
      try {
        state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
        await inst.alarm();
        return spy.mock.calls.map((c) => c.join(' '));
      } finally {
        inst.snapshotMaxBytes = cap;
        spy.mockRestore();
      }
    });
    expect(logged).toContain(`DB_SNAPSHOT_TOO_LARGE ${db} 2`);
    expect(await versions(db)).toHaveLength(0);
  });
});

describe('database history routes (P4-R16)', () => {
  it('the history list of a database shows it; GET returns schema, row titles and row_count', async () => {
    const { id: db, schema } = await newDb('Listeli', [{ name: 'Not', type: 'rich_text' }]);
    const made = await rows(db, [{ title: 'Elma' }, { title: 'Armut' }]);
    await snapshotNow();
    const [v] = await versions(db);
    const res = await send('GET', `/api/pages/${db}/history/${v!.id}`, ali);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const body = await json(res);
    expect(body.schema.properties.map((p: { id: string }) => p.id)).toEqual(schema.properties.map((p) => p.id));
    expect(body.views).toHaveLength(1);
    expect(body.rows).toEqual(made.map((r) => ({ id: r.id, title: r.title })));
    expect(body.row_count).toBe(2);
    expect((await send('GET', `/api/pages/${db}/history/${crypto.randomUUID()}`, ali)).status).toBe(404);
  });

  it('the preview leaves out the rows the reader cannot see, in its titles and in row_count (P4-R79)', async () => {
    const { id: db } = await newDb('Gizli başlık', [], [[can, 'edit']]);
    const [, b] = await rows(db, [{ title: 'Açık' }, { title: 'Çok gizli başlık' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(b!.id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${b!.id}`, `u:${ali.id}`),
    ]);
    await snapshotNow();
    const [v] = await versions(db, can);
    const res = await send('GET', `/api/pages/${db}/history/${v!.id}`, can);
    const raw = await res.text();
    expect(raw).not.toContain('Çok gizli');
    // The count is the reader's too: it never tells how many rows are hidden.
    expect(JSON.parse(raw)).toMatchObject({ rows: [{ title: 'Açık' }], row_count: 1 });
    const owner = JSON.parse(await (await send('GET', `/api/pages/${db}/history/${v!.id}`, ali)).text()) as { row_count: number };
    expect(owner.row_count).toBe(2);
  });

  it("the preview masks its views' ids of hidden rows; a restore writes the stored ids back (Task 1 fix round 2)", async () => {
    const own = (id: string) =>
      e.DB.batch([
        e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
        e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${id}`, `u:${ali.id}`),
      ]);
    const { id: other, parent } = await newDb('Dış veritabanı', [], [[can, 'edit']]);
    const [outOpen, outSecret] = await rows(other, [{ title: 'Dış açık' }, { title: 'Dış gizli başlık' }]);
    const { id: db } = await fixtures.newDb(ali, 'Süzgeçli geçmiş', [], [], { parent });
    let s = await ops(db, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: db } } }]);
    s = await ops(db, [{ op: 'add', property: { name: 'Dış', type: 'relation', config: { target: other } } }]);
    const [open_, secret] = await rows(db, [{ title: 'Açık satır' }, { title: 'Gizli satır başlığı' }]);
    await own(secret!.id);
    await own(outSecret!.id);
    const [bagli, dis] = [pid(s, 'Bağlı'), pid(s, 'Dış')];
    const filter = { or: [
      { property: bagli, condition: 'contains', value: secret!.id },
      { property: bagli, condition: 'contains', value: open_!.id },
      { property: dis, condition: 'contains', value: outSecret!.id },
      { property: dis, condition: 'contains', value: outOpen!.id },
    ] };
    const [view] = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<string>('views'))!);
    const saved = await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: view.id, patch: { filter } }] });
    expect(saved.status).toBe(200);
    await write(open_!.id, { [bagli]: [secret!.id] });
    await snapshotNow();
    const [v] = await versions(db, can);
    // can edits the database but sees neither hidden row: their ids and titles stay out of the preview.
    const res = await send('GET', `/api/pages/${db}/history/${v!.id}`, can);
    const raw = await res.text();
    expect(res.status, raw).toBe(200);
    for (const hidden of [secret!.id, outSecret!.id, 'Gizli satır başlığı', 'Dış gizli başlık']) expect(raw).not.toContain(hidden);
    expect(JSON.parse(raw).views[0].filter).toEqual({ or: [
      { property: bagli, condition: 'contains', value: { $hidden: 0 } }, filter.or[1], { property: dis, condition: 'contains', value: { $hidden: 1 } }, filter.or[3],
    ] });
    // The owner's preview shows the stored ids.
    expect(JSON.parse(await (await send('GET', `/api/pages/${db}/history/${v!.id}`, ali)).text()).views[0].filter).toEqual(filter);
    // The view changes; can restores the version: the stored ids come back, not the masked ones.
    expect((await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: view.id, patch: { filter: null } }] })).status).toBe(200);
    await write(open_!.id, { [bagli]: [] });
    const restored = await restore(db, v!.id, can);
    expect(restored.status, await restored.clone().text()).toBe(200);
    const stored = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<string>('views'))!);
    expect(stored[0].filter).toEqual(filter);
  });

  it('a version preview reads a bounded number of rows: one call without ids in its views, a second by id with them (review N3)', async () => {
    const { id: other, parent } = await newDb('Büyük hedef', [], [[can, 'edit']]);
    // A related database of 300 rows: the preview never walks it.
    const outRows = await rows(other, Array.from({ length: 300 }, (_, i) => ({ title: `Hedef ${i}` })));
    const { id: db } = await fixtures.newDb(ali, 'Ölçülen önizleme', [], [], { parent });
    const s = await ops(db, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target: other } } }]);
    const [row] = await rows(db, [{ title: 'Satır' }]);
    await write(row!.id, { [pid(s, 'Hedef')]: [outRows[0]!.id] });
    await snapshotNow();
    const [plain] = await versions(db, can);
    const [view] = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<string>('views'))!);
    const filter = { or: [{ property: pid(s, 'Hedef'), condition: 'contains', value: outRows[1]!.id }, { property: pid(s, 'Hedef'), condition: 'contains', value: crypto.randomUUID() }] };
    expect((await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: view.id, patch: { filter } }] })).status).toBe(200);
    await write(row!.id, { [pid(s, 'Hedef')]: [] });
    await snapshotNow();
    const [withIds] = await versions(db, can);
    expect(withIds!.id).not.toBe(plain!.id);
    const measure = (vid: string) =>
      runInDurableObject(ws(), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const counted = countingDb(real.DB);
        holder.env = { ...real, DB: counted.db };
        try {
          const r = await inst.versionPreview({ id: can.id, role: can.role }, db, vid);
          return { ok: r.ok, calls: counted.calls(), read: counted.rowsRead() };
        } finally {
          holder.env = real;
        }
      });
    // Measured (spec §12): without ids one call (26 rows read alone, more as the reader's ACLs grow
    // with this file's other tests); with 2 ids a second call looks each up by id (+9). Never the
    // related database's 300 rows.
    const [p, w] = [await measure(plain!.id), await measure(withIds!.id)];
    expect([p.ok, p.calls, w.ok, w.calls]).toEqual([true, 1, true, 2]);
    expect(p.read).toBeLessThanOrEqual(60);
    expect(w.read - p.read).toBeLessThanOrEqual(12);
  });

  it('history list, version and restore of a database need edit (edit_content → 403 on each)', async () => {
    const { id: db } = await newDb('Seviyeler', [], [[bea, 'edit_content'], [can, 'edit']]);
    await rows(db, [{ title: 'Bir' }]);
    await snapshotNow();
    const [v] = await versions(db);
    expect(await refusal(await send('GET', `/api/pages/${db}/history`, bea))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('GET', `/api/pages/${db}/history/${v!.id}`, bea))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await restore(db, v!.id, bea))).toEqual({ status: 403, code: 'forbidden' });
    expect((await send('GET', `/api/pages/${db}/history`, can)).status).toBe(200);
    expect((await send('GET', `/api/pages/${db}/history/${v!.id}`, can)).status).toBe(200);
    expect((await restore(db, v!.id, can)).status).toBe(200);
  });

  it('a database version over 1 MB of gzip is listed, previewed and restored', async () => {
    const { id: db, schema } = await newDb('Büyük', [{ name: 'Metin', type: 'rich_text' }]);
    const metin = pid(schema, 'Metin');
    // Text that barely compresses: 80 rows of 20,000 characters (≈ 1.2 MB of gzip).
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const noise = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % 64]).join('');
    const ids: string[] = [];
    for (let i = 0; i < 80; i += 3) {
      const made = await rows(db, Array.from({ length: Math.min(3, 80 - i) }, (_, k) => ({ title: `Satır ${i + k}`, values: { [metin]: text(noise(20_000)) } })));
      ids.push(...made.map((r) => r.id));
    }
    await snapshotNow();
    const [v] = await versions(db);
    const bytes = (await e.DB.prepare('SELECT bytes FROM history WHERE id = ?').bind(v!.id).first<number>('bytes'))!;
    expect(bytes).toBeGreaterThan(HEX_CHUNK_BYTES);
    expect(bytes).toBeLessThanOrEqual(1_800_000);
    const preview = await json(await send('GET', `/api/pages/${db}/history/${v!.id}`, ali));
    expect(preview.row_count).toBe(80);
    await write(ids[0]!, { [metin]: text('kısa') });
    const res = await restore(db, v!.id);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect((await stored(ids[0]!))!.props[metin][0].text).toHaveLength(20_000);
  });
});

describe('restoring a database version (P4-R15, P4-R18)', () => {
  it('restore brings back a deleted property with its values, old values of edited rows, a trashed row, a purged row with an empty body, and trashes rows added after the version', async () => {
    const { id: db, schema } = await newDb('Geri yükle', [{ name: 'Adet', type: 'number' }, { name: 'Not', type: 'rich_text' }]);
    const [adet, not] = [pid(schema, 'Adet'), pid(schema, 'Not')];
    const [a, b, c] = await rows(db, [
      { title: 'A', values: { [adet]: 1, [not]: text('a notu') } },
      { title: 'B', values: { [adet]: 2 } },
      { title: 'C', icon: '🍋', values: { [adet]: 3 } },
    ]);
    await snapshotNow();
    const [v] = await versions(db);
    await ops(db, [{ op: 'delete', id: not }]);
    await write(a!.id, { [adet]: 10, title: 'A yeni' });
    expect((await send('DELETE', `/api/pages/${b!.id}`, ali)).status).toBe(200);
    await purge([c!.id]);
    expect(await stored(c!.id)).toBeNull();
    const [d] = await rows(db, [{ title: 'D sonradan' }]);
    const res = await restore(db, v!.id);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect(await json(res)).toEqual({ restored: 2, trashed: 1, recreated: 1, skipped: 0, left: 0 });
    const got = await json(await send('GET', `/api/databases/${db}`, ali));
    expect(got.database.schema.properties.map((p: { id: string }) => p.id)).toContain(not);
    expect(await stored(a!.id)).toMatchObject({ title: 'A', trashed_at: null, props: { [adet]: 1, [not]: text('a notu') } });
    expect(await stored(b!.id)).toMatchObject({ title: 'B', trashed_at: null, props: { [adet]: 2 } });
    const cc = await e.DB.prepare('SELECT title, icon, props, content_json, trashed_at, kind, parent_id FROM pages WHERE id = ?').bind(c!.id).first<any>();
    expect(cc).toMatchObject({ title: 'C', icon: '🍋', content_json: null, trashed_at: null, kind: 'row', parent_id: db });
    expect(JSON.parse(cc.props)).toEqual({ [adet]: 3 });
    expect((await stored(d!.id))!.trashed_at).not.toBeNull();
    // The rows as the API reads them follow (the DO's cache caught up).
    const q = await json(await send('POST', `/api/databases/${db}/query`, ali, {}));
    expect(q.rows.map((r: { title: string }) => r.title).sort()).toEqual(['A', 'B', 'C']);
  });

  it('restoring a purged row clears its room and purge-queue entry first; the next cron leaves it alone', async () => {
    const { id: db } = await newDb('Oda temizliği');
    const [c] = await rows(db, [{ title: 'Gövdeli' }]);
    expect((await send('PUT', `/api/pages/${c!.id}/content`, ali, { mode: 'replace', markdown: 'eski gövde' })).status).toBe(200);
    await snapshotNow();
    const [v] = await versions(db);
    await purge([c!.id]);
    expect(await e.DB.prepare('SELECT 1 AS q FROM room_purge_queue WHERE page_id = ?').bind(c!.id).first()).not.toBeNull();
    expect((await restore(db, v!.id)).status).toBe(200);
    expect(await e.DB.prepare('SELECT 1 AS q FROM room_purge_queue WHERE page_id = ?').bind(c!.id).first()).toBeNull();
    // The room seeds from D1's empty body (one empty block), not from what it held before the purge.
    expect((await (await room(e, c!.id)).currentMarkdown()).markdown.trim()).toMatch(/^(<empty-block\/>)?$/);
    const up = await SELF.fetch(`${ORIGIN}/api/files?page=${c!.id}&name=yeni.bin`, {
      method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/octet-stream' }, body: new Uint8Array([1, 2, 3]),
    });
    expect(up.status).toBe(201);
    const file = ((await up.json()) as { file: { url: string } }).file;
    await drainRoomPurges(e, Date.now() + DAY);
    const got = await SELF.fetch(ORIGIN + file.url, { headers: { cookie: ali.cookie } });
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('a purged row restored after the cron emptied its room takes content writes and an editor’s typing (P4-R73 C1)', async () => {
    const { id: db } = await newDb('Uyuyan oda');
    const [c] = await rows(db, [{ title: 'Satır' }]);
    await snapshotNow();
    const [v] = await versions(db);
    await purge([c!.id]);
    // The cron's room purge ran first, as in production: the room object never loaded.
    await drainRoomPurges(e, Date.now() + DAY);
    expect((await restore(db, v!.id)).status).toBe(200);
    const put = await send('PUT', `/api/pages/${c!.id}/content`, ali, { mode: 'replace', markdown: 'yeni gövde' });
    expect(put.status, JSON.stringify(await put.clone().json())).toBe(200);
    expect((await e.DB.prepare('SELECT content_md FROM pages WHERE id = ?').bind(c!.id).first<string>('content_md')) ?? '').toContain('yeni gövde');
    // An editor's typing reaches D1 too (the room saves and copies it).
    const client = await connectRoom(c!.id, { cookie: ali.cookie, origin: ORIGIN });
    await client.synced;
    const walk = (n: Y.XmlElement | Y.XmlFragment): Y.XmlText | null => {
      for (const x of n.toArray()) {
        if (x instanceof Y.XmlText) return x;
        if (x instanceof Y.XmlElement) {
          const t = walk(x);
          if (t) return t;
        }
      }
      return null;
    };
    walk(client.doc.getXmlFragment(FRAGMENT))!.insert(0, 'yazıldı ');
    await client.roundTrip();
    client.close();
    await until(async () => ((await e.DB.prepare('SELECT content_md FROM pages WHERE id = ?').bind(c!.id).first<string>('content_md')) ?? '').includes('yazıldı'), 5000, 'the typing in D1');
  });

  it("a purged row's files values are dropped", async () => {
    const { id: db, schema } = await newDb('Dosyalı', [{ name: 'Ekler', type: 'files' }, { name: 'Adet', type: 'number' }]);
    const [ekler, adet] = [pid(schema, 'Ekler'), pid(schema, 'Adet')];
    const [c] = await rows(db, [{ title: 'Ekli', values: { [adet]: 5, [ekler]: [{ name: 'a.txt', url: `/api/files/${crypto.randomUUID()}/${crypto.randomUUID()}` }] } }]);
    await snapshotNow();
    const [v] = await versions(db);
    await purge([c!.id]);
    expect((await restore(db, v!.id)).status).toBe(200);
    expect((await stored(c!.id))!.props).toEqual({ [adet]: 5 });
  });

  it('more than RESTORE_MAX_PURGED_ROWS purged rows: the rest are skipped and counted', async () => {
    expect(RESTORE_MAX_PURGED_ROWS).toBe(20);
    const { id: db } = await newDb('Çok silinen');
    const made = await rows(db, Array.from({ length: 20 }, (_, i) => ({ title: `S${i}` })));
    made.push(...(await rows(db, [{ title: 'S20' }, { title: 'S21' }])));
    await snapshotNow();
    const [v] = await versions(db);
    await purge(made.map((r) => r.id));
    const res = await restore(db, v!.id);
    expect(await json(res)).toEqual({ restored: 0, trashed: 0, recreated: 20, skipped: 2, left: 0 });
    const back = await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(db).first<number>('n');
    expect(back).toBe(20);
  });

  it('restore keeps both sides of a two-way relation symmetric', async () => {
    const { id: other } = await newDb('Projeler');
    const { id: db } = await newDb('Görevler');
    // Both databases under pages where ali has full; the relation needs edit on both.
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: other }, two_way: true, partner_name: 'Görevler' } }]);
    const proje = pid(s, 'Proje');
    const back = (await json(await send('GET', `/api/databases/${other}`, ali))).database.schema as Schema;
    const gorevler = pid(back, 'Görevler');
    const [p1, p2] = await rows(other, [{ title: 'P1' }, { title: 'P2' }]);
    const [g] = await rows(db, [{ title: 'G', values: { [proje]: [p1!.id] } }]);
    await snapshotNow();
    const v = (await versions(db))[0]!;
    await write(g!.id, { [proje]: [p2!.id] });
    expect((await stored(p1!.id))!.props[gorevler] ?? []).toEqual([]);
    expect((await restore(db, v.id)).status).toBe(200);
    expect((await stored(g!.id))!.props[proje]).toEqual([p1!.id]);
    expect((await stored(p1!.id))!.props[gorevler]).toEqual([g!.id]);
    expect((await stored(p2!.id))!.props[gorevler] ?? []).toEqual([]);
  });

  it('restore keeps a self relation pair with a separate partner symmetric (P7-R78): 001 gains no dependency', async () => {
    const { id: db } = await newDb('Mekanikler');
    const s = await ops(db, [{ op: 'add', property: { name: 'Bağımlı Olduğu', type: 'relation', config: { target: db }, two_way: true, partner_name: 'Bunu Bekleyen' } }]);
    const [deps, waiting] = [pid(s, 'Bağımlı Olduğu'), pid(s, 'Bunu Bekleyen')];
    const [m001, m027] = await rows(db, [{ title: '001' }, { title: '027' }]);
    await write(m027!.id, { [deps]: [m001!.id] });
    await snapshotNow();
    const v = (await versions(db))[0]!;
    await write(m027!.id, { [deps]: [] });
    expect((await stored(m001!.id))!.props).toEqual({});
    expect((await restore(db, v.id)).status).toBe(200);
    expect((await stored(m027!.id))!.props).toEqual({ [deps]: [m001!.id] });
    expect((await stored(m001!.id))!.props).toEqual({ [waiting]: [m027!.id] });
    const schema = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema as Schema;
    expect(schema.properties.filter((p) => p.type === 'relation').map((p) => [p.id, (p.config as { partner: string | null }).partner])).toEqual([[deps, waiting], [waiting, deps]]);
  });

  it('a restore whose version relates 40 rows to rows trashed since reads them once (P4-R73 I1)', async () => {
    const { id: other } = await newDb('Silinenler');
    const { id: db } = await newDb('Bağlılar');
    const s = await ops(db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: other }, two_way: true, partner_name: 'Geri' } }]);
    const bag = pid(s, 'Bağ');
    const bs: string[] = [];
    for (let i = 0; i < 40; i += 20) bs.push(...(await rows(other, Array.from({ length: 20 }, (_, j) => ({ title: `b${i + j}` })))).map((r) => r.id));
    const as: string[] = [];
    for (let i = 0; i < 40; i += 20) as.push(...(await rows(db, Array.from({ length: 20 }, (_, j) => ({ title: `a${i + j}`, values: { [bag]: [bs[i + j]] } })))).map((r) => r.id));
    await snapshotNow();
    const [v] = await versions(db);
    for (const a of as) await write(a, { [bag]: [] });
    for (const b of bs) expect((await send('DELETE', `/api/pages/${b}`, ali)).status).toBe(200);
    const { result, calls } = await runInDurableObject(ws(), async (inst: Workspace) => {
      const counting = countingDb(e.DB);
      const own = inst as unknown as { env: Env };
      const real = own.env;
      own.env = { ...real, DB: counting.db };
      try {
        const r = await inst.restore({ id: ali.id, role: ali.role }, db, v!.id);
        return { result: r, calls: counting.calls() };
      } finally {
        own.env = real;
      }
    });
    expect(result).toMatchObject({ ok: true, value: { restored: 40 } });
    console.log(`restore of 40 rows related to since-trashed rows: ${calls} D1 calls`);
    // Was 46 (one read per row); the free plan allows 50 subrequests a call.
    expect(calls).toBeLessThanOrEqual(12);
    expect((await stored(as[0]!))!.props[bag]).toEqual([bs[0]]);
  });

  it('a formula recompute that fails after the restore committed answers success and is retried (P4-R73 I2)', async () => {
    const { id: db, schema } = await newDb('Hesaplı', [{ name: 'N', type: 'number' }]);
    const n = pid(schema, 'N');
    await ops(db, [{ op: 'add', property: { name: 'Kat', type: 'formula', config: { expression: 'prop("N") * 2' } } }]);
    const [a] = await rows(db, [{ title: 'A', values: { [n]: 1 } }]);
    await snapshotNow();
    const [v] = await versions(db);
    await write(a!.id, { [n]: 5 });
    const out = await runInDurableObject(ws(), async (inst: Workspace, state) => {
      type Patched = { recompute: (...x: unknown[]) => unknown; real?: (...x: unknown[]) => unknown };
      const c = inst.computer as unknown as Patched;
      c.real = c.recompute;
      c.recompute = () => {
        throw new Error('recompute down');
      };
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const r = await inst.restore({ id: ali.id, role: ali.role }, db, v!.id);
        return { r, pending: await state.storage.get<string[]>('pending_recompute') };
      } finally {
        c.recompute = c.real!;
        spy.mockRestore();
        await state.storage.delete(['pending_recompute', 'pending_recompute_tries', 'pending_recompute_at']);
      }
    });
    expect(out.r).toMatchObject({ ok: true });
    expect(out.pending).toContain(db);
    expect((await stored(a!.id))!.props[n]).toBe(1);
    // The restore row landed with the write: the hourly limit counts it.
    expect((await versions(db)).filter((x) => x.kind === 'restore')).toHaveLength(1);
  });

  it('a restore that changes the schema moves schema_version (P4-R82)', async () => {
    const { id: db } = await newDb('Şema sürümü', [{ name: 'Not', type: 'rich_text' }]);
    await rows(db, [{ title: 'Bir' }]);
    await snapshotNow();
    const [v] = await versions(db, ali);
    await ops(db, [{ op: 'add', property: { name: 'Sonradan', type: 'number' } }]);
    const sv = async () => (await e.DB.prepare('SELECT schema_version FROM databases WHERE page_id = ?').bind(db).first<number>('schema_version'))!;
    const before = await sv();
    expect((await send('POST', `/api/pages/${db}/history/${v!.id}/restore`, ali, {})).status).toBe(200);
    expect(await sv()).toBe(before + 1);
  });

  it('restore leaves row bodies untouched', async () => {
    const { id: db } = await newDb('Gövdeler');
    const [a] = await rows(db, [{ title: 'A' }]);
    expect((await send('PUT', `/api/pages/${a!.id}/content`, ali, { mode: 'replace', markdown: 'ilk' })).status).toBe(200);
    await snapshotNow();
    const [v] = await versions(db);
    expect((await send('PUT', `/api/pages/${a!.id}/content`, ali, { mode: 'replace', markdown: 'ikinci' })).status).toBe(200);
    expect((await restore(db, v!.id)).status).toBe(200);
    expect((await (await room(e, a!.id)).currentMarkdown()).markdown.trim()).toBe('ikinci');
  });

  it('restore needs edit on the database (edit_content → 403)', async () => {
    const { id: db } = await newDb('Yetki', [], [[bea, 'edit_content']]);
    await rows(db, [{ title: 'A' }]);
    await snapshotNow();
    const [v] = await versions(db);
    expect(await refusal(await restore(db, v!.id, bea))).toEqual({ status: 403, code: 'forbidden' });
  });

  it('a locked database refuses restore with page_locked', async () => {
    const { id: db } = await newDb('Kilitli');
    await rows(db, [{ title: 'A' }]);
    await snapshotNow();
    const [v] = await versions(db);
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await restore(db, v!.id))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('the restore after RESTORES_PER_HOUR in an hour → 429 restore_limited with Retry-After', async () => {
    const { id: db } = await newDb('Sınırlı');
    await rows(db, [{ title: 'A' }]);
    await snapshotNow();
    const [v] = await versions(db);
    const now = Date.now();
    await e.DB.batch(Array.from({ length: RESTORES_PER_HOUR }, (_, i) =>
      e.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, restored_from, snapshot, bytes, format) VALUES (?, ?, ?, ?, 'restore', ?, X'00', 1, 'database')`)
        .bind(crypto.randomUUID(), db, now - 1000 * (i + 1), JSON.stringify([ali.id]), v!.id)));
    const res = await restore(db, v!.id);
    expect(await refusal(res.clone())).toEqual({ status: 429, code: 'restore_limited' });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('the restore row stores restored_from and restored_from_at', async () => {
    const { id: db } = await newDb('Etiket');
    const [a] = await rows(db, [{ title: 'A' }]);
    await snapshotNow();
    const [v] = await versions(db);
    await write(a!.id, { title: 'A2' });
    expect((await restore(db, v!.id)).status).toBe(200);
    const list = await versions(db);
    const r = list.find((x) => x.kind === 'restore')!;
    expect(r).toMatchObject({ restored_from: v!.id, restored_from_at: v!.at, actors: [{ id: ali.id, name: expect.any(String) }] });
    // The state before the restore was kept as a version first (it changed since v).
    expect(list.filter((x) => x.kind === 'auto')).toHaveLength(2);
    expect((await e.DB.prepare('SELECT format FROM history WHERE id = ?').bind(r.id).first<string>('format'))).toBe('database');
    // Its snapshot names the version the restore wrote (P4-R75 N3).
    const blob = (await e.DB.prepare('SELECT snapshot FROM history WHERE id = ?').bind(r.id).first<{ snapshot: ArrayBuffer | number[] }>())!.snapshot;
    const bytes = blob instanceof ArrayBuffer ? new Uint8Array(blob) : Uint8Array.from(blob);
    const snap = JSON.parse(await new Response(new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'))).text()) as { version: number };
    expect(snap.version).toBe(await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version'));
  });

  it('a restore that changes a property’s type over rows the restorer cannot edit is refused (conversion_restricted)', async () => {
    const { id: db, schema } = await newDb('Tür geri', [{ name: 'Etiket', type: 'rich_text' }], [[can, 'edit']]);
    const etiket = pid(schema, 'Etiket');
    const [, b] = await rows(db, [{ title: 'Açık', values: { [etiket]: text('a') } }, { title: 'Gizli', values: { [etiket]: text('gizli metin') } }]);
    await snapshotNow();
    const [v] = await versions(db);
    await ops(db, [{ op: 'change_type', id: etiket, type: 'number' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(b!.id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${b!.id}`, `u:${ali.id}`),
    ]);
    expect(await refusal(await restore(db, v!.id, can))).toEqual({ status: 409, code: 'conversion_restricted' });
    // Someone who can edit every row restores it.
    expect((await restore(db, v!.id, ali)).status).toBe(200);
  });

  it('a trashed row the restorer cannot edit also refuses a type change (P4-R72, P4-R73 M6)', async () => {
    const { id: db, schema } = await newDb('Çöpte gizli', [{ name: 'Etiket', type: 'rich_text' }], [[can, 'edit']]);
    const etiket = pid(schema, 'Etiket');
    await rows(db, [{ title: 'Açık' }]);
    await snapshotNow();
    const [v] = await versions(db);
    await ops(db, [{ op: 'change_type', id: etiket, type: 'number' }]);
    const [b] = await rows(db, [{ title: 'Sonradan gizli' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(b!.id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${b!.id}`, `u:${ali.id}`),
    ]);
    expect((await send('DELETE', `/api/pages/${b!.id}`, ali)).status).toBe(200);
    expect(await refusal(await restore(db, v!.id, can))).toEqual({ status: 409, code: 'conversion_restricted' });
  });

  it('rows with their own ACL the restorer cannot edit are skipped and counted', async () => {
    const { id: db, schema } = await newDb('Özel satırlar', [{ name: 'Adet', type: 'number' }], [[can, 'edit']]);
    const adet = pid(schema, 'Adet');
    const [a, b] = await rows(db, [{ title: 'Açık', values: { [adet]: 1 } }, { title: 'Gizli', values: { [adet]: 1 } }]);
    await snapshotNow();
    const [v] = await versions(db);
    await write(a!.id, { [adet]: 2 });
    await write(b!.id, { [adet]: 2 });
    // b gets its own ACL: can only views it.
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(b!.id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full'), (?1, ?3, 'view')`).bind(`c:${b!.id}`, `u:${ali.id}`, `u:${can.id}`),
    ]);
    const res = await restore(db, v!.id, can);
    expect(await json(res)).toEqual({ restored: 1, trashed: 0, recreated: 0, skipped: 1, left: 0 });
    expect((await stored(a!.id))!.props[adet]).toBe(1);
    expect((await stored(b!.id))!.props[adet]).toBe(2);
  });
});
