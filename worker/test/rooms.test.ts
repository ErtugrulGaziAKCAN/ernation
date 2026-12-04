import { createExecutionContext, env, listDurableObjectIds, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { EDITOR_SCHEMA_VERSION, FRAGMENT, readBlocks, THREADS_MAP, writeBlocks, type Block, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import worker from '../src/index';
import type { Env } from '../src/env';
import { checkRoomAccess, IDENTITY_HEADER, identityHeader, parseIdentity } from '../src/rooms/access';
import { room, type PageRoom } from '../src/rooms/page-room';
import {
  bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, sha256Hex, type Who,
} from './helpers';
import { attach, awarenessMessage, connectRoom, roomRequest, until, type RoomClient } from './room-client';

// The page room's WebSocket (spec §9): GET /api/rooms/:id upgrades after the same identity
// and page checks as REST, the room applies a connection's updates only with a content-write
// level on a live page, and rechecks the access at most every ROOM_RECHECK_MS while the socket
// is open (Review Focus 1 and 5).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda.test');
  ali = await newUser(owner, 'ali@oda.test', 'member');
  bea = await newUser(owner, 'bea@oda.test', 'member');
  ts = await createTeamspace(owner, 'Oda alanı', 'closed');
});

/** A page of the teamspace with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], opts: { kind?: 'page' | 'database'; parent?: string } = {}): Promise<string> {
  const id = await insertPage({ title: 'Oda sayfası', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(
      `UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1, kind = ?2,
         parent_id = COALESCE(?3, parent_id), parent_kind = CASE WHEN ?3 IS NULL THEN parent_kind ELSE 'database' END
       WHERE id = ?1`,
    ).bind(id, opts.parent ? 'row' : (opts.kind ?? 'page'), opts.parent ?? null),
    ...grants.map(([who, level]) =>
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const stubOf = (pageId: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId));
const roomText = (pageId: string) =>
  runInDurableObject(stubOf(pageId), (inst: PageRoom) => JSON.stringify(readBlocks(inst.document)));
const docText = (doc: Y.Doc) => JSON.stringify(readBlocks(doc));

/** One paragraph with `text` appended to the client's copy (its update goes to the room). */
function type(client: RoomClient, text: string) {
  const p: Block = { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] };
  writeBlocks(client.doc, [p], 'append');
}

async function open(pageId: string, who: Who): Promise<RoomClient> {
  const c = await connectRoom(pageId, { cookie: who.cookie });
  await c.synced;
  return c;
}

async function errorOf(res: Response) {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}

describe('GET /api/rooms/:id refusals', () => {
  it('no session → 401 session_required', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect(await errorOf(await roomRequest(page))).toEqual({ status: 401, code: 'session_required' });
  });

  it('pending account → 403 account_pending', async () => {
    const pending = await newUser(owner, 'bekleyen@oda.test', 'member');
    const page = await pageFor([[pending, 'edit']]);
    await e.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(pending.id).run();
    expect(await errorOf(await roomRequest(page, { cookie: pending.cookie }))).toEqual({ status: 403, code: 'account_pending' });
  });

  it('invisible page → 404 page_not_found', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect(await errorOf(await roomRequest(page, { cookie: bea.cookie }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await errorOf(await roomRequest(crypto.randomUUID(), { cookie: bea.cookie }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await errorOf(await roomRequest('bozuk', { cookie: bea.cookie }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('plain GET → 426 websocket_required', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect(await errorOf(await roomRequest(page, { cookie: ali.cookie }, false))).toEqual({ status: 426, code: 'websocket_required' });
  });

  it('a handshake from a foreign Origin is refused', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const res = await roomRequest(page, { cookie: ali.cookie, origin: 'https://kotu.example' });
    expect(await errorOf(res)).toEqual({ status: 403, code: 'forbidden' });
    const target = e.PAGE_ROOM.idFromName(page);
    const exists = async () => (await listDurableObjectIds(e.PAGE_ROOM)).some((id) => id.equals(target));
    expect(await exists()).toBe(false);
    // The same handshake from the app's own origin opens the room (so the check above can fail).
    const c = await connectRoom(page, { cookie: ali.cookie, origin: ORIGIN });
    await c.synced;
    expect(await exists()).toBe(true);
    c.close();
  });

  it('database page → 400 database_has_no_content', async () => {
    const page = await pageFor([[ali, 'edit']], { kind: 'database' });
    expect(await errorOf(await roomRequest(page, { cookie: ali.cookie }))).toEqual({ status: 400, code: 'database_has_no_content' });
  });

  it('a socket reaching the room without an identity is closed with 1008', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const stub = await room(e, page);
    const res = await stub.fetch(`${ORIGIN}/api/rooms/${page}`, { headers: { upgrade: 'websocket' } });
    const c = attach(res.webSocket!);
    await until(() => c.closed !== null, 3000, 'close');
    expect(c.closed!.code).toBe(1008);
  });

  it('room upgrade: 2 D1 calls, rows read measured (spec §12)', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/rooms/${page}?schema=${EDITOR_SCHEMA_VERSION}`, { headers: { upgrade: 'websocket', cookie: ali.cookie } }),
      { ...e, DB: counting.db } as never, ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(101);
    attach(res.webSocket!).close();
    expect(counting.calls()).toBe(2);
    const recheck = countingDb(e.DB);
    const hash = await sha256Hex(/^ern_session=(.*)$/.exec(ali.cookie)![1]!);
    expect(await checkRoomAccess(recheck.db, page, { kind: 'session', hash })).toEqual({ level: 'edit', trashed: false, template: false });
    expect(recheck.calls()).toBe(1);
    console.log('room rows_read', JSON.stringify({ upgrade: counting.rowsRead(), recheck: recheck.rowsRead() }));
    // Measured 10 (session 3 + pageAccess 7) and 7 here; both grow only with the page's grants and the caller's teamspaces.
    expect(counting.rowsRead()).toBeLessThanOrEqual(20);
    expect(recheck.rowsRead()).toBeLessThanOrEqual(15);
  });
});

describe('room write rights', () => {
  it("an editor's update reaches a viewer; the viewer's own update is not applied", async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    type(a, 'Editörün satırı');
    await until(() => docText(b.doc).includes('Editörün satırı'), 3000, 'the viewer to get the edit');
    type(b, 'İzleyicinin satırı');
    await b.roundTrip(); // the viewer's update has been handled
    type(a, 'İkinci satır');
    await until(() => docText(b.doc).includes('İkinci satır'), 3000, 'the second edit');
    const text = await roomText(page);
    expect(text).toContain('Editörün satırı');
    expect(text).not.toContain('İzleyicinin satırı');
    expect(docText(a.doc)).not.toContain('İzleyicinin satırı');
    a.close();
    b.close();
  });

  it('comment level is read-only', async () => {
    const page = await pageFor([[bea, 'comment']]);
    const b = await open(page, bea);
    type(b, 'Yorumcunun satırı');
    await b.roundTrip();
    expect(await roomText(page)).not.toContain('Yorumcunun satırı');
    b.close();
  });

  it('edit_content on a row page writes', async () => {
    const database = await pageFor([[ali, 'edit_content']], { kind: 'database' });
    const row = await pageFor([[ali, 'edit_content']], { parent: database });
    const a = await open(row, ali);
    type(a, 'Satır içeriği');
    await until(async () => (await roomText(row)).includes('Satır içeriği'), 3000, 'the row edit');
    a.close();
  });

  it('an ern_ token is refused before any page is read, whatever the id names (P7-R113)', async () => {
    const writable = await pageFor([[ali, 'edit_content']]);
    const hidden = await pageFor([[bea, 'edit']]);
    const token = await mintToken(ali);
    for (const page of [writable, hidden, crypto.randomUUID()]) {
      const res = await roomRequest(page, { token });
      expect(res.webSocket).toBeNull();
      expect(await errorOf(res), page).toEqual({ status: 403, code: 'account_session_required' });
    }
    // No room was started for it.
    const ids = await listDurableObjectIds(e.PAGE_ROOM);
    expect(ids.some((id) => id.equals(e.PAGE_ROOM.idFromName(writable)))).toBe(false);
    // A token without read_content is refused by the capability gate first.
    const minted = await SELF.fetch(`${ORIGIN}/api/tokens`, {
      method: 'POST',
      headers: { cookie: ali.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Yorum', capabilities: ['read_comments'] }),
    });
    const blind = ((await minted.json()) as { token: string }).token;
    expect((await errorOf(await roomRequest(writable, { token: blind }))).status).toBe(403);
  });

  it('a trashed page opens read-only', async () => {
    const page = await pageFor([[ali, 'full']]);
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    const a = await open(page, ali);
    type(a, 'Çöpteki sayfaya');
    await a.roundTrip();
    expect(await roomText(page)).not.toContain('Çöpteki sayfaya');
    a.close();
  });

  it('a session slid by the upgrade re-sends its cookie on the 101', async () => {
    const dan = await newUser(owner, 'dan@oda.test', 'member');
    const page = await pageFor([[dan, 'view']]);
    const hash = await sha256Hex(/^ern_session=(.*)$/.exec(dan.cookie)![1]!);
    await e.DB.prepare('UPDATE sessions SET last_seen_at = 0 WHERE token_hash = ?').bind(hash).run();
    const res = await roomRequest(page, { cookie: dan.cookie });
    expect(res.status).toBe(101);
    expect(res.headers.get('set-cookie')).toMatch(/^ern_session=/);
    attach(res.webSocket!).close();
  });

  it('an OAuth access token of the MCP connector is refused', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const res = await SELF.fetch(`${ORIGIN}/api/rooms/${page}?schema=${EDITOR_SCHEMA_VERSION}`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${ali.id}:grant:secret` },
    });
    expect(await errorOf(res)).toEqual({ status: 403, code: 'connector_only' });
  });
});

describe('the editor schema version (P6-R77)', () => {
  // A bundle older than the room's editor schema deletes the nodes and marks it does not know from the
  // shared document (y-prosemirror), and that deletion syncs to everyone: it must never write.
  const exists = async (page: string) => {
    const target = e.PAGE_ROOM.idFromName(page);
    return (await listDurableObjectIds(e.PAGE_ROOM)).some((id) => id.equals(target));
  };

  it('an upgrade without a version (the Plan 5 bundle) → 426 client_update_required, with no D1 read and no room', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/rooms/${page}`, { headers: { upgrade: 'websocket', cookie: ali.cookie } }),
      { ...e, DB: counting.db } as never, ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await errorOf(res)).toEqual({ status: 426, code: 'client_update_required' });
    expect(counting.calls()).toBe(0);
    for (const bad of ['', 'x', '2.5', '-1', '1e3']) {
      expect(await errorOf(await roomRequest(page, { cookie: ali.cookie, schema: null, query: `?schema=${bad}` })), bad).toEqual({ status: 426, code: 'client_update_required' });
    }
    expect(await exists(page)).toBe(false);
  });

  it('a client below the minimum is closed with 4426 before any of its messages is read; its edit never lands', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const res = await roomRequest(page, { cookie: ali.cookie, schema: EDITOR_SCHEMA_VERSION - 1 });
    expect(res.status).toBe(101);
    // Its sync step 1 goes out on accept, its edit right after: neither is read.
    const old = attach(res.webSocket!);
    type(old, 'Eski sürümden');
    old.sendAwareness({ user: { name: 'Eski' } });
    await until(() => old.closed !== null, 3000, 'the 4426 close');
    expect(old.closed).toEqual({ code: 4426, reason: 'update' });
    // Nothing came back either: no sync, no presence, no custom message.
    expect(old.custom).toEqual([]);
    expect(old.awareness.getStates().size).toBe(1);
    expect(await roomText(page)).not.toContain('Eski sürümden');
    // A current client in the same room writes, and sees nothing of the old one's edit.
    const b = await open(page, bea);
    type(b, 'Yeni sürümden');
    await until(async () => (await roomText(page)).includes('Yeni sürümden'), 3000, 'the current edit');
    await b.roundTrip();
    expect(docText(b.doc)).not.toContain('Eski sürümden');
    expect([...b.awareness.getStates().values()].some((s) => JSON.stringify(s).includes('Eski'))).toBe(false);
    b.close();
  });

  it('a socket that reaches the room with an identity but no version is closed with 4426', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const stub = await room(e, page);
    const identity = { uid: ali.id, name: 'Ali', write: true, credential: { kind: 'session' as const, hash: 'h' }, checkedAt: Date.now() };
    const res = await stub.fetch(`${ORIGIN}/api/rooms/${page}`, { headers: { upgrade: 'websocket', [IDENTITY_HEADER]: identityHeader(identity) } });
    const c = attach(res.webSocket!);
    type(c, 'Sürümsüz');
    await until(() => c.closed !== null, 3000, 'close');
    expect(c.closed).toEqual({ code: 4426, reason: 'update' });
    expect(await roomText(page)).not.toContain('Sürümsüz');
  });

  it('a connection whose kept identity has no version (open across a deploy) is closed with 4426 at its next message', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const c = await connectRoom(page, { cookie: ali.cookie });
    await c.synced;
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      for (const conn of inst.getConnections()) conn.setState((prev: unknown) => ({ ...(prev as object), schema: undefined }));
    });
    type(c, 'Konuşlandırmadan önce açık');
    await until(() => c.closed !== null, 3000, 'the 4426 close');
    expect(c.closed).toEqual({ code: 4426, reason: 'update' });
    expect(await roomText(page)).not.toContain('Konuşlandırmadan önce açık');
  });

  it('a kept connection without a version gets nothing the room broadcasts (P6-R79 A: an old tab never learns new nodes or marks)', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const old = await connectRoom(page, { cookie: ali.cookie });
    await old.synced;
    const b = await open(page, bea);
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      for (const conn of inst.getConnections()) {
        if ((conn.state as { uid?: string } | null)?.uid === ali.id) conn.setState((prev: unknown) => ({ ...(prev as object), schema: undefined }));
      }
    });
    type(b, 'Yeni sekmeden yorumlu metin');
    b.sendAwareness({ user: { name: 'Bea' } });
    await until(async () => (await roomText(page)).includes('Yeni sekmeden yorumlu metin'), 3000, 'the current edit');
    await b.roundTrip();
    await new Promise((r) => setTimeout(r, 200));
    expect(docText(old.doc)).not.toContain('Yeni sekmeden yorumlu metin');
    expect([...old.awareness.getStates().values()].some((st) => JSON.stringify(st).includes('Bea'))).toBe(false);
    b.close();
    old.close();
  });

  it('the current version connects and writes', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const c = await connectRoom(page, { cookie: ali.cookie, schema: EDITOR_SCHEMA_VERSION });
    await c.synced;
    type(c, 'Güncel');
    await until(async () => (await roomText(page)).includes('Güncel'), 3000, 'the edit');
    expect(c.closed).toBeNull();
    c.close();
  });
});

describe('live access rechecks', () => {
  it('access revoked while connected closes the socket on the next message after the recheck interval', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const a = await open(page, ali);
    // Within the interval nothing is read again: a revoked grant does not act yet.
    await e.DB.prepare('DELETE FROM acl_grants WHERE acl_id = ?').bind(`c:${page}`).run();
    a.sendAwareness();
    type(a, 'Aralık içinde');
    await until(async () => (await roomText(page)).includes('Aralık içinde'), 3000, 'the edit within the interval');
    expect(a.closed).toBeNull();
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      inst.recheckMs = 0;
    });
    a.sendAwareness({ user: { name: 'Ali' } });
    type(a, 'İptalden sonra');
    await until(() => a.closed !== null, 3000, 'the room to close the socket');
    expect(a.closed).toEqual({ code: 4403, reason: 'access_revoked' });
    expect(await roomText(page)).not.toContain('İptalden sonra');
  });

  it('a disabled account is closed out at the recheck', async () => {
    const cem = await newUser(owner, 'cem@oda.test', 'member');
    const page = await pageFor([[cem, 'edit']]);
    const c = await open(page, cem);
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      inst.recheckMs = 0;
    });
    await e.DB.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').bind(cem.id).run();
    c.sendAwareness();
    await until(() => c.closed !== null, 3000, 'close');
    expect(c.closed!.code).toBe(4403);
  });

  it('a page trashed while open turns the connection read-only and drops its updates', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const a = await open(page, ali);
    type(a, 'Çöpten önce');
    await until(async () => (await roomText(page)).includes('Çöpten önce'), 3000, 'the first edit');
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      inst.recheckMs = 0;
    });
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    type(a, 'Çöpten sonra');
    await until(() => a.custom.some((m) => m.type === 'readonly'), 3000, 'the readonly message');
    await a.roundTrip();
    expect(await roomText(page)).not.toContain('Çöpten sonra');
    expect(a.closed).toBeNull();
    // Restored: the next message turns it writable again, and the room syncs with the client
    // again, so its edits arrive (with the one dropped while trashed, as after a reconnect).
    await e.DB.prepare('UPDATE pages SET trashed_at = NULL WHERE id = ?').bind(page).run();
    a.sendAwareness();
    await until(() => a.custom.some((m) => m.type === 'writable'), 3000, 'the writable message');
    type(a, 'Geri yüklendi');
    await until(async () => (await roomText(page)).includes('Geri yüklendi'), 3000, 'the edit after restore');
    a.close();
  });
});

describe('rechecks of connections that only listen', () => {
  const recheckAll = (page: string) => runInDurableObject(stubOf(page), (inst: PageRoom) => {
    inst.recheckMs = 0;
  });

  it('a revoked client that sends nothing is closed at the next edit and gets no further content', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    type(a, 'İptalden önce');
    await until(() => docText(b.doc).includes('İptalden önce'), 3000, 'the first edit');
    await recheckAll(page);
    await e.DB.prepare('DELETE FROM acl_grants WHERE acl_id = ? AND principal = ?').bind(`c:${page}`, `u:${bea.id}`).run();
    type(a, 'Sessize gitmemeli');
    await until(() => b.closed !== null, 3000, 'the silent client to be closed');
    expect(b.closed).toEqual({ code: 4403, reason: 'access_revoked' });
    await until(async () => (await roomText(page)).includes('Sessize gitmemeli'), 3000, 'the edit');
    expect(docText(b.doc)).not.toContain('Sessize gitmemeli');
    a.close();
  });

  it('a still-valid silent client keeps receiving after its recheck', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    await recheckAll(page);
    for (const text of ['Bir', 'İki', 'Üç']) type(a, text);
    await until(() => ['Bir', 'İki', 'Üç'].every((t) => docText(b.doc).includes(t)), 3000, 'every edit');
    expect(b.closed).toBeNull();
    a.close();
    b.close();
  });

  it('listeners are rechecked in one D1 batch, and an idle room reads no D1', async () => {
    const page = await pageFor([[ali, 'view'], [bea, 'view']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    // Everything the clients sent while joining (their answer to the room's sync step 1 among it)
    // is handled before the counter starts: messages of one connection are applied in order, so
    // the echo of a later one proves it. A joining message still in flight would otherwise meet
    // recheckMs = 0 below and be counted (the old flake under full-suite load). Nothing is
    // rechecked here: the identities are fresh and the default interval is 60 s.
    await a.roundTrip();
    await b.roundTrip();
    const calls = await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      inst.recheckMs = 0;
      const holder = inst as unknown as { env: Env };
      const counter = { n: 0 };
      const real = holder.env.DB;
      holder.env = { ...holder.env, DB: new Proxy(real, {
        get(target, key) {
          if (key === 'batch') return (s: D1PreparedStatement[]) => {
            counter.n++;
            return target.batch(s);
          };
          const v = Reflect.get(target, key);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) };
      (inst as unknown as { counter: typeof counter }).counter = counter;
      return counter.n;
    });
    expect(calls).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    const count = () => runInDurableObject(stubOf(page), (inst: PageRoom) => (inst as unknown as { counter: { n: number } }).counter.n);
    expect(await count()).toBe(0); // idle: nothing read
    // A server-side write (as Task 4's content API makes) reaches both listeners after one batch.
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      writeBlocks(inst.document, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Sunucudan', styles: {} }], children: [] }], 'append', { uid: owner.id });
    });
    await until(() => docText(a.doc).includes('Sunucudan') && docText(b.doc).includes('Sunucudan'), 3000, 'both listeners');
    expect(await count()).toBe(1);
    a.close();
    b.close();
  });

  it('a downgrade from edit to view while connected turns the connection read-only', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const a = await open(page, ali);
    await recheckAll(page);
    await e.DB.prepare(`UPDATE acl_grants SET level = 'view' WHERE acl_id = ?`).bind(`c:${page}`).run();
    type(a, 'İndirildikten sonra');
    await until(() => a.custom.some((m) => m.type === 'readonly'), 3000, 'the readonly message');
    await a.roundTrip();
    expect(await roomText(page)).not.toContain('İndirildikten sonra');
    expect(a.closed).toBeNull();
    a.close();
  });

  it('a stored identity naming an access token is no identity: the room drops it (P7-R113)', async () => {
    expect(parseIdentity({ uid: ali.id, name: 'Ali', write: true, credential: { kind: 'token', hash: 'h' }, checkedAt: 1 })).toBeNull();
    expect(parseIdentity({ uid: ali.id, name: 'Ali', write: true, credential: { kind: 'session', hash: 'h' }, checkedAt: 1 })).not.toBeNull();
  });

  it('an account set pending while connected is closed out', async () => {
    const eda = await newUser(owner, 'eda@oda.test', 'member');
    const page = await pageFor([[eda, 'edit']]);
    const c = await open(page, eda);
    await recheckAll(page);
    await e.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(eda.id).run();
    c.sendAwareness();
    await until(() => c.closed !== null, 3000, 'close');
    expect(c.closed!.code).toBe(4403);
  });
});

describe('presence and forwarded requests', () => {
  it("awareness carries the connection's own name and cannot touch another client's presence", async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    a.sendAwareness({ user: { name: 'Ali', color: '#123456' } });
    await a.roundTrip();
    b.sendAwareness({ user: { name: 'Sahip', color: '#ff0000' } });
    await until(() => a.awareness.getStates().has(b.doc.clientID), 3000, "b's presence");
    expect(a.awareness.getStates().get(b.doc.clientID)).toMatchObject({ user: { name: 'Kişi bea@oda.test', uid: bea.id, color: '#ff0000' } });
    // b forges a's client: a new name, then a removal (null state); the room takes neither.
    const aClock = a.awareness.meta.get(a.doc.clientID)!.clock;
    b.sendRaw(awarenessMessage([{ clientID: a.doc.clientID, clock: aClock + 1, state: { user: { name: 'Sahte Ali' } } }]));
    b.sendRaw(awarenessMessage([{ clientID: a.doc.clientID, clock: aClock + 2, state: null }]));
    await b.roundTrip();
    const inRoom = await runInDurableObject(stubOf(page), (inst: PageRoom) => inst.document.awareness.getStates().get(a.doc.clientID));
    expect(inRoom).toMatchObject({ user: { name: 'Kişi ali@oda.test', uid: ali.id } });
    expect(b.awareness.getStates().get(a.doc.clientID)).toMatchObject({ user: { name: 'Kişi ali@oda.test' } });
    a.close();
    b.close();
  });

  it("a client's own edit time (editedAt) passes through, but never with another account's identity", async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    // Task 11's presence: "editing" is read from the time of the last edit the client sets itself.
    b.sendAwareness({ user: { name: 'Sahip', uid: ali.id, color: '#ff0000' }, editedAt: 1_700_000_000_000, cursor: null });
    await until(() => a.awareness.getStates().get(b.doc.clientID)?.editedAt === 1_700_000_000_000, 3000, "b's edit time");
    expect(a.awareness.getStates().get(b.doc.clientID)).toMatchObject({ user: { name: 'Kişi bea@oda.test', uid: bea.id }, editedAt: 1_700_000_000_000 });
    a.close();
    b.close();
  });

  it('the room gets no client header or query string beyond the WebSocket handshake', async () => {
    const page = await pageFor([[ali, 'edit']]);
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      const seen = inst as unknown as { seen: { url: string; headers: string[]; id: string }[] };
      seen.seen = [];
      const real = inst.onConnect.bind(inst);
      inst.onConnect = async (connection, ctx) => {
        seen.seen.push({ url: ctx.request.url, headers: [...ctx.request.headers.keys()], id: connection.id });
        await real(connection, ctx);
      };
    });
    const c = await connectRoom(page, {
      cookie: ali.cookie,
      query: '?_pk=secilmis-kimlik&room=baska',
      headers: { 'x-partykit-props': 'eyJ4IjoxfQ', 'x-partykit-room': 'baska', 'x-ern-identity': '{"uid":"sahte"}', 'x-custom': '1' },
    });
    await c.synced;
    const seen = await runInDurableObject(stubOf(page), (inst: PageRoom) => (inst as unknown as { seen: { url: string; headers: string[]; id: string }[] }).seen);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!.url).search).toBe('');
    expect(seen[0]!.id).not.toBe('secilmis-kimlik');
    for (const h of seen[0]!.headers) expect(h === 'upgrade' || h === 'x-ern-identity' || h === 'x-ern-epoch' || h.startsWith('sec-websocket-'), h).toBe(true);
    c.close();
  });
});

describe('saving when people leave', () => {
  it('the last client leaving flushes D1 at once', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const a = await open(page, ali);
    const b = await open(page, bea);
    type(a, 'Kapanışta kaydedilir');
    await until(async () => (await roomText(page)).includes('Kapanışta kaydedilir'), 3000, 'the edit');
    const md = () => e.DB.prepare('SELECT content_md FROM pages WHERE id = ?').bind(page).first<string | null>('content_md');
    a.close();
    await new Promise((r) => setTimeout(r, 100));
    expect((await md()) ?? '').not.toContain('Kapanışta kaydedilir'); // someone is still in the room
    b.close();
    await until(async () => ((await md()) ?? '').includes('Kapanışta kaydedilir'), 3000, 'the D1 copy');
  });

  it('a write and disconnect within 300 ms is not lost', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    type(a, 'Hemen çıkan');
    a.close();
    const b = await open(page, bea);
    expect(docText(b.doc)).toContain('Hemen çıkan');
    expect(b.doc.getXmlFragment(FRAGMENT).length).toBeGreaterThan(0);
    b.close();
  });
});

describe('the in-memory cap (F6)', () => {
  it('an update that would push the document over the cap is refused: the writer is told too_large and readonly, the room keeps its state', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const a = await open(page, ali);
    // The production cap is 8 MB (ROOM_MAX_DOC_BYTES); a small one keeps the test light.
    await runInDurableObject(stubOf(page), (inst: PageRoom) => {
      inst.maxDocBytes = 40_000;
    });
    type(a, 'Küçük satır');
    await until(async () => (await roomText(page)).includes('Küçük satır'), 3000, 'the small edit');
    type(a, 'Büyük ' + 'x'.repeat(60_000));
    await until(() => a.custom.some((m) => m.type === 'too_large') && a.custom.some((m) => m.type === 'readonly'), 3000, 'the refusal');
    expect(a.custom.find((m) => m.type === 'readonly')).toEqual({ type: 'readonly', full: true });
    await a.roundTrip();
    expect(await roomText(page)).not.toContain('Büyük');
    // That connection writes nothing more (no gap in its Yjs clock is left pending in the room).
    type(a, 'Sonraki');
    await a.roundTrip();
    expect(await roomText(page)).not.toContain('Sonraki');
    const pending = await runInDurableObject(stubOf(page), (inst: PageRoom) => inst.document.store.pendingStructs);
    expect(pending).toBeNull();
    // Someone else still writes what fits.
    const b = await open(page, bea);
    expect(b.custom.map((m) => m.type)).not.toContain('readonly');
    type(b, 'Başkası');
    await until(async () => (await roomText(page)).includes('Başkası'), 3000, "the other writer's edit");
    a.close();
    b.close();
  });

  it('the production cap is 8 MB', async () => {
    const { ROOM_MAX_DOC_BYTES } = await import('../src/rooms/page-room');
    expect(ROOM_MAX_DOC_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe('the state vector answer (F2: the editor learns which of its edits the room holds)', () => {
  it('a client asks "sv?" and gets the room\'s state vector, after its earlier updates were applied', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const a = await open(page, ali);
    type(a, 'Teslim edildi mi');
    a.ws.send('__YPS:' + JSON.stringify({ type: 'sv?', id: 7 }));
    await until(() => a.custom.some((m) => m.type === 'sv'), 3000, 'the answer');
    const answer = a.custom.find((m) => m.type === 'sv') as unknown as { type: 'sv'; id: number; sv: string };
    expect(answer.id).toBe(7);
    const server = Y.decodeStateVector(Uint8Array.from(atob(answer.sv), (ch) => ch.charCodeAt(0)));
    // The room holds everything this client wrote.
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(a.doc))) expect(server.get(client) ?? 0).toBeGreaterThanOrEqual(clock);
    // A reader's updates are not taken: its own clock is missing from the answer.
    const b = await open(page, bea);
    type(b, 'Okuyucu yazamaz');
    b.ws.send('__YPS:' + JSON.stringify({ type: 'sv?', id: 1 }));
    await until(() => b.custom.some((m) => m.type === 'sv'), 3000, "the reader's answer");
    const sv = (b.custom.find((m) => m.type === 'sv') as unknown as { sv: string }).sv;
    expect(Y.decodeStateVector(Uint8Array.from(atob(sv), (ch) => ch.charCodeAt(0))).get(b.doc.clientID)).toBeUndefined();
    // Anything else is ignored.
    a.ws.send('__YPS:' + JSON.stringify({ type: 'nonsense' }));
    a.ws.send('__YPS:not json');
    await a.roundTrip();
    a.close();
    b.close();
  });
});
