import { databaseDescription } from '@ernation/shared';
import { rankOnPageSql } from '../acl/acl';
import { fail } from '../auth/http';

// A database's description (P7-R78): `databases.description`, the JSON of its inline content
// (shared `databaseDescription`), or NULL. Reads mask in D1, so the Worker never parses it.

/** A page mention the reader cannot see, as every read of a description gives it: no id, no label. */
export const MASKED_PAGE_MENTION = { type: 'mention', props: { kind: 'page', id: '', date: '', label: '' } } as const;

/**
 * SQL for description column `col` as user `uid` may read it (JSON text, or NULL): each page
 * mention of a page they cannot see (hidden, in the trash, or missing) becomes MASKED_PAGE_MENTION,
 * so neither its id nor its title leaves D1 (Review Focus 1; Plan 6 F1). One page lookup per
 * mention; a description without mentions reads no other row.
 */
export function descriptionSql(col: string, uid: string): string {
  return `json(CASE WHEN ${col} IS NULL THEN NULL ELSE (SELECT json_group_array(CASE
      WHEN dx.value ->> '$.type' = 'mention' AND dx.value ->> '$.props.kind' = 'page' AND NOT EXISTS (
        SELECT 1 FROM pages dm WHERE dm.id = dx.value ->> '$.props.id' AND dm.trashed_at IS NULL AND ${rankOnPageSql('dm', uid)} > 0)
      THEN json('${JSON.stringify(MASKED_PAGE_MENTION)}') ELSE json(dx.value) END) FROM json_each(${col}) dx) END)`;
}

/** A description input (rich text or null) as the column stores it: JSON text, or null for none; anything else → 400 invalid_request. */
export function descriptionColumn(input: unknown): string | null {
  const r = databaseDescription(input);
  if (!r.ok) return fail(400, 'invalid_request');
  return r.value === null ? null : JSON.stringify(r.value);
}
