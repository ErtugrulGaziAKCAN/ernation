import { NEW_ROOMS_EPOCH_SQL } from '@ernation/shared/backup';
import { myAclsSql, myPrincipalsSql, pageSeenProbeSql, rowGrantRankSql, templateFreeSql } from './acl/acl';

// The ordered change log (spec §4 `changes`, §9; the pattern of Atlas
// server/sync.js). Every write appends its rows in the batch that makes the
// write, numbered inside that batch from the high-water mark meta.seq, and the
// same batch moves meta.seq up. D1 runs a batch as one transaction, so numbers
// have no gaps and no two writers get the same one.
//
// Kinds: create, update, move, trash, restore, gone (the page left this ACL),
// favorite, acl (access changed: refetch the tree), left (a database row moved
// out of its database, Plan 7 Task 4b: logged under the row's old ACL, so a
// rows=1 reader drops it from that data source; P7-R97). acl_id says who may read a
// row: an ACL id (t:, p:, c:) is read by everyone who can see that ACL's pages;
// a principal (u:, w, tm:, to:) by everyone who holds it, so a person who just
// lost access to a page still learns to refetch. A reader never gets the id of
// a page they cannot see now: such a row comes back with page_id "" (see
// changesBody), so rows written for people who could see a page at the time
// stay harmless for whoever gains that ACL later.

/** The number the next row gets is this + 1: meta.seq, or the log's top if that is higher. */
export const SEQ_BASE = `(SELECT MAX(CAST(value AS INTEGER), COALESCE((SELECT MAX(seq) FROM changes), 0)) FROM meta WHERE key = 'seq')`;

/** A connection id as changes.via stores it: `t:<token id>` or `o:<grant id>` (both random, URL-safe). */
const VIA = /^[to]:[A-Za-z0-9_-]{1,64}$/;

/**
 * changes.via as an SQL literal: the caller's connection id (spec §8, "who did
 * it, through which connection"), NULL for the web app. Only the strict id
 * shape is ever inlined; anything else is an error, never SQL.
 */
function viaSql(by: Writer): string {
  const id = by.connection?.id;
  if (id === undefined) return 'NULL';
  if (!VIA.test(id)) throw new Error('bad connection id');
  return `'${id}'`;
}

/** Whoever makes a write: the AuthUser (its `connection` when an agent; none for the web app). Always passed, never defaulted. */
export type Writer = { id: string; connection?: { id: string } };

/**
 * SQL appending one change row per row of `select`, which yields the columns
 * page_id, kind, acl_id, actor_id, at (its WHERE clause is the write's guard).
 * `by` is the writer (required), so an agent's rows always name its connection.
 */
export function insertChangesSql(select: string, by: Writer): string {
  return `INSERT INTO changes (seq, page_id, kind, acl_id, actor_id, at, via)
    SELECT ${SEQ_BASE} + ROW_NUMBER() OVER (), page_id, kind, acl_id, actor_id, at, ${viaSql(by)} FROM (${select})`;
}

export type ChangeRow = [pageId: string, kind: string, aclId: string];

/**
 * Every kind the change log holds (the contract of spec §8, P7-R108; Atlas's mock is made from this
 * list): when each is written is in the spec. `left` is stored as `left:<database id>` and answered
 * as `left`.
 */
export const CHANGE_KINDS = ['create', 'update', 'move', 'gone', 'trash', 'restore', 'acl', 'favorite', 'workspace', 'row', 'computed', 'schema', 'left'] as const;

/**
 * A statement appending `rows` by writer `by` (actor and connection) while
 * `guard` (SQL over `guardBinds` as ?1..?n) holds. Rows are bound after the
 * guard's parameters.
 */
export function changeRows(
  db: D1Database,
  by: Writer,
  at: number,
  rows: ChangeRow[],
  guard = '1',
  guardBinds: unknown[] = [],
): D1PreparedStatement {
  let n = guardBinds.length;
  const binds: unknown[] = [...guardBinds];
  const actorP = `?${++n}`;
  const atP = `?${++n}`;
  binds.push(by.id, at);
  const values = rows.map((r) => {
    binds.push(...r);
    const p = `(?${n + 1}, ?${n + 2}, ?${n + 3})`;
    n += 3;
    return p;
  });
  const select = `SELECT v.column1 AS page_id, v.column2 AS kind, v.column3 AS acl_id, ${actorP} AS actor_id, ${atP} AS at
    FROM (VALUES ${values.join(', ')}) v WHERE ${guard}`;
  return db.prepare(insertChangesSql(select, by)).bind(...binds);
}

/** Moves meta.seq to the top of the log; the last statement of every batch that appends rows. */
export const bumpSeq = (db: D1Database) =>
  db.prepare(`UPDATE meta SET value = CAST(${SEQ_BASE} AS TEXT) WHERE key = 'seq'`);

/**
 * bumpSeq for a batch about page `pageId`, unless it is a database row: a row's title, icon, trash
 * or restore is not in the sidebar, so it leaves meta.seq (what /api/changes polls) alone, as every
 * database write does (P4-R83 I5). Its change rows are read with the next change that moves it.
 */
export const bumpSeqUnlessRow = (db: D1Database, pageId: string) =>
  db.prepare(`UPDATE meta SET value = CAST(${SEQ_BASE} AS TEXT) WHERE key = 'seq' AND (SELECT kind FROM pages WHERE id = ?1) IS NOT 'row'`).bind(pageId);

export const CHANGES_PAGE = 1000;

/**
 * GET /api/changes?since=N as JSON text built by D1 (no re-encoding here):
 * {epoch, seq, more, inbox, changes:[{seq, page_id, kind}]}, at most CHANGES_PAGE
 * rows after `since`, only rows under an ACL the caller sees or a principal
 * they hold. `seq` is the last row's when there are more, else the latest
 * overall, so a client that sees few rows still advances. `inbox` is the caller's
 * `users.inbox_seq` as the session lookup read it (`AuthUser.inbox_seq`, Plan 6 Task 7): it is in
 * every answer, also when `seq` has not moved (notification writes do not move meta.seq), and a
 * rise tells the client to refetch its Inbox. One D1 call.
 *
 * Read cost (R23): meta's epoch and seq are read first; the visibility query
 * runs only when the log has moved past `since`. An idle poll, the common
 * case, reads the two meta rows and nothing else (a client whose epoch
 * differs refetches its tree from the epoch it gets back).
 *
 * `rows` (GET /api/changes?since=N&rows=1, Plan 7 Task 3, P7-R8/F1, P7-R9/F2;
 * Atlas's sync): database writes leave meta.seq alone (P4-R83 I5), so this
 * mode moves with the log's top (`MAX(seq)`, one primary-key row) instead and
 * returns it as `seq`; an idle poll still reads two rows. Each entry the
 * caller can read names its data source when they can see its database: a row
 * page's entry gains `"ds"` (its database's `COALESCE(data_source_id,
 * page_id)`), an entry whose page is a database (the aggregated `row`,
 * `computed`, `schema` with view writes, `acl` of a share) `"ds"` and
 * `"db": true`. An entry whose page or database the caller cannot see carries
 * neither (its `page_id` is "" when the page is hidden); template content is
 * not listed at all (below). The join to
 * `databases` runs only when the log has moved. The default mode (the web's
 * tree sync) is unchanged.
 *
 * A row that left its database (Plan 7 Task 4b, P7-R97; Atlas Task 10's contract): a `left` entry,
 * logged under the row's old ACL. In `rows=1` mode it carries `ds`, the data source the row left
 * (when the reader can see that database), and `to_ds`, the data source the row is in now (when it
 * is another database's row and the reader can see both). A consumer removes the id from `ds` and,
 * with `to_ds`, mirrors it there; `page_id` is "" when the reader cannot see the row now (a sweep).
 * The default poll answers `{ seq, page_id, kind: 'left' }` only.
 *
 * `top` (P7-R108): the raw top this mode follows, in every answer beside `seq`: `rows=1` the log's
 * `MAX(seq)`, the default poll meta.seq (both already read: no extra row). `seq` never goes below
 * the client's `since`; `top` does when the log was rolled back (a D1 restore, Time Travel), so a
 * client that sees `top < since` refetches from scratch (the runbook bumps the epoch with every
 * restore too, docs/KURULUM.md).
 *
 * Template content (P7-R68): the `rows=1` mode, and any poll by a token caller
 * (`noTemplates`), leaves out every entry of a template page or a page under
 * one, as of a page that does not exist. A web session's default poll keeps them.
 */
export async function changesBody(db: D1Database, userId: string, since: number, opts: { rows?: boolean; noTemplates?: boolean; inbox?: number } = {}): Promise<string> {
  const rows = opts.rows === true;
  const noTemplates = rows || opts.noTemplates === true;
  const inbox = opts.inbox ?? 0;
  // The two meta rows are joined, not put in a CTE: reading a materialized CTE counts as rows read too.
  const top = rows ? 't.v' : 'CAST(s.value AS INTEGER)';
  const moved = `${top} > ?2`;
  // The reader's ACLs without their row grants: a row's grant is probed by its primary key for the
  // entries the poll reads (final review I1), so a poll costs no row per grant held.
  const shown = pageSeenProbeSql('p', 'my_acl', '?1');
  // A row that left its database is logged as `left:<that database's id>` (pages/write.ts movePage,
  // P7-R97): every poll answers the kind `left`, never the id in it.
  const left = `substr(c.kind, 1, 5) = 'left:'`;
  const kind = `CASE WHEN ${left} THEN 'left' ELSE c.kind END`;
  // The data source of the entry's page as it is now, when the reader sees the page and its database.
  const dsNow = `CASE WHEN NOT ${shown} THEN NULL
                   WHEN p.kind = 'database' THEN COALESCE(d.data_source_id, p.id)
                   WHEN p.kind = 'row' AND dp.under_template = 0 AND dp.acl_id IN (SELECT acl_id FROM my_acl) THEN COALESCE(d.data_source_id, dp.id) END`;
  // rows=1: a row page's database (dp), the database row of the entry's database (d), and for a
  // `left` entry the database the row left (lp, ld): `ds` names that one (when the reader sees it),
  // `to_ds` the one the row is in now (when they see the row and it).
  const picked = rows
    ? `SELECT c.seq, ${kind} AS kind,
              CASE WHEN ${shown} THEN c.page_id ELSE '' END AS page_id,
              CASE WHEN ${left} THEN (CASE WHEN lp.acl_id IN (SELECT acl_id FROM my_acl) AND ${templateFreeSql('lp')} THEN COALESCE(ld.data_source_id, lp.id) END)
                   ELSE ${dsNow} END AS ds,
              CASE WHEN ${left} THEN ${dsNow} END AS to_ds,
              ${shown} AND p.kind = 'database' AS isdb
       FROM changes c LEFT JOIN pages p ON p.id = c.page_id
         LEFT JOIN pages dp ON p.kind = 'row' AND dp.id = p.parent_id
         LEFT JOIN databases d ON d.page_id = (CASE WHEN p.kind = 'database' THEN p.id ELSE dp.id END)
         LEFT JOIN pages lp ON ${left} AND lp.id = substr(c.kind, 6) AND lp.kind = 'database'
         LEFT JOIN databases ld ON ld.page_id = lp.id`
    : `SELECT c.seq, ${kind} AS kind,
              CASE WHEN ${shown} THEN c.page_id ELSE '' END AS page_id
       FROM changes c LEFT JOIN pages p ON p.id = c.page_id`;
  // Members with no value are left out (`json_remove` of a path that is not there does nothing).
  const entry = rows
    ? `json_remove(json_object('seq', seq, 'page_id', page_id, 'kind', kind, 'ds', ds, 'db', json('true'), 'to_ds', to_ds),
         CASE WHEN ds IS NULL THEN '$.ds' ELSE '$.none' END, CASE WHEN isdb THEN '$.none' ELSE '$.db' END, CASE WHEN to_ds IS NULL THEN '$.to_ds' ELSE '$.none' END)`
    : `json_object('seq', seq, 'page_id', page_id, 'kind', kind)`;
  const row = await db.prepare(
    `WITH my_acl AS MATERIALIZED (${myAclsSql('?1', 'none')}),
       mine(k) AS MATERIALIZED (SELECT acl_id FROM my_acl UNION SELECT k FROM (${myPrincipalsSql('?1')})),
       picked AS MATERIALIZED (
         ${picked}
         WHERE c.seq > ?2 AND (c.acl_id IN (SELECT k FROM mine) OR ${rowGrantRankSql('p', '?1')} > 0)${noTemplates ? ` AND (p.id IS NULL OR ${templateFreeSql('p')})` : ''}
         ORDER BY c.seq LIMIT ?3)
     SELECT e.value AS epoch, ${top} AS top,
            CASE WHEN ${moved} THEN (SELECT COUNT(*) FROM picked) ELSE 0 END AS n,
            CASE WHEN ${moved} THEN (SELECT MAX(seq) FROM picked) END AS last,
            CASE WHEN ${moved} THEN (SELECT json_group_array(${entry} ORDER BY seq) FROM picked)
                 ELSE '[]' END AS rows
     FROM meta e, ${rows ? '(SELECT COALESCE(MAX(seq), 0) AS v FROM changes) t' : 'meta s'} WHERE e.key = 'epoch'${rows ? '' : ` AND s.key = 'seq'`}`,
  ).bind(userId, since, CHANGES_PAGE).first<{ epoch: string; top: number; n: number; last: number | null; rows: string }>();
  const r = row!;
  const more = r.n === CHANGES_PAGE;
  const seq = more ? r.last! : Math.max(r.top, since);
  return `{"epoch":${JSON.stringify(r.epoch)},"seq":${seq},"top":${r.top},"more":${more},"inbox":${inbox},"changes":${r.rows}}`;
}

/**
 * A new change-log epoch (a random v4 UUID, as migration 0001 made the first): every client and the
 * Web Atlas read their tree from scratch once, at their next /api/changes poll (the epoch it answers
 * differs from theirs). Used where a change reaches more pages than the log can name, such as the
 * close of the Notion import (Plan 8 F8); it writes no change row. `guard`: SQL over ?2.. (`guardBinds`)
 * that must hold, so it rides in a batch with the write it belongs to.
 */
export const bumpEpoch = (db: D1Database, guard = '1', guardBinds: unknown[] = []) =>
  db.prepare(`UPDATE meta SET value = ?1 WHERE key = 'epoch' AND (${guard})`).bind(crypto.randomUUID(), ...guardBinds);

/**
 * The rooms epoch's runbook statement (docs/TASIMA.md §7.2): a fresh random 16-hex value, as
 * bumpRoomsEpoch sets it, for `wrangler d1 execute` after a D1 Time Travel restore.
 */
export const ROOMS_EPOCH_SQL = `UPDATE meta SET value = ${NEW_ROOMS_EPOCH_SQL} WHERE key = 'rooms_epoch'`;

/**
 * Moves the rooms epoch (`meta.rooms_epoch`, Plan 8 Task 5) to a fresh random 16-hex value, while
 * `guard` holds (its binds start at ?2). Never `+1` (Plan 9 pre-flight F2, P9-R57): after a D1 Time
 * Travel rewind a `+1` lands on a value that device copies made after the rewound moment already
 * carry, and their stale edits would sync back in; a random value is one no copy has. Never '0'
 * (the legacy, unstamped copy). Rooms and clients compare epochs as strings only.
 */
export function bumpRoomsEpoch(db: D1Database, guard = '1', guardBinds: unknown[] = []): D1PreparedStatement {
  const value = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return db.prepare(`UPDATE meta SET value = ?1 WHERE key = 'rooms_epoch' AND (${guard})`).bind(value === '0000000000000000' ? '0000000000000001' : value, ...guardBinds);
}
