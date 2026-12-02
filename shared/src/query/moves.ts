// Row moves (Plan 5 Task 2, F23): a card dragged on a board, a row dragged in a grouped table. A
// move places the row after another in database order and, across groups, changes the grouped
// property so that the row lands in the target group. Which group properties a move can write and
// how is decided here; the Workspace DO writes the value through its normal value path.
import { STATUS_GROUPS, type PropertyDef, type StatusGroupId } from '../database';
import type { GroupBy } from './types';

/**
 * One row's move: where it goes in database order, and from group `from` into `to` of the
 * (sub-)grouped property ('' / null: the empty group). Its place (P5-R81), at most one of:
 * - `after`: right after that row; `null` first of the database;
 * - `before`: right before that row (a "first in this group" drop names the first row the client
 *   shows in that group: the server never works out which rows are in a group);
 * - neither: the row keeps its place (a drop into an empty group changes only the value).
 * An anchor is a live row of the database the writer can see; any other is refused like one that
 * does not exist.
 */
export type RowMove = {
  id: string;
  after?: string | null;
  before?: string;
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
