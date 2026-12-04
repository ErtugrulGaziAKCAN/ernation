import {
  agentMergeHiddenRefs,
  databaseDescription,
  maskAgentInline,
  mergeHiddenRefs,
  pageRefsOf,
  parseInline,
  type InlineContent,
  type RichInline,
} from '@ernation/shared';
import { rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { fail } from '../auth/http';
import { bumpSeqUnlessRow, insertChangesSql } from '../changes';
import { importLocked, isImportLocked } from '../import/lock';
import { VISIBLE_NO_TEMPLATES_SQL, VISIBLE_SQL } from '../export/export';
import { ok, refuse, type DbResult } from './result';
import type { Caller } from './stub';

// A database's description (P7-R78): `databases.description`, the JSON of its inline content
// (shared `databaseDescription`: a rich_text value's shape and limit), or NULL.
//
// Reads (P7-R92 F5): every surface masks it as it masks a rich_text cell for the same caller. A
// page the reader cannot see (hidden, in the trash, missing, or template content for a token or AI
// caller: VISIBLE_SQL / VISIBLE_NO_TEMPLATES_SQL, as the Workspace DO's `referenceVisibility`) is
// never named: a mention of it or a link to it reads as an id-less page mention (maskAgentInline;
// /v1's toRichText gives Notion's `$hidden` placeholder for the same pages).
//
// Writes (P7-R92 F3): every change of an existing description runs in the Workspace DO
// (`describeDatabase`, under its lock), merged against the value stored at that moment: each
// placeholder takes back the stored hidden reference it stands for, so a hidden mention is never
// dropped; a placeholder dropped, moved, changed or forged, or a new reference to a page the writer
// cannot see, is 409 hidden_reference_changed. A write moves `schema_version` (the base a tab's
// edit names: a stale one is 409 schema_conflict) and the database's sockets get a `schema` notice
// (F6), as a schema change does.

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

/** Who reads or writes: the person, and whether template content is hidden from them (a token or AI caller, P7-R68). */
export type DescriptionReader = { id: string; noTemplates?: boolean };

/**
 * Whether `reader` sees each page `values` name by reference (page mentions, links of this
 * workspace: `pageRefsOf`): one D1 call, none when they name none. The rule of rich_text cells.
 */
export async function descriptionVisibility(d1: D1Database, reader: DescriptionReader, origin: string, ...values: unknown[]): Promise<(id: string) => boolean> {
  const ids = [...new Set(values.flatMap((v) => pageRefsOf(v, origin)))].filter((id) => UUID.test(id));
  if (ids.length === 0) return () => false;
  const r = await d1.prepare(reader.noTemplates ? VISIBLE_NO_TEMPLATES_SQL : VISIBLE_SQL).bind(JSON.stringify(ids), reader.id).first<{ j: string }>();
  const seen = new Set((JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible);
  return (id) => seen.has(id);
}

/** The description as `visible` may read it (the /api and MCP shape): references to pages it does not see as id-less placeholders. */
export function maskedDescription(stored: InlineContent[] | null, visible: (id: string) => boolean, origin: string, lang: 'tr' | 'en' = 'tr'): InlineContent[] | null {
  return stored ? maskAgentInline(stored, visible, origin, lang) : null;
}

/** Reads and masks a stored description in one go (one D1 call when it names pages). */
export async function readDescription(d1: D1Database, reader: DescriptionReader, origin: string, text: string | null | undefined, lang: 'tr' | 'en' = 'tr'): Promise<InlineContent[] | null> {
  const stored = parseDescription(text);
  if (!stored) return null;
  return maskedDescription(stored, await descriptionVisibility(d1, reader, origin, stored), origin, lang);
}

/** How a written description marks hidden references: Notion's `$hidden` (fromRichText's HiddenRef), or id-less page mentions (/api, MCP). */
export type DescriptionMerge = 'notion' | 'agent';

/**
 * A written description (null or [] removes it) over `stored`: placeholders resolved, new hidden
 * references refused; then the column's text (null for none). Refusals: 409
 * hidden_reference_changed, 400 invalid_request (not rich text, or over the limit).
 */
function merged(stored: InlineContent[] | null, incoming: unknown, merge: DescriptionMerge, visible: (id: string) => boolean, origin: string): DbResult<string | null> {
  if (incoming === null) return ok(null);
  if (!Array.isArray(incoming)) return refuse(400, 'invalid_request');
  let inline: InlineContent[];
  if (merge === 'notion') {
    const r = mergeHiddenRefs(stored, incoming as RichInline[], { visible, origin });
    if (!r.ok) return refuse(409, 'hidden_reference_changed', { property: 'description' });
    inline = r.inline;
  } else {
    const parsed = parseInline(incoming);
    if (!parsed) return refuse(400, 'invalid_request');
    const r = agentMergeHiddenRefs(stored, parsed, { visible, origin });
    if (!r.ok) return refuse(409, 'hidden_reference_changed', { property: 'description' });
    inline = r.inline;
  }
  const v = databaseDescription(inline);
  if (!v.ok) return refuse(400, 'invalid_request');
  return ok(v.value === null ? null : JSON.stringify(v.value));
}

/**
 * A new database's description (POST /api/databases, POST /v1/databases, MCP create-database):
 * nothing is stored yet, so a placeholder or a reference to a page the writer cannot see is
 * refused. The column's text, or null.
 */
export async function newDescription(d1: D1Database, by: DescriptionReader, origin: string, incoming: unknown, merge: DescriptionMerge): Promise<string | null> {
  const written = Array.isArray(incoming) ? (incoming as RichInline[]).filter((i) => (i as { type?: unknown }).type !== 'hidden') : [];
  const visible = await descriptionVisibility(d1, by, origin, written);
  const r = merged(null, incoming, merge, visible, origin);
  if (!r.ok) return fail(r.status as 400, r.code, r.params ? { params: r.params } : {});
  return r.value;
}

/** What a description write in the Workspace DO takes: the value, how it marks placeholders, and the schema version the writer read (a tab's edit; F6). */
export type DescribeInput = { description: unknown; merge: DescriptionMerge; origin: string; lang?: 'tr' | 'en'; if_schema_version?: number };

/** What it answers: the description as the writer reads it now (masked), and the schema version after the write. */
export type DescribeAnswer = { description: InlineContent[] | null; schema_version: number; changed: boolean };

const EDIT = rankOf('edit');

type DescribeRead = { kind: string; trashed_at: number | null; locked: number; template: number; under_template: number; import_run: string | null; r: number; description: string | null; schema_version: number };

/**
 * Writes database `dbId`'s description for `by` (`edit`, unlocked, live; a token or AI caller
 * never on template content), merged against the stored value it reads here, inside the Workspace
 * DO's lock: two or three D1 calls (the read, the pages it names when it names any, the guarded
 * write). The write is guarded by the stored text it merged against (`description IS ?`): a write
 * that went around the DO meanwhile refuses it (409 page_conflict) rather than drop what it added.
 */
export async function describeDatabase(d1: D1Database, by: Caller, dbId: string, input: DescribeInput): Promise<DbResult<DescribeAnswer>> {
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  const read = await d1
    .prepare(
      `SELECT p.kind, p.trashed_at, p.locked, p.template, p.under_template, p.import_run, ${rankOnPageSql('p', '?2')} AS r, d.description, d.schema_version
       FROM pages p LEFT JOIN databases d ON d.page_id = p.id WHERE p.id = ?1`,
    )
    .bind(dbId, by.id)
    .first<DescribeRead>();
  if (!read || read.r <= 0 || read.trashed_at !== null) return refuse(404, 'page_not_found');
  if (by.noTemplates && (read.template || read.under_template)) return refuse(404, 'page_not_found');
  if (read.kind !== 'database') return refuse(400, 'not_a_database');
  // A database of the open Notion import run is read-only (Plan 8 F6): 409 import_locked, before the rank the lock capped at view.
  if (isImportLocked(read)) return importLocked();
  if (read.r < EDIT) return refuse(403, 'forbidden');
  if (read.locked) return refuse(409, 'page_locked');
  if (input.if_schema_version !== undefined && input.if_schema_version !== read.schema_version) {
    return refuse(409, 'schema_conflict');
  }
  const stored = parseDescription(read.description);
  const lang = input.lang ?? 'tr';
  const written = Array.isArray(input.description) ? (input.description as RichInline[]).filter((i) => (i as { type?: unknown }).type !== 'hidden') : [];
  const visible = await descriptionVisibility(d1, by, input.origin, stored, written);
  const r = merged(stored, input.description, input.merge, visible, input.origin);
  if (!r.ok) return r;
  const text = r.value;
  if (text === (read.description ?? null)) {
    return ok({ description: maskedDescription(stored, visible, input.origin, lang), schema_version: read.schema_version, changed: false });
  }
  const now = Date.now();
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`;
  const wrote = `EXISTS (SELECT 1 FROM databases w WHERE w.page_id = ?1 AND w.description IS ?3 AND w.schema_version = ?5)`;
  const res = await d1.batch([
    d1.prepare(`UPDATE databases SET description = ?3, schema_version = schema_version + 1 WHERE page_id = ?1 AND description IS ?4 AND ${guard}`)
      .bind(dbId, by.id, text, read.description),
    d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'update' AS kind, p.acl_id, ?2 AS actor_id, ?4 AS at FROM pages p WHERE p.id = ?1 AND ${wrote}`, by))
      .bind(dbId, by.id, text, now, read.schema_version + 1),
    d1.prepare(`UPDATE pages SET edited_by = ?2, edited_at = ?4 WHERE id = ?1 AND ${wrote}`).bind(dbId, by.id, text, now, read.schema_version + 1),
    bumpSeqUnlessRow(d1, dbId),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  const after = parseDescription(text);
  return ok({ description: maskedDescription(after, visible, input.origin, lang), schema_version: read.schema_version + 1, changed: true });
}
