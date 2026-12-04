import { ROW_ADDRESS } from '@ernation/shared';
import { rankOnPageSql } from '../acl/acl';

// A row's address: a unique ID property's prefix (any case) and the row's number, `GOREV-12`
// (spec §4). One statement resolves every address of a call (GET /api/resolve, MCP tools, agent
// relation values and filters): a row only when the caller can see it (rank > 0); one in the trash
// resolves too (callers that refuse trashed pages check that themselves).

/** `PREFIX-n`: an ASCII prefix of up to 10 characters (hyphens inside it, P7-R78) and a number. */
export const ADDRESS = ROW_ADDRESS;

/** The address in canonical form (upper-case prefix), or null when `s` is not one. */
export function addressOf(s: string): string | null {
  const m = ADDRESS.exec(s.trim());
  return m ? `${m[1]!.toUpperCase()}-${Number(m[2])}` : null;
}

/**
 * Rows `{ a, id, parent_id, kind, trashed_at, acl_id, r }` for the canonical `addresses` the
 * caller (?2) can see (rank `r` > 0); others are left out. The JSON list drives the walk: each
 * address is one `databases_uid_prefix` lookup and one `pages_unique_num` lookup. The Worker splits
 * each address at its last hyphen (a prefix may hold hyphens: `ABC-DEF-12`, P7-R78), so D1 reads
 * `[address, prefix, n]` triples; a string that is no address is left out.
 *
 * `dataSourceIds` (Plan 7 Task 3, P7-R14/F7): Notion data source ids, each mapped in the same
 * statement to its database (`databases.data_source_id`, one `databases_data_source` lookup) as a
 * row with `a` = the data source id and `id` = the database. A database whose data source id is its
 * own id (the column NULL) is not listed: its id names it directly.
 */
export function addressesStmt(db: D1Database, addresses: string[], userId: string, dataSourceIds: string[] = []): D1PreparedStatement {
  const parts = [...new Set(addresses)].flatMap((a) => {
    const m = ADDRESS.exec(a);
    return m ? [[a, m[1]!, Number(m[2])]] : [];
  });
  return db.prepare(
    `SELECT * FROM (
       SELECT x.a, p.id, p.parent_id, p.kind, p.trashed_at, p.acl_id, ${rankOnPageSql('p', '?2')} AS r, (p.template OR p.under_template) AS tpl
       FROM (SELECT value ->> '$[0]' AS a, value ->> '$[1]' AS prefix, value ->> '$[2]' AS n FROM json_each(?1)) x
       CROSS JOIN databases d CROSS JOIN pages p
       WHERE d.uid_prefix = x.prefix AND p.parent_id = d.page_id AND p.unique_num = x.n AND p.kind = 'row'
       UNION ALL
       SELECT s.value AS a, p.id, p.parent_id, p.kind, p.trashed_at, p.acl_id, ${rankOnPageSql('p', '?2')} AS r, (p.template OR p.under_template) AS tpl
       FROM json_each(?3) s CROSS JOIN databases d CROSS JOIN pages p
       WHERE d.data_source_id = s.value AND p.id = d.page_id AND p.kind = 'database')
     WHERE r > 0`,
  ).bind(JSON.stringify(parts), userId, JSON.stringify([...new Set(dataSourceIds)]));
}

/**
 * The database whose Notion data source id is `id`, when the caller can see it (one row, or none
 * for a database id or anything else): `addressesStmt(db, [], userId, [id])`. /v1 routes and MCP
 * tools add it to the `pageAccess` batch of the same id, so an id that names a page costs no call.
 */
export const dataSourceStmt = (db: D1Database, id: string, userId: string): D1PreparedStatement => addressesStmt(db, [], userId, [id]);

/** `tpl`: template content (P6-R68), which a token caller never finds (P7-R68). */
export type AddressRow = { a: string; id: string; parent_id: string; kind: string; trashed_at: number | null; acl_id: string; r: number; tpl: number };
