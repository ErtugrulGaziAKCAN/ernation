import { INACCESSIBLE_PAGE, isObj, type FullView, type InlineContent, type PropertyDef } from '@ernation/shared';
import { myAclsSql } from '../acl/acl';
import { isRow } from '../databases/cache';
import { exportRankSql, notTemplateSql } from './export';

// Which rows and columns a database's CSV export writes (Plan 6 Task 9).

/** The rows an export may write: no template (F10; runQuery leaves them out already, this keeps it so). */
export function exportable<R extends { template?: true }>(rows: R[]): R[] {
  return rows.filter(isRow);
}

/** "Erişilemeyen sayfa" in the export's language (the DO writes CSV cells itself): the shared label (Plan 7 Task 2). */
export const INACCESSIBLE = INACCESSIBLE_PAGE;

/** The ids of the pages a rich text value mentions. */
export function pageMentions(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return (v as InlineContent[]).flatMap((i) => (isObj(i) && i.type === 'mention' && i.props?.kind === 'page' && typeof i.props.id === 'string' ? [i.props.id] : []));
}

/** A rich text cell as plain text, a mentioned page the reader cannot see as `inaccessible` (F1, review M9). */
export function richText(v: unknown, visible: (id: string) => boolean, inaccessible: string): string {
  if (!Array.isArray(v)) return '';
  let out = '';
  for (const raw of v as InlineContent[]) {
    if (!isObj(raw)) continue;
    if (raw.type === 'text' && typeof raw.text === 'string') out += raw.text;
    else if (raw.type === 'link' && Array.isArray(raw.content)) out += raw.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
    else if (raw.type === 'mention' && isObj(raw.props)) {
      if (raw.props.kind === 'page') out += visible(raw.props.id) ? raw.props.label : inaccessible;
      else if (typeof raw.props.label === 'string') out += raw.props.label;
    } else if (raw.type === 'inlineEquation' && isObj(raw.props) && typeof raw.props.latex === 'string') out += raw.props.latex;
  }
  return out;
}

/**
 * SQL true when page `p`'s body holds something: text, or a block other than one empty paragraph
 * (an image, a bookmark, a database…; review M8). The rule a row gets its own file by, in Plan 6's
 * export and the whole-workspace export (Plan 9 Task 7, review F7).
 */
export const hasBodySql = (p: string) => `(COALESCE(${p}.content_text, '') <> '' OR (json_valid(${p}.content_json) AND (json_array_length(${p}.content_json) > 1
        OR ${p}.content_json ->> '$[0].type' <> 'paragraph' OR json_array_length(${p}.content_json, '$[0].children') > 0)))`;

/**
 * Per row of ?1 (a JSON array of row ids) for user ?2: `has_body`, its body holds something (text,
 * or a block other than one empty paragraph: an image, a bookmark, a database…; review M8), and
 * `has_pages`, a live page they can see (a guest: with full access) is right under it, no template
 * content. The export plans the pages under rows only from these rows (review I2).
 */
export function rowFlagsSql(role: string): string {
  return `WITH vis AS MATERIALIZED (${myAclsSql('?2')})
    SELECT p.id,
      ${hasBodySql('p')} AS has_body,
      EXISTS (SELECT 1 FROM pages c WHERE c.parent_id = p.id AND +c.parent_kind = 'page' AND +c.trashed_at IS NULL AND ${notTemplateSql('c')}
        AND ((+c.acl_id = p.acl_id AND +p.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${exportRankSql(role)}))
          OR +c.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${exportRankSql(role)}))) AS has_pages
    FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value`;
}

/**
 * The properties a view shows, in its order (the table's `viewProperties`: the title always, then
 * the view's `order`, the rest after it, none of `hidden`); without a view every property in schema
 * order.
 */
export function shownProperties(properties: PropertyDef[], view: Pick<FullView, 'order' | 'hidden'> | null): PropertyDef[] {
  if (!view) return properties;
  const byId = new Map(properties.map((p) => [p.id, p]));
  const ordered = [...view.order.flatMap((id) => byId.get(id) ?? []), ...properties.filter((p) => !view.order.includes(p.id))];
  const off = new Set(view.hidden);
  return [...new Set(ordered)].filter((p) => p.type === 'title' || !off.has(p.id));
}
