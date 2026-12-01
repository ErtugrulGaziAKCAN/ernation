// Row moves (Plan 5 Task 2, F23): a card dragged on a board, a row dragged in a grouped table. A
// move places the row after another in database order and, across groups, changes the grouped
// property so that the row lands in the target group. Which group properties a move can write and
// how is decided here; the Workspace DO writes the value through its normal value path.
import { STATUS_GROUPS, type PropertyDef, type StatusGroupId } from '../database';
import type { GroupBy } from './types';

/**
 * One row's move: after row `after`, and from group `from` into `to` of the (sub-)grouped property
 * ('' / null: the empty group). `after: null` places the row first: of the database without a
 * group change, else first of group `to` (and of sub-group `to`) in database order, so a "first in
 * this group" drop leaves every other row where it was (P5-R76; `firstOfGroups`).
 */
export type RowMove = {
  id: string;
  after: string | null;
  group?: { property: string; from: string | null; to: string | null };
  sub_group?: { property: string; from: string | null; to: string | null };
};

/** Rows one move call may move. */
export const MAX_MOVES = 50;

/** The prefix of a status group's key in a move (`group:complete`): the board is grouped `by: 'group'`. */
export const STATUS_GROUP_PREFIX = 'group:';

export type GroupChange = { ok: true; value: unknown } | { ok: false; code: 'group_not_writable' };

const NOT_WRITABLE: GroupChange = { ok: false, code: 'group_not_writable' };
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * The value of `prop` that puts a row whose value is `value` into group `to` instead of `from`
 * (keys as the query's groups give them; null or '' is the empty group):
 * - select, status by option: the option `to` (the empty group clears it);
 * - status grouped `by: 'group'` (`to` = `group:<id>`): the row keeps its option when it is already
 *   in that group, else that group's first option (Notion);
 * - multi_select, people, relation: `from` removed, `to` added, the other values kept;
 * - checkbox: `to === 'true'`;
 * - anything else (dates, numbers, text, formulas, times and authors) cannot be written by a move:
 *   `group_not_writable`.
 * A move within its own group (`from` = `to`) leaves the value as it is, whatever the type: no
 * rewrite, so no edit stamp and no relation mirror (P5-R49 M2). Whether the new value is allowed
 * (an option, a person, a page the writer may name) is the value path's check.
 */
export function groupChange(prop: PropertyDef, by: GroupBy['by'], value: unknown, from: string | null, to: string | null): GroupChange {
  const target = to === '' ? null : to;
  const source = from === '' ? null : from;
  if (source === target) return { ok: true, value };
  switch (prop.type) {
    case 'select':
      return { ok: true, value: target };
    case 'status': {
      if (by !== 'group' && !(target ?? '').startsWith(STATUS_GROUP_PREFIX)) return { ok: true, value: target };
      if (target === null) return { ok: true, value: null };
      const id = target.slice(STATUS_GROUP_PREFIX.length) as StatusGroupId;
      if (!target.startsWith(STATUS_GROUP_PREFIX) || !STATUS_GROUPS.includes(id)) return NOT_WRITABLE;
      const group = prop.config.groups.find((g) => g.id === id);
      if (typeof value === 'string' && group?.option_ids.includes(value)) return { ok: true, value };
      const first = group?.option_ids.find((o) => prop.config.options.some((x) => x.id === o));
      return first === undefined ? NOT_WRITABLE : { ok: true, value: first };
    }
    case 'multi_select':
    case 'people':
    case 'relation': {
      const out = list(value).filter((x) => x !== source);
      if (target !== null && !out.includes(target)) out.push(target);
      return { ok: true, value: out };
    }
    case 'checkbox':
      return { ok: true, value: target === 'true' };
    default:
      return NOT_WRITABLE;
  }
}

/**
 * Whether a row whose `prop` value is `value` is in group `key` ('' / null: the empty group), for
 * the properties a move can write (keys as `groupChange` takes them: an option id, `group:<id>` for
 * a status grouped by its groups, a person or page id, 'true'/'false'); null when this property's
 * groups cannot be told from its value here (dates, numbers, text, formulas: the query's grouper
 * decides those, with the reader's zone and names).
 */
export function inGroup(prop: PropertyDef, by: GroupBy['by'], value: unknown, key: string | null): boolean | null {
  const target = key === '' ? null : key;
  switch (prop.type) {
    case 'select':
    case 'status': {
      const v = typeof value === 'string' && value !== '' ? value : null;
      if (prop.type === 'status' && (by === 'group' || (target ?? '').startsWith(STATUS_GROUP_PREFIX))) {
        if (target === null) return v === null;
        const id = target.slice(STATUS_GROUP_PREFIX.length);
        return v !== null && (prop.config.groups.find((g) => g.id === id)?.option_ids.includes(v) ?? false);
      }
      return v === target;
    }
    case 'multi_select':
    case 'people':
    case 'relation': {
      const ids = list(value);
      return target === null ? ids.length === 0 : ids.includes(target);
    }
    case 'checkbox':
      return String(value === true) === (target ?? 'false');
    default:
      return null;
  }
}

/**
 * The rows a move's `after: null` must come before (P5-R76): of `candidates` (in any order), those
 * in every target group of the move, by `valueOf` and `inGroup`; null when a target's membership
 * cannot be told here (the move then goes first of the database, as before).
 */
export function firstOfGroups<R>(
  targets: readonly { prop: PropertyDef; to: string | null }[],
  candidates: readonly R[],
  valueOf: (row: R, prop: PropertyDef) => unknown,
): R[] | null {
  const out: R[] = [];
  for (const r of candidates) {
    let all = true;
    for (const t of targets) {
      const by = (t.to ?? '').startsWith(STATUS_GROUP_PREFIX) ? 'group' : undefined;
      const hit = inGroup(t.prop, by, valueOf(r, t.prop), t.to);
      if (hit === null) return null;
      if (!hit) all = false;
    }
    if (all) out.push(r);
  }
  return out;
}
