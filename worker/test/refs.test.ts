import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ALL_CAPABILITIES, writeBlocks, type Block, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { AuthUser } from '../src/auth/session';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { BACKLINKS_FIRST } from '../src/pages/backlinks';
import { pageDetail, purgeTrash } from '../src/pages/write';
import { NOTICES_PER_HOUR, UUID_V4_SQL } from '../src/comments/notify';
import { room, type PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { ok as mcpOk } from './mcp-helpers';
import { connectRoom, until, updateMessage } from './room-client';

// Body references (Plan 6 Task 6): the page room's D1 copy keeps `page_links` (backlinks) and
// notifies new user mentions (kind `mention`) in the same batch; the backfill writes the baseline
// links of pages never opened (F17); backlinks are masked per reader at read time; a share with a
// person notifies them (F45).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let cem: Who;
let guest: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@bag.test');
  ali = await newUser(owner, 'ali@bag.test', 'member');
  bea = await newUser(owner, 'bea@bag.test', 'member');
  cem = await newUser(owner, 'cem@bag.test', 'member');
  guest = await newUser(owner, 'misafir@bag.test', 'guest');
  ts = await createTeamspace(owner, 'Bağlantılar', 'closed');
});

/** A teamspace page with its own ACL: exactly the given people at the given levels (and the owner, who made it). */
async function pageFor(grants: [Who, Level][], title = 'Sayfa'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...[[owner, 'full'] as [Who, Level], ...grants].map(([who, level]) =>
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const userMention = (who: Who, label = 'Üye') => ({ type: 'mention', props: { kind: 'user', id: who.id, label, date: '' } });
const pageMention = (id: string, label = 'Başlık') => ({ type: 'mention', props: { kind: 'page', id, label, date: '' } });
const para = (id: string, ...content: unknown[]) => ({ id, type: 'paragraph', props: {}, content, children: [] }) as unknown as Block;

/** A connected editor as the room sees it (the identity the Worker route checked). */
const conn = (uid: string) =>
  ({ id: `c-${uid}`, state: { uid, write: true }, readyState: 1, send() {}, close() {}, setState(this: { state: unknown }, v: unknown) { this.state = v; } }) as never;
/** `uid` changes the room's document over a socket, as a browser does. */
function clientEdit(inst: PageRoom, uid: string, change: (d: Y.Doc) => void) {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(inst.document));
  const before = Y.encodeStateVector(d);
  change(d);
  inst.handleMessage(conn(uid), updateMessage(Y.encodeStateAsUpdate(d, before)));
}
const append = (inst: PageRoom, who: Who, ...blocks: Block[]) => clientEdit(inst, who.id, (d) => writeBlocks(d, blocks, 'append'));
const replace = (inst: PageRoom, who: Who, ...blocks: Block[]) => clientEdit(inst, who.id, (d) => writeBlocks(d, blocks, 'replace'));
const flush = (inst: PageRoom) => inst.runDue(Date.now(), { force: true });
/** Runs `fn` in page `id`'s room (started: onLoad done). */
const inRoom = async <T>(id: string, fn: (inst: PageRoom, state: DurableObjectState) => Promise<T>) => runInDurableObject(await room(e, id), fn);

/** Swaps the room's D1 binding for one that adds up `meta.rows_written` of its batches. */
function countWrites(inst: PageRoom) {
  const holder = inst as unknown as { env: Env };
  const real = holder.env;
  let written = 0;
  holder.env = {
    ...real,
    DB: new Proxy(real.DB, {
      get(target, key) {
        if (key === 'batch') {
          return async (s: D1PreparedStatement[]) => {
            const r = await target.batch(s);
            for (const x of r) written += x.meta.rows_written ?? 0;
            return r;
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }),
  };
  return { written: () => written, restore: () => (holder.env = real) };
}

const noticesOn = async (page: string) =>
  (await e.DB.prepare('SELECT user_id, kind, actor_id, block_id, property_id, snippet FROM notifications WHERE page_id = ?1 ORDER BY created_at, user_id').bind(page).all<any>()).results;
const inboxSeq = (who: Who) => e.DB.prepare('SELECT inbox_seq FROM users WHERE id = ?').bind(who.id).first<number>('inbox_seq');
const linksFrom = async (page: string) =>
  (await e.DB.prepare('SELECT to_id FROM page_links WHERE from_id = ?1 ORDER BY to_id').bind(page).all<{ to_id: string }>()).results.map((r) => r.to_id);
const linksTo = async (page: string) =>
  (await e.DB.prepare('SELECT from_id FROM page_links WHERE to_id = ?1 ORDER BY from_id').bind(page).all<{ from_id: string }>()).results.map((r) => r.from_id);
const asUser = (who: Who, email: string): AuthUser => ({ id: who.id, email, name: 'Kişi', role: who.role, status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'session' });

describe('mentions in the body notify through the D1 copy', () => {
  it('a flush after adding @Üye notifies the member once; the next flush notifies nobody', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const seq = (await inboxSeq(bea))!;
    await inRoom(page, async (inst) => {
      append(inst, ali, para('b1', text('Bak '), userMention(bea, 'Bea'), text(' buraya')));
      expect((await flush(inst)).flushed).toBe(true);
      append(inst, ali, para('b2', text('Devamı')));
      expect((await flush(inst)).flushed).toBe(true);
    });
    expect(await noticesOn(page)).toEqual([{ user_id: bea.id, kind: 'mention', actor_id: ali.id, block_id: 'b1', property_id: null, snippet: 'Bak Bea buraya' }]);
    expect(await inboxSeq(bea)).toBe(seq + 1);
  });

  it('A mentions B, B types before the flush: B is notified by A', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'edit_content']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('m1', text('Soru '), userMention(bea)));
      append(inst, bea, para('m2', text('Bea de yazdı')));
      expect(inst.clock.flushActors).toEqual([ali.id, bea.id]);
      await flush(inst);
      expect(inst.clock.flushActors).toEqual([]);
      // B read it; B typed first this time, then A mentions B: the actor is still A.
      await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE user_id = ?1 AND page_id = ?2').bind(bea.id, page).run();
      append(inst, bea, para('m3', text('Önce Bea')));
      append(inst, ali, para('m4', userMention(bea)));
      await flush(inst);
    });
    expect((await noticesOn(page)).map((n) => [n.user_id, n.actor_id, n.block_id])).toEqual([[bea.id, ali.id, 'm1'], [bea.id, ali.id, 'm4']]);
  });

  it('a mention is credited to the writer whose update added it, not to the window\'s first typist (P6-R78)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [cem, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst) => {
      // Ali types first in the window; Cem then mentions Bea; Ali types again. One flush.
      append(inst, ali, para('a1', text('Ali önce yazdı')));
      append(inst, cem, para('c1', text('Cem: '), userMention(bea, 'Bea')));
      append(inst, ali, para('a2', text('Ali yine yazdı')));
      expect(inst.clock.flushActors).toEqual([ali.id, cem.id]);
      await flush(inst);
      // Bea read it. Both mention Bea in their own blocks, Cem first, in the next window: the first new block is Cem's.
      await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE user_id = ?1 AND page_id = ?2').bind(bea.id, page).run();
      append(inst, cem, para('c2', text('Cem tekrar '), userMention(bea)));
      append(inst, ali, para('a3', text('Ali de '), userMention(bea)));
      await flush(inst);
    });
    expect((await noticesOn(page)).map((n) => [n.user_id, n.actor_id, n.block_id])).toEqual([[bea.id, cem.id, 'c1'], [bea.id, cem.id, 'c2']]);
  });

  it('the author of a mention is kept across a failed copy, in the stored clock (P6-R78)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [cem, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('k1', text('Ali önce')));
      append(inst, cem, para('k2', userMention(bea)));
      // The copy fails (D1 unreachable): the window's authors go back into the clock.
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      holder.env = {
        ...real,
        DB: new Proxy(real.DB, {
          get(target, k) {
            if (k === 'batch') return async () => { throw new Error('D1 down'); };
            const v = Reflect.get(target, k);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }),
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await flush(inst)).flushed).toBe(false);
      warn.mockRestore();
      holder.env = real;
      expect(inst.clock.copyFailures).toBe(1);
      expect(Object.values(inst.clock.mentionBy)).toEqual([cem.id]);
      inst.clock.copyRetryAt = null; // the retry is due
      expect(JSON.parse(JSON.stringify(inst.clock)).mentionBy).toEqual(inst.clock.mentionBy);
      expect((await flush(inst)).flushed).toBe(true);
      expect(inst.clock.mentionBy).toEqual({});
    });
    expect((await noticesOn(page)).map((n) => [n.user_id, n.actor_id])).toEqual([[bea.id, cem.id]]);
  });

  it('a person who mentions themself is not notified, even when someone else wrote in the window (P6-R78)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'edit_content']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('o1', text('Ali yazdı')));
      append(inst, bea, para('o2', text('Not: '), userMention(bea)));
      await flush(inst);
    });
    expect(await noticesOn(page)).toEqual([]);
  });

  it('a person who mentions themself alone in the window is not notified', async () => {
    const page = await pageFor([[ali, 'edit_content']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('s1', text('Not: '), userMention(ali)));
      await flush(inst);
    });
    expect(await noticesOn(page)).toEqual([]);
  });

  it('a mention removed before the flush notifies nobody', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('r1', userMention(bea)));
      replace(inst, ali, para('r2', text('Vazgeçtim')));
      await flush(inst);
    });
    expect(await noticesOn(page)).toEqual([]);
  });

  it('a mentioned guest without access gets nothing', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('g1', userMention(guest), text(' ve '), userMention(bea)));
      await flush(inst);
    });
    expect((await noticesOn(page)).map((n) => n.user_id)).toEqual([bea.id]);
  });

  it('a body rewritten with new block ids (an AI\'s markdown write) does not notify the same mention again', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('w1', userMention(bea)));
      await flush(inst);
      replace(inst, ali, para('w2', userMention(bea)), para('w3', text('Ek')));
      await flush(inst);
    });
    expect(await noticesOn(page)).toHaveLength(1);
  });

  it('the first flush of an existing room is a baseline: links written, no notifications', async () => {
    const target = await pageFor([[ali, 'view']], 'Hedef');
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    await inRoom(page, async (inst, state) => {
      // A room stored before migration 0024: no `refs` row.
      state.storage.sql.exec('DELETE FROM refs');
      append(inst, ali, para('x1', userMention(bea), pageMention(target)));
      await flush(inst);
      // The baseline is stored: the next new mention notifies.
      append(inst, ali, para('x2', userMention(cem)));
      await flush(inst);
    });
    expect(await linksFrom(page)).toEqual([target]);
    // Cem cannot see the page; Bea's mention was in the baseline.
    expect(await noticesOn(page)).toEqual([]);
  });

  it('page_links follow the body: removing the mention removes the link', async () => {
    const [a, b] = [await pageFor([], 'A'), await pageFor([], 'B')];
    const page = await pageFor([[ali, 'edit_content']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('l1', pageMention(a), { type: 'link', href: `https://ernation.test/p/${b}`, content: [text('B')] }));
      await flush(inst);
      expect(await linksFrom(page)).toEqual([a, b].sort());
      replace(inst, ali, para('l2', pageMention(b)));
      await flush(inst);
    });
    expect(await linksFrom(page)).toEqual([b]);
  });

  // Plan 7 Task 6 (P7-R80): the edit moves the page in pages_recent, one more index write (3 before).
  it('an unchanged flush still writes 4 rows', async () => {
    const target = await pageFor([], 'Hedef');
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const written = await inRoom(page, async (inst) => {
      append(inst, ali, para('u1', userMention(bea), pageMention(target)));
      await flush(inst);
      append(inst, ali, para('u2', text('Yalnız metin')));
      const w = countWrites(inst);
      await flush(inst);
      w.restore();
      return w.written();
    });
    expect(written).toBe(4);
  });

  it('an MCP update-page that adds a mention notifies like typing', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const token = await mintToken(ali);
    await mcpOk(token, 'update-page', { id: page, content: { mode: 'append', markdown: `Toplantı <mention-user id="${bea.id}">Bea</mention-user>` } });
    expect((await noticesOn(page)).map((n) => [n.user_id, n.actor_id, n.kind, n.snippet])).toEqual([[bea.id, ali.id, 'mention', 'Toplantı Bea']]);
  });

  it('Task 4\'s anchor and match edits (MCP update-page insert / update) feed backlinks, mention notices and search like typing (P7-R55)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const target = await pageFor([[ali, 'view'], [bea, 'view']], 'Hedef sayfa');
    const other = await pageFor([[ali, 'view'], [bea, 'view']], 'Öteki hedef');
    const token = await mintToken(ali);
    await mcpOk(token, 'update-page', { id: page, content: { mode: 'append', markdown: '## Notlar\nİlk satır' } });
    // insert after an anchor: a page mention and a person mention.
    await mcpOk(token, 'update-page', {
      id: page,
      content: { mode: 'insert', after: '## Notlar', markdown: `Bak <mention-page id="${target}">Hedef sayfa</mention-page> ve <mention-user id="${bea.id}">Bea</mention-user> zürafa` },
    });
    const links = () => linksFrom(page);
    expect(await links()).toEqual([target]);
    const backlinks = (await json(await send('GET', `/api/pages/${target}/backlinks`, bea))) as { pages: { id: string }[] };
    expect(backlinks.pages.map((p) => p.id)).toEqual([page]);
    expect((await noticesOn(page)).map((n) => [n.user_id, n.actor_id, n.kind])).toEqual([[bea.id, ali.id, 'mention']]);
    expect(await e.DB.prepare('SELECT search_body FROM pages WHERE id = ?').bind(page).first<string>('search_body')).toContain('zurafa');
    // An update that swaps the page mention moves the backlink; the person mentioned once is not notified again.
    const read = (await mcpOk(token, 'fetch', { id: page })) as { content: string };
    expect(read.content).toContain(target);
    await mcpOk(token, 'update-page', {
      id: page,
      content: { mode: 'update', updates: [{ old_str: `<mention-page id="${target}">Hedef sayfa</mention-page>`, new_str: `<mention-page id="${other}">Öteki hedef</mention-page>` }] },
    });
    expect(await links()).toEqual([other]);
    expect((await noticesOn(page)).length).toBe(1);
  });

  it('body mentions an agent writes through the room count against its connection\'s budget, not the person\'s (P7-C1, P7-R86)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view'], [cem, 'view']]);
    const token = await mintToken(ali);
    const via = `t:${(await e.DB.prepare('SELECT id FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(ali.id).first<string>('id'))!}`;
    const hour = Date.now() - 1000;
    const fill = (n: number, v: string | null) =>
      e.DB.batch(Array.from({ length: n }, () =>
        e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at, via) VALUES (?1, ?2, 'mention', ?3, ?4, '', ?5, ?6)`)
          .bind(crypto.randomUUID(), owner.id, page, ali.id, hour, v)));
    // The filler counts in ali's budgets for the hour: removed at the end, so later tests start clean.
    const cleanUp = () => e.DB.prepare('DELETE FROM notifications WHERE page_id = ? AND user_id = ?').bind(page, owner.id).run();
    try {
      // The person's browser budget used up: the agent's mention still notifies, as its connection.
      await fill(NOTICES_PER_HOUR, null);
      await mcpOk(token, 'update-page', { id: page, content: { mode: 'append', markdown: `Ajan <mention-user id="${bea.id}">Bea</mention-user>` } });
      const told = (await e.DB.prepare(`SELECT user_id, actor_id, via FROM notifications WHERE page_id = ? AND user_id <> ?`).bind(page, owner.id).all()).results;
      expect(told).toEqual([{ user_id: bea.id, actor_id: ali.id, via }]);
      // The connection's budget used up: its next mention notifies nobody.
      await fill(NOTICES_PER_HOUR, via);
      await mcpOk(token, 'update-page', { id: page, content: { mode: 'append', markdown: `Yine <mention-user id="${cem.id}">Cem</mention-user>` } });
      expect((await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ? AND user_id = ?').bind(page, cem.id).first<number>('n'))).toBe(0);
    } finally {
      await cleanUp();
    }
  });

  it('a /v1 block write by a token carries the refs diff, the block index and its connection in one D1 copy (Task 5 + Plan 6 + P7-C1)', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const target = await pageFor([[ali, 'view'], [bea, 'view']], 'Blok hedefi');
    const token = await mintToken(ali);
    const via = `t:${(await e.DB.prepare('SELECT id FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(ali.id).first<string>('id'))!}`;
    const res = await SELF.fetch(`${ORIGIN}/v1/blocks/${page}/children`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' },
      body: JSON.stringify({ children: [{
        type: 'toggle',
        toggle: { rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: target } } }, { type: 'mention', mention: { type: 'user', user: { id: bea.id } } }],
          children: [{ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'içeride' } }] } }] },
      }] }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const toggle = ((await res.json()) as { results: { id: string }[] }).results[0]!.id;
    expect(await linksFrom(page)).toEqual([target]);
    expect(await e.DB.prepare('SELECT page_id FROM block_index WHERE block_id = ?').bind(toggle).first<string>('page_id')).toBe(page);
    expect((await e.DB.prepare('SELECT user_id, actor_id, via FROM notifications WHERE page_id = ?').bind(page).all()).results).toEqual([{ user_id: bea.id, actor_id: ali.id, via }]);
  });

  it('a version restore notifies nobody of the mentions it brings back', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view'], [cem, 'view']]);
    await inRoom(page, async (inst) => {
      append(inst, ali, para('v1', userMention(bea)));
      await flush(inst);
      await inst.runDue(Date.now(), { snapshot: true });
      replace(inst, ali, para('v2', text('Boş')));
      await flush(inst);
    });
    const vid = await e.DB.prepare('SELECT id FROM history WHERE page_id = ? ORDER BY at LIMIT 1').bind(page).first<string>('id');
    expect((await send('POST', `/api/pages/${page}/history/${vid}/restore`, ali, {})).status).toBe(200);
    expect(await noticesOn(page)).toHaveLength(1);
  });
});

describe('repeats, budgets and templates (P6-R72)', () => {
  it('toggling a mention does not re-notify while the first is unread; once read, a new mention notifies again', async () => {
    const page = await pageFor([[ali, 'edit_content'], [bea, 'view']]);
    const toggle = async (inst: PageRoom, id: string) => {
      append(inst, ali, para(id, userMention(bea)));
      await flush(inst);
      replace(inst, ali, para(`${id}-x`, text('Silindi')));
      await flush(inst);
    };
    const seq = (await inboxSeq(bea))!;
    await inRoom(page, async (inst) => {
      for (const id of ['t1', 't2', 't3']) await toggle(inst, id);
    });
    expect((await noticesOn(page)).map((n) => n.block_id)).toEqual(['t1']);
    expect(await inboxSeq(bea)).toBe(seq + 1);
    await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE page_id = ?').bind(page).run();
    await inRoom(page, (inst) => toggle(inst, 't4'));
    expect((await noticesOn(page)).map((n) => n.block_id)).toEqual(['t1', 't4']);
  });

  it(`one write that mentions 500 people stays within the actor's hourly budget (${NOTICES_PER_HOUR})`, async () => {
    const writer = await newUser(owner, 'toplu@bag.test', 'member');
    const page = await pageFor([[writer, 'edit_content']]);
    // 500 members who can all see the page (everyone in the workspace may view it).
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO users (id, email, name, role, created_at, status) SELECT ${UUID_V4_SQL}, 'kisi' || i || '@toplu.test', 'Kişi ' || i, 'member', 1, 'active' FROM n`,
    ).run();
    await e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES ('c:' || ?1, 'w', 'view')`).bind(page).run();
    const people = (await e.DB.prepare(`SELECT id FROM users WHERE email LIKE '%@toplu.test' AND email <> 'toplu@bag.test'`).all<{ id: string }>()).results;
    expect(people).toHaveLength(500);
    await inRoom(page, async (inst) => {
      append(inst, writer, para('bulk', ...people.map((p) => ({ type: 'mention', props: { kind: 'user', id: p.id, label: 'Kişi', date: '' } }))));
      expect((await flush(inst)).flushed).toBe(true);
      // The body is copied all the same; the budget is spent: the next mention adds nothing.
      append(inst, writer, para('more', userMention(bea)));
      expect((await flush(inst)).flushed).toBe(true);
    });
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE actor_id = ?').bind(writer.id).first('n')).toBe(NOTICES_PER_HOUR);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND page_id = ?`).bind(bea.id, page).first('n')).toBe(0);
    expect((await e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(page).first<string>('content_text'))).toContain('Kişi');
    await e.DB.prepare(`DELETE FROM users WHERE email LIKE '%@toplu.test' AND email <> 'toplu@bag.test'`).run();
  });

  it('a body mention on a template or a page under one notifies nobody; a comment there still does (P6-R68)', async () => {
    const tpl = await pageFor([[ali, 'edit'], [bea, 'view']], 'Şablon gövdesi');
    const under = await pageFor([[ali, 'edit'], [bea, 'view']], 'Şablonun altı');
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(tpl),
      e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(under),
    ]);
    for (const page of [tpl, under]) {
      await inRoom(page, async (inst) => {
        append(inst, ali, para('tm', userMention(bea)));
        await flush(inst);
      });
      expect(await noticesOn(page)).toEqual([]);
      // A comment that mentions Bea on the same page: Task 3's notification, kept.
      const res = await send('POST', `/api/pages/${page}/threads`, ali, {
        initialComment: { body: [{ type: 'paragraph', content: [text('Bak '), userMention(bea)] }] }, metadata: { anchor: 'page' },
      });
      expect(res.status, await res.clone().text()).toBe(200);
      // (The page's creator, the owner, is told of the new thread too.)
      expect((await noticesOn(page)).map((n) => [n.user_id, n.kind]).sort()).toEqual([[bea.id, 'mention'], [owner.id, 'comment']].sort());
    }
  });
});

describe('backlinks', () => {
  /** `from` mentions `to` in its body, written by its room. */
  async function link(from: string, to: string) {
    await inRoom(from, async (inst) => {
      append(inst, owner, para(crypto.randomUUID(), pageMention(to)));
      await flush(inst);
    });
  }

  it('GET backlinks lists only pages the reader can see', async () => {
    const target = await pageFor([[bea, 'view']], 'Projeler');
    const seen = await pageFor([[bea, 'view']], 'Görünen');
    const hidden = await pageFor([], 'Gizli');
    const trashed = await pageFor([[bea, 'view']], 'Çöpteki');
    for (const from of [seen, hidden, trashed]) await link(from, target);
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(trashed).run();
    const asBea = await json(await send('GET', `/api/pages/${target}/backlinks`, bea));
    expect(asBea).toEqual({ pages: [{ id: seen, title: 'Görünen', icon: null, kind: 'page' }] });
    const asOwner = await json(await send('GET', `/api/pages/${target}/backlinks`, owner));
    expect(asOwner.pages.map((p: { id: string }) => p.id).sort()).toEqual([seen, hidden].sort());
    // A page the reader cannot see answers 404, as its detail does.
    expect((await send('GET', `/api/pages/${hidden}/backlinks`, bea)).status).toBe(404);
  });

  it('GET /api/pages/:id carries the visible backlink count and the first 20 in its batch; with backlinks off it reads none', async () => {
    const target = await pageFor([[bea, 'view']], 'Çok bağlanan');
    const froms: string[] = [];
    for (let i = 0; i < 22; i++) froms.push(await pageFor([[bea, 'view']], `Kaynak ${i}`));
    const hidden = await pageFor([], 'Gizli kaynak');
    await e.DB.batch([...froms, hidden].map((f, i) => e.DB.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?1, ?2)').bind(f, target)));
    await e.DB.batch(froms.map((f, i) => e.DB.prepare('UPDATE pages SET edited_at = ?2 WHERE id = ?1').bind(f, 1000 + i)));
    const measured = async (who: Who, email: string, page = target) => {
      const c = countingDb(e.DB);
      const out = JSON.parse(await pageDetail(c.db, asUser(who, email), page)).page;
      return { out, read: c.rowsRead(), calls: c.calls() };
    };
    // A page nobody links to reads 3 rows more than with backlinks off (the reader's ACLs are never read).
    const lone = await measured(bea, 'bea@bag.test', froms[0]!);
    expect(lone.out.backlinks).toEqual({ mode: 'popover', count: 0, first: [] });
    const on = await measured(bea, 'bea@bag.test');
    expect(on.calls).toBe(1);
    expect(on.out.backlinks.mode).toBe('popover');
    expect(on.out.backlinks.count).toBe(22);
    expect(on.out.backlinks.first).toHaveLength(BACKLINKS_FIRST);
    expect(on.out.backlinks.first[0]).toEqual({ id: froms[21], title: 'Kaynak 21', icon: null, kind: 'page' });
    expect((await measured(owner, 'sahip@bag.test')).out.backlinks.count).toBe(23);
    expect((await send('PATCH', `/api/pages/${target}`, owner, { backlinks: 'off' })).status).toBe(200);
    const off = await measured(bea, 'bea@bag.test');
    expect(off.out.backlinks).toEqual({ mode: 'off', count: 0, first: [] });
    console.log('PAGE_DETAIL_ROWS_READ 23 links (22 visible)', on.read, 'no links', lone.read, 'off', off.read);
    // Off reads no link and no linking page; on, the links, their pages and the reader's ACLs.
    expect(off.read).toBeLessThan(on.read - 22);
    expect(lone.read).toBeLessThanOrEqual(off.read + 3);
  });

  it('a linking template, or a page under one, is neither listed nor counted; an id that names no page is never stored', async () => {
    const target = await pageFor([[bea, 'view']], 'Şablonların hedefi');
    const seen = await pageFor([[bea, 'view']], 'Görünen kaynak');
    const tpl = await pageFor([[bea, 'view']], 'Şablon kaynak');
    const under = await pageFor([[bea, 'view']], 'Şablon altı kaynak');
    for (const from of [seen, tpl, under]) await link(from, target);
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(tpl),
      e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(under),
    ]);
    expect((await json(await send('GET', `/api/pages/${target}/backlinks`, bea))).pages.map((p: { id: string }) => p.id)).toEqual([seen]);
    expect((await json(await send('GET', `/api/pages/${target}`, bea))).page.backlinks).toMatchObject({ count: 1 });
    const ghost = crypto.randomUUID();
    await link(seen, ghost);
    expect(await linksFrom(seen)).toEqual([target]);
  });

  it('PATCH backlinks reaches an open editor as meta; copyPagesSql copies it', async () => {
    const page = await pageFor([[ali, 'edit_content']], 'Ayarlı');
    const client = await connectRoom(page, { cookie: ali.cookie });
    await client.synced;
    expect((await send('PATCH', `/api/pages/${page}`, owner, { backlinks: 'expanded' })).status).toBe(200);
    await until(() => client.custom.some((m) => m.type === 'meta' && (m as { backlinks?: string }).backlinks === 'expanded'), 3000, 'the meta message');
    client.close();
    // A later font change keeps the mode in the message.
    expect((await send('PATCH', `/api/pages/${page}`, owner, { font: 'serif' })).status).toBe(200);
    expect((await send('PATCH', `/api/pages/${page}`, owner, { backlinks: 'sideways' })).status).toBe(400);
    const copy = await json(await send('POST', `/api/pages/${page}/duplicate`, owner, { subpage_block: false }));
    expect(await e.DB.prepare('SELECT backlinks FROM pages WHERE id = ?').bind(copy.page.id).first('backlinks')).toBe('expanded');
  });

  it('a duplicated page, and a duplicated row, link where their originals do', async () => {
    const target = await pageFor([[bea, 'view']], 'Kopya hedefi');
    const original = await pageFor([[bea, 'view']], 'Asıl sayfa');
    await link(original, target);
    const copy = await json(await send('POST', `/api/pages/${original}/duplicate`, owner, { subpage_block: false }));
    expect(await linksTo(target)).toEqual([original, copy.page.id].sort());
    // A row's body copied D1-side (rows.ts commit's `from`) brings its links too.
    const db = await json(await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: original }, title: 'Kopya tablosu', properties: [], subpage_block: false }));
    const [row] = (await json(await send('POST', `/api/databases/${db.page.id}/rows`, owner, { rows: [{ title: 'Satır' }] }))).rows;
    await link(row.id, target);
    const dup = await send('POST', `/api/databases/${db.page.id}/rows/${row.id}/duplicate`, owner, {});
    expect(dup.status).toBe(201);
    expect(await linksTo(target)).toHaveLength(4);
    // Neither copy notifies anyone.
    expect(await noticesOn(copy.page.id)).toEqual([]);
  });

  it('the backfill writes page_links for pages never opened and makes no notification', async () => {
    const target = await pageFor([[bea, 'view']], 'Eski hedef');
    const old = await pageFor([[bea, 'view']], 'Eski sayfa');
    await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1')
      .bind(old, JSON.stringify([para('o1', text('Eski '), pageMention(target), userMention(bea))])).run();
    await e.DB.prepare(`UPDATE meta SET value = '0' WHERE key = 'backfill'`).run();
    const ws = e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
    for (let i = 0; i < 50; i++) {
      const { done } = await runInDurableObject(ws, (inst: Workspace) => inst.backfill());
      if (done) break;
    }
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'backfill'`).first('value')).toBe('done');
    expect(await linksTo(target)).toEqual([old]);
    expect(await noticesOn(old)).toEqual([]);
  });

  it('purging a page removes its links both ways', async () => {
    for (const how of ['cron', 'delete'] as const) {
      const a = await pageFor([], `A ${how}`);
      const b = await pageFor([], `B ${how}`);
      const c = await pageFor([], `C ${how}`);
      await link(a, b);
      await link(b, c);
      expect([await linksTo(b), await linksTo(c)]).toEqual([[a], [b]]);
      expect((await send('DELETE', `/api/pages/${b}`, owner)).status).toBe(200);
      if (how === 'cron') {
        await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(b).run();
        await purgeTrash(e.DB, Date.now());
      } else {
        expect((await send('DELETE', `/api/trash/${b}`, owner)).status).toBe(200);
      }
      expect(await e.DB.prepare('SELECT COUNT(*) FROM pages WHERE id = ?').bind(b).first('COUNT(*)')).toBe(0);
      expect(await linksFrom(b)).toEqual([]);
      expect(await linksTo(b)).toEqual([]);
      expect(await linksTo(c)).toEqual([]);
    }
  });
});

describe('share notifications', () => {
  it('sharing a page with a person notifies them (share); sharing with a teamspace does not', async () => {
    const page = await pageFor([], 'Paylaşılan rapor');
    const seq = (await inboxSeq(bea))!;
    expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: `u:${bea.id}`, level: 'view' })).status).toBe(200);
    expect(await noticesOn(page)).toEqual([{ user_id: bea.id, kind: 'share', actor_id: owner.id, block_id: null, property_id: null, snippet: 'Paylaşılan rapor' }]);
    expect(await inboxSeq(bea)).toBe(seq + 1);
    // A higher level for someone who could see it already: no second notice.
    expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: `u:${bea.id}`, level: 'edit' })).status).toBe(200);
    // The teamspace's members (the owner and Ali here) are not told.
    await e.DB.prepare(`INSERT INTO teamspace_members (teamspace_id, user_id, role) VALUES (?1, ?2, 'member')`).bind(ts, ali.id).run();
    expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: `tm:${ts}`, level: 'view' })).status).toBe(200);
    expect((await noticesOn(page)).map((n) => n.user_id)).toEqual([bea.id]);
    // By email too; a pending account gets nothing (it cannot be shared with at all).
    expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: 'cem@bag.test', level: 'comment' })).status).toBe(200);
    expect((await noticesOn(page)).map((n) => n.user_id).sort()).toEqual([bea.id, cem.id].sort());
  });
});
