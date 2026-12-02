import { agentMergeHiddenRefs, databaseDescription, mergeHiddenRefs, pageRefsOf, type InlineContent, type RichInline } from '@ernation/shared';
import { rankOnPageSql } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { visibleIds } from '../content/content';

// A database's description (P7-R78): `databases.description`, the JSON of its inline content
// (shared `databaseDescription`), or NULL. The web's read (GET /api/databases/:id) masks page
// mentions in D1 (`descriptionSql`), so the Worker never parses it; /v1 and MCP read it raw and mask
// in the Worker with the caller's visibility of the pages it names (`descriptionSeen`), so their
// placeholders round-trip through a write (`mergedDescription`).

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

/** A stored description column, parsed (null for none, or a value that is not a list). */
export function parseDescription(text: string | null | undefined): InlineContent[] | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? (v as InlineContent[]) : null;
  } catch {
    return null;
  }
}

/**
 * Which pages the caller sees among those `values` name (page mentions and links of this workspace,
 * `pageRefsOf`): one D1 call, none when they name none. For the reads and writes that mask in the
 * Worker (/v1, MCP), where Notion's and the agent's placeholders must round-trip (P7-R52, P7-R72);
 * a template reads as missing for a token or AI caller (P7-R68).
 */
export async function descriptionSeen(db: D1Database, me: AuthUser, origin: string, ...values: unknown[]): Promise<(id: string) => boolean> {
  const ids = [...new Set(values.flatMap((v) => pageRefsOf(v, origin)))];
  const seen = await visibleIds(db, ids, me);
  return (id) => seen.has(id);
}

/**
 * A description written over the `stored` one through /v1 (Notion rich text, `$hidden` placeholders)
 * or MCP (markdown, id-less mention placeholders; `agent`): each placeholder takes back the stored
 * reference it stands for; a placeholder dropped, moved, changed or forged, or a new reference to a
 * page the writer cannot see → 409 hidden_reference_changed (mergeHiddenRefs, P7-R52/R72).
 */
export async function mergedDescription(
  db: D1Database,
  me: AuthUser,
  origin: string,
  stored: InlineContent[] | null,
  incoming: readonly RichInline[],
  agent = false,
): Promise<InlineContent[]> {
  const written = incoming.filter((i): i is InlineContent => i.type !== 'hidden');
  const visible = await descriptionSeen(db, me, origin, stored, written);
  const ctx = { visible, origin };
  const r = agent ? agentMergeHiddenRefs(stored, written, ctx) : mergeHiddenRefs(stored, incoming, ctx);
  if (!r.ok) return fail(409, 'hidden_reference_changed', { params: { property: 'description' } });
  return r.inline;
}
