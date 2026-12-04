import type { BlockRefs } from '@ernation/shared';
import { noticeStatements, snippetOf, type Notice } from '../comments/notify';

// A page body's references as the page room's D1 copy keeps them (Plan 6 Task 6): the pages it links
// to (`page_links`, read by backlinks) and the people it mentions (`mention` notifications). The room
// keeps what its last copy that landed wrote (`RefState`, the room's `refs` table) and appends the
// difference to the copy's batch, so links and notifications land with the body or not at all.

/**
 * What the last landed copy of a page held: its linked page ids (sorted) and its user mentions as
 * `<block>:<user>` keys. null: unknown (a room stored before migration 0024): the next copy is a
 * baseline that writes the links and notifies nobody.
 */
export type RefState = { pages: string[]; users: string[] } | null;

const key = (u: { block: string; user: string }) => `${u.block}:${u.user}`;

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * A writer of the room as `flushActors` keeps it (P7-C1): the user id, and for an agent's write the
 * connection it came through (`t:…` / `o:…`), as `uid` or `uid\u0000via` (plain strings, so the
 * room's stored clock keeps its shape).
 */
export const writerKey = (uid: string, via: string | null | undefined): string => (via ? `${uid}\u0000${via}` : uid);
export function writerOf(key: string): { uid: string; via: string | null } {
  const at = key.indexOf('\u0000');
  return at < 0 ? { uid: key, via: null } : { uid: key.slice(0, at), via: key.slice(at + 1) };
}

/**
 * The statements one D1 copy of page `pageId` adds for `refs` (blockRefs of the body), given `prev`:
 * - links: when the set changed (or `prev` is null), the links the body no longer has are deleted and
 *   the new ones inserted (`INSERT OR IGNORE`: only the difference is written), while the page exists,
 *   and only to pages that exist (an id that names no page is never stored);
 * - mentions: a user whose `<block>:<user>` key is new and whose number of mentioning blocks grew
 *   (so a body rewritten with new block ids, as an AI's markdown write does, or a mention moved to
 *   another block, notifies nobody again) gets one `mention` (the first new block and its text),
 *   through `recipientsSql`. Its actor is the author of the update that added that block's mention
 *   (`authors`, the room's `mentionBy`, P6-R78), so a person mentioned by someone else is notified even
 *   when they typed in the same window (F19), and one who mentions themself is not. Without an author
 *   (a clock stored before P6-R78) it is the first of `actors` (the room's `flushActors`) other than that
 *   user. `prev` null (a baseline) or `quiet` (a version restore brings back old text) notifies nobody.
 * Nothing changed: no statement (the copy stays at its 3 rows written).
 */
export function refStatements(
  db: D1Database,
  pageId: string,
  refs: BlockRefs,
  prev: RefState,
  actors: string[],
  opts: { now?: number; quiet?: boolean; authors?: Readonly<Record<string, string>> } = {},
): { statements: D1PreparedStatement[]; next: RefState } {
  const pages = [...refs.pages].sort();
  const next = { pages, users: refs.users.map(key) };
  const statements: D1PreparedStatement[] = [];
  if (prev === null || !sameList(prev.pages, pages)) {
    const list = JSON.stringify(pages);
    statements.push(
      db.prepare(`DELETE FROM page_links WHERE from_id = ?1 AND to_id NOT IN (SELECT value FROM json_each(?2))`).bind(pageId, list),
      ...(pages.length
        ? [db.prepare(`INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT ?1, value FROM json_each(?2)
           WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?1) AND value IN (SELECT id FROM pages)`).bind(pageId, list)]
        : []),
    );
  }
  if (prev !== null && !opts.quiet) {
    const before = new Set(prev.users);
    const count = (keys: Iterable<string>) => {
      const n = new Map<string, number>();
      for (const k of keys) {
        const user = k.slice(k.indexOf(':') + 1);
        n.set(user, (n.get(user) ?? 0) + 1);
      }
      return n;
    };
    const was = count(prev.users);
    const now = count(next.users);
    const notices: Notice[] = [];
    const told = new Set<string>();
    for (const m of refs.users) {
      if (told.has(m.user) || before.has(key(m)) || (now.get(m.user) ?? 0) <= (was.get(m.user) ?? 0)) continue;
      told.add(m.user);
      // The update's author (`authors`, a writer key), else the first editor of the window who is not the mentioned user.
      const author = opts.authors?.[key(m)];
      const actor = author !== undefined ? writerOf(author) : actors.map(writerOf).find((a) => a.uid !== m.user);
      if (actor === undefined || actor.uid === m.user) continue;
      // An agent's mention (written with its connection) uses that connection's budget (P7-R86, P7-C1).
      notices.push({ user: m.user, page: pageId, actor: actor.uid, snippet: snippetOf(m.text), block: m.block, via: actor.via });
    }
    statements.push(...noticeStatements(db, 'mention', notices, opts.now ?? Date.now()));
  }
  return { statements, next };
}

/** True when `next` differs from `prev` (the room then stores it once its copy landed). */
export const refStateChanged = (prev: RefState, next: RefState): boolean =>
  prev === null || next === null || !sameList(prev.pages, next.pages) || !sameList(prev.users, next.users);

/**
 * The links of a body the Notion import wrote (PageRoom.importContent, Plan 8 Task 4): the page's
 * `page_links` become `pages` (sorted ids), while the page exists. Targets are not checked: an
 * imported body names only pages the run imports, and a target loaded in a later batch is linked
 * once it lands (as import/apply.ts writes new bodies' links). No notification.
 */
export function importLinkStatements(db: D1Database, pageId: string, pages: string[], run: string): D1PreparedStatement[] {
  const list = JSON.stringify(pages);
  // While the page is the open run's (P8-R92 F5), as the copy in the same batch.
  const own = `EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND import_run = ?3) AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?3 AND state = 'open')`;
  return [
    db.prepare(`DELETE FROM page_links WHERE from_id = ?1 AND to_id NOT IN (SELECT value FROM json_each(?2)) AND ${own}`).bind(pageId, list, run),
    ...(pages.length
      ? [db.prepare(`INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT ?1, value FROM json_each(?2) WHERE ${own}`).bind(pageId, list, run)]
      : []),
  ];
}
