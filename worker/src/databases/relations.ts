import type { PropertyDef, Schema } from '@ernation/shared';

// Two-way relations (spec §4: "İlişki değişikliği her iki taraftaki props'u aynı işlemde
// günceller"). A write to one side of a two-way pair adds or removes the written row in the
// partner property of every target it gained or lost, in the same D1 batch, whatever the writer's
// level on those rows (a mirror, as in Notion).

/** A row's stored values as the write sees them (staged ones first), with its database's schema; `template`: a database template (F10). */
export type RowLookup = (id: string) => { db: string; schema: Schema; values: Record<string, unknown>; template?: boolean } | null;

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** `values` with `prop` set to `list`, the key gone when the list is empty. */
function withList(values: Record<string, unknown>, prop: string, list: string[]): Record<string, unknown> {
  const out = { ...values };
  if (list.length > 0) out[prop] = list;
  else delete out[prop];
  return out;
}

/**
 * The partner-side writes of row `rowId` changing relation `prop` from `before` to `after`:
 * row id → that row's new values. Each target gained lists `rowId` in the partner property (a
 * partner with `limit: 1` replaces its old value, and the row it pointed at loses the target);
 * each target lost no longer lists it. A self relation that is its own partner mirrors in the
 * same property; with a separate partner a link to the row itself lists it on both sides (P7-R92).
 * Targets that are not live (`get` gives null) and templates are skipped.
 */
export function mirror(rowId: string, before: string[], after: string[], prop: PropertyDef, get: RowLookup): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (prop.type !== 'relation' || prop.config.partner === null) return out;
  const partnerId = prop.config.partner;
  // A template is never a partner (Plan 6 Task 8, F10): its relation presets name rows, no row lists it back.
  const read = (id: string) => {
    const known = out.get(id);
    const at = get(id);
    return at && !at.template ? { ...at, values: known ?? at.values } : null;
  };
  const was = new Set(before);
  const now = new Set(after);
  // A row linked to itself (P7-R92 F1): a self-partner already lists it in the same property, and a
  // sub-item is never its own parent; a separate partner of the same database lists the row too,
  // so the pair stays one set of links seen from both ends.
  const own = get(rowId);
  const sub = own?.schema.sub_items;
  const selfLinks = partnerId !== prop.id && !!own && own.db === prop.config.target && !(sub && (sub.parent === prop.id || sub.children === prop.id));
  const skip = (t: string) => t === rowId && !selfLinks;
  for (const t of before) {
    if (now.has(t) || skip(t)) continue;
    const at = read(t);
    if (!at) continue;
    // Only a list that held the row changes (an asymmetric pair is left as it is, P4-R60 M1).
    const list = ids(at.values[partnerId]);
    if (list.includes(rowId)) out.set(t, withList(at.values, partnerId, list.filter((x) => x !== rowId)));
  }
  for (const t of after) {
    if (was.has(t) || skip(t)) continue;
    const at = read(t);
    if (!at) continue;
    const partner = at.schema.properties.find((p) => p.id === partnerId);
    if (partner?.type !== 'relation') continue;
    const list = ids(at.values[partnerId]);
    if (partner.config.limit === 1) {
      // The target can point at one row only: the row it pointed at before loses it.
      for (const old of list) {
        if (old === rowId) continue;
        const o = read(old);
        const held = o ? ids(o.values[prop.id]) : [];
        if (o && held.includes(t)) out.set(old, withList(o.values, prop.id, held.filter((x) => x !== t)));
      }
      if (list.length !== 1 || list[0] !== rowId) out.set(t, withList(at.values, partnerId, [rowId]));
    } else if (!list.includes(rowId)) {
      out.set(t, withList(at.values, partnerId, [...list, rowId]));
    }
  }
  return out;
}
