import type { FullView, PropertyDef } from '@ernation/shared';

// Which rows and columns a database's CSV export writes (Plan 6 Task 9).

/**
 * The rows an export may write: templates are left out (F10). Plan 6 Task 8 adds `template: true`
 * to cached template rows (and runQuery leaves them out too); until then no row carries the flag
 * and this keeps every row.
 */
export function exportable<R extends object>(rows: R[]): R[] {
  return rows.filter((r) => (r as { template?: unknown }).template !== true);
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
