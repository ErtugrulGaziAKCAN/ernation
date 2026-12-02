// Row values and row metadata. Values are read with the shared read-side mapper (F33) and then
// carry ErNation's ids: options through the option map (F2), people through the people map,
// relations only to pages in the extract, Notion-hosted files as `ernfile:<sourceKey>` until the
// load swaps in the uploaded file. Computed values and page columns are not written: ErNation
// derives them (the extract keeps Notion's for verify).
import { createHash } from 'node:crypto';
import { fromNotionPageValue, READ_ONLY_TYPES, type ReadFile, type Schema } from '@ernation/shared';
import { personOf, TransformError, type NotionPage, type TransformCtx } from './context';
import { mapOptionId } from './options';

/** The key a downloaded file is filed under: sha256 of its URL without the query (Task 7's files index). */
export const sourceKey = (url: string): string => createHash('sha256').update(url.split('?')[0]!).digest('hex');

const optionOf = (ctx: TransformCtx, id: string) => ctx.options.get(id) ?? mapOptionId(id);

/**
 * A row's property values, keyed by property id, for the properties `schema` keeps: `title` holds
 * the row title (the page's title column); an empty value is left out. `items`: property id → its
 * property items (a list Notion cut at 25). A relation id outside the extract is dropped and
 * reported `relation:target_missing`; a text over ErNation's limit is left out and reported
 * `text:too_long` (preflight counts them first).
 */
export function transformValues(row: NotionPage, schema: Schema, ctx: TransformCtx, items: Record<string, object[]> = {}): Record<string, unknown> {
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  const out: Record<string, unknown> = {};
  for (const raw of Object.values(row.properties)) {
    const prop = props.get(raw.id);
    if (!prop || READ_ONLY_TYPES.has(prop.type)) continue;
    const r = fromNotionPageValue(raw, items[raw.id], { tz: ctx.tz });
    if (!r.ok) {
      if (r.code === 'text_too_long') {
        ctx.report.add({ kind: 'dropped', object: row.id, what: 'text:too_long', detail: prop.id });
        continue;
      }
      throw new TransformError('value_unreadable', row.id, `${prop.id}:${r.code}`);
    }
    const v = r.value;
    if (v === null && prop.type !== 'title') continue;
    switch (prop.type) {
      case 'select':
      case 'status':
        out[prop.id] = optionOf(ctx, v as string);
        break;
      case 'multi_select':
        out[prop.id] = (v as string[]).map((id) => optionOf(ctx, id));
        break;
      case 'people':
        out[prop.id] = (v as string[]).map((id) => personOf(ctx, id, row.id));
        break;
      case 'relation': {
        const kept = (v as string[]).filter((id) => {
          if (ctx.migrated.has(id)) return true;
          ctx.report.add({ kind: 'dropped', object: row.id, what: 'relation:target_missing', detail: `${prop.id}→${id}` });
          return false;
        });
        if (kept.length > 0) out[prop.id] = kept;
        break;
      }
      case 'files':
        out[prop.id] = (v as ReadFile[]).map((f) => ({ name: f.name.trim() || 'dosya', url: f.hosted ? `ernfile:${sourceKey(f.url)}` : f.url }));
        break;
      default:
        out[prop.id] = v;
    }
  }
  return out;
}

export type RowMeta = { created_by: string; created_at: number; edited_by: string; edited_at: number; locked: boolean; unique_num: number | null };

function ms(s: string, object: string): number {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new TransformError('time_unreadable', object, s);
  return t;
}

/**
 * A row's import metadata: times in ms, authors through `ctx.people` (bots and people who left
 * map to their placeholders), `unique_num` from the row's unique id (F11), `locked` from
 * `is_locked`, else false with one `lock:unknown` report per database.
 */
export function rowMeta(page: NotionPage, ctx: TransformCtx): RowMeta {
  const uid = Object.values(page.properties).find((p) => p.type === 'unique_id');
  const num = uid ? fromNotionPageValue(uid) : null;
  let locked = false;
  if (typeof page.is_locked === 'boolean') locked = page.is_locked;
  else {
    const ds = typeof page.parent.data_source_id === 'string' ? ctx.dataSources.get(page.parent.data_source_id) : undefined;
    const db = ds?.databaseId ?? (typeof page.parent.database_id === 'string' ? page.parent.database_id : page.id);
    ctx.report.add({ kind: 'unsupported', object: db, what: 'lock:unknown' });
  }
  return {
    created_by: personOf(ctx, page.created_by.id, page.id),
    created_at: ms(page.created_time, page.id),
    edited_by: personOf(ctx, page.last_edited_by.id, page.id),
    edited_at: ms(page.last_edited_time, page.id),
    locked,
    unique_num: num?.ok && typeof num.value === 'number' ? num.value : null,
  };
}
