// View operations (PATCH /api/databases/:id/views, PATCH /api/linked-views/:id): up to 20 changes
// of one view set, applied in order, all or none.
import { isObj } from '../database/schema';
import type { Schema } from '../database/types';
import { defaultGroupSettings, defaultView } from './defaults';
import { MAX_VIEW_OPS, MAX_VIEWS, MAX_VIEWS_BYTES, VIEW_TYPES, type FullView, type ViewOp, type ViewRefusal } from './types';
import { keepUnseen } from './hidden-ids';
import { normalizeView, type FormulaTypes } from './validate';

const groupProperty = (g: unknown) => (isObj(g) ? g.property : undefined);

export type ViewOpsResult = { ok: true; views: FullView[] } | ViewRefusal;

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100;
const isAfter = (v: unknown) => v === null || isId(v);

/** Untrusted ops → ViewOp[] (shapes only; meaning is checked against the set), or null. */
export function parseViewOps(raw: unknown): ViewOp[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_VIEW_OPS) return null;
  const out: ViewOp[] = [];
  for (const o of raw) {
    if (!isObj(o)) return null;
    switch (o.op) {
      case 'add': {
        const v = o.view;
        if (!isObj(v) || !(VIEW_TYPES as readonly unknown[]).includes(v.type) || typeof v.name !== 'string') return null;
        if (!(o.after === undefined || isAfter(o.after))) return null;
        out.push({ op: 'add', view: v as Extract<ViewOp, { op: 'add' }>['view'], ...(o.after !== undefined ? { after: o.after as string | null } : {}) });
        break;
      }
      case 'update':
        if (!isId(o.id) || !isObj(o.patch)) return null;
        out.push({ op: 'update', id: o.id, patch: o.patch as never });
        break;
      case 'duplicate':
        if (!isId(o.id) || typeof o.name !== 'string') return null;
        out.push({ op: 'duplicate', id: o.id, name: o.name });
        break;
      case 'delete':
        if (!isId(o.id)) return null;
        out.push({ op: 'delete', id: o.id });
        break;
      case 'move':
        if (!isId(o.id) || !isAfter(o.after)) return null;
        out.push({ op: 'move', id: o.id, after: o.after as string | null });
        break;
      default:
        return null;
    }
  }
  return out;
}

/** UTF-8 bytes of a view set's JSON. */
export const viewsBytes = (views: FullView[]) => new TextEncoder().encode(JSON.stringify(views)).length;

/**
 * Applies `rawOps` (untrusted: at most 20) to `views` in order. `update` replaces only the
 * top-level fields of its patch and re-validates the whole view; `add` starts from `defaultView`;
 * `duplicate` puts the copy (new id from `newId`) right after the original; `move` puts a view
 * after another (`after: null`: first). Refusals: a bad op list → invalid_request, an unknown id →
 * view_not_found, deleting the last view → last_view, more than 100 views → view_limit, a set over
 * 256 KB → views_too_large, a view that does not validate → invalid_view {field}. `unseen`: the
 * stored page ids the writer got masked as "hidden"; an `update` keeps them (`keepUnseen`, P5-R41).
 */
export function applyViewOps(
  schema: Schema,
  views: readonly FullView[],
  rawOps: unknown,
  newId: () => string,
  formulaTypes: FormulaTypes,
  unseen: ReadonlySet<string> = new Set(),
): ViewOpsResult {
  const ops = parseViewOps(rawOps);
  if (!ops) return { ok: false, code: 'invalid_request' };
  const list = [...views];
  const at = (id: string) => list.findIndex((v) => v.id === id);
  /** Where a view goes after `after` (undefined: the end; null: first); -1 for an unknown id. */
  const slot = (after: string | null | undefined) => (after === undefined ? list.length : after === null ? 0 : at(after) < 0 ? -1 : at(after) + 1);
  for (const op of ops) {
    if (op.op === 'add') {
      const { id: _id, ...given } = op.view as Partial<FullView>;
      const base = defaultView(op.view.type, schema, { id: newId(), name: op.view.name });
      const r = normalizeView(schema, { ...base, ...given, id: base.id }, formulaTypes);
      if (!r.ok) return r;
      const i = slot(op.after);
      if (i < 0) return { ok: false, code: 'view_not_found' };
      list.splice(i, 0, r.view);
      continue;
    }
    const i = at(op.id);
    if (i < 0) return { ok: false, code: 'view_not_found' };
    switch (op.op) {
      case 'update': {
        const { id: _id, ...patch } = op.patch as Partial<FullView>;
        // A new group property starts with fresh group settings: the old keys never carry over (P5-R43).
        for (const [g, gs] of [['group_by', 'group_settings'], ['sub_group_by', 'sub_group_settings']] as const) {
          if (g in patch && !(gs in patch) && groupProperty(patch[g]) !== groupProperty(list[i]![g])) patch[gs] = defaultGroupSettings();
        }
        const kept = keepUnseen(list[i]!, patch as Record<string, unknown>, unseen);
        const r = normalizeView(schema, { ...list[i]!, ...kept, id: op.id }, formulaTypes);
        if (!r.ok) return r;
        list[i] = r.view;
        break;
      }
      case 'duplicate': {
        const r = normalizeView(schema, { ...structuredClone(list[i]!), id: newId(), name: op.name }, formulaTypes);
        if (!r.ok) return r;
        list.splice(i + 1, 0, r.view);
        break;
      }
      case 'delete':
        if (list.length === 1) return { ok: false, code: 'last_view' };
        list.splice(i, 1);
        break;
      case 'move': {
        if (op.after === op.id) break;
        const [moved] = list.splice(i, 1);
        const j = slot(op.after);
        if (j < 0) return { ok: false, code: 'view_not_found' };
        list.splice(j, 0, moved!);
        break;
      }
    }
  }
  if (list.length > MAX_VIEWS) return { ok: false, code: 'view_limit', params: { max: MAX_VIEWS } };
  if (viewsBytes(list) > MAX_VIEWS_BYTES) return { ok: false, code: 'views_too_large' };
  return { ok: true, views: list };
}
