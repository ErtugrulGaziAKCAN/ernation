import { rankOnPageSql } from '../acl/acl';

// A row's address: a unique ID property's prefix (any case) and the row's number, `GOREV-12`
// (spec §4). One statement resolves every address of a call (GET /api/resolve, MCP tools, agent
// relation values and filters): a row only when the caller can see it (rank > 0); one in the trash
// resolves too (callers that refuse trashed pages check that themselves).

/** `PREFIX-n`: an ASCII prefix of up to 10 characters and a number. */
export const ADDRESS = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,15})$/;

/** The address in canonical form (upper-case prefix), or null when `s` is not one. */
export function addressOf(s: string): string | null {
  const m = ADDRESS.exec(s.trim());
  return m ? `${m[1]!.toUpperCase()}-${Number(m[2])}` : null;
}

/**
 * Rows `{ a, id, parent_id, kind, trashed_at, acl_id, r }` for the canonical `addresses` the
 * caller (?2) can see (rank `r` > 0); others are left out. The JSON list drives the walk: each
 * address is one `databases_uid_prefix` lookup and one `pages_unique_num` lookup.
 */
export function addressesStmt(db: D1Database, addresses: string[], userId: string): D1PreparedStatement {
  return db.prepare(
    `SELECT * FROM (
       SELECT x.a, p.id, p.parent_id, p.kind, p.trashed_at, p.acl_id, ${rankOnPageSql('p', '?2')} AS r
       FROM (SELECT value AS a, substr(value, 1, instr(value, '-') - 1) AS prefix, CAST(substr(value, instr(value, '-') + 1) AS INTEGER) AS n
             FROM json_each(?1)) x
       CROSS JOIN databases d CROSS JOIN pages p
       WHERE d.uid_prefix = x.prefix AND p.parent_id = d.page_id AND p.unique_num = x.n AND p.kind = 'row')
     WHERE r > 0`,
  ).bind(JSON.stringify([...new Set(addresses)]), userId);
}

export type AddressRow = { a: string; id: string; parent_id: string; kind: string; trashed_at: number | null; acl_id: string; r: number };
