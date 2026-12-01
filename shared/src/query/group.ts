// Groups: each row's group keys for a GroupBy, and the ordered list of groups. select, status and
// multi_select list every option (count 0 included) in option order; status `by: 'group'` the
// three groups; checkbox both values; date `relative` its seven buckets. Other groups exist only
// when a row falls in them. multi_select, people and relation put a row in each of its values'
// groups. The "empty" group (key '') comes last and only when it has rows.
import { isObj } from '../database/schema';
import { STATUS_GROUPS, type PropertyDef, type StatusConfig } from '../database';
import { dayKey, dayOfWall, monthKey, weekStartOf, ymdOf } from '../database/dates';
import { cellOf, rollupKind, type Cell } from './filter';
import { collatorFor, optionOrder } from './sort';
import { MAX_RANGE_BUCKETS, type Group, type GroupBy, type NumberRange, type QueryCtx, type QueryRow } from './types';

export class GroupInvalid {
  constructor(readonly property?: string) {}
}

type Mode = 'option' | 'group' | 'exact' | 'alphabet' | 'relative' | 'day' | 'week' | 'month' | 'year' | 'range' | 'value';
const TEXT_MODES = ['exact', 'alphabet'] as const;
const DATE_MODES = ['relative', 'day', 'week', 'month', 'year'] as const;
const DEFAULT_RANGE: NumberRange = { start: 0, end: 1000, step: 100 };

function isRange(by: unknown): by is NumberRange {
  if (!isObj(by)) return false;
  const { start, end, step } = by;
  if (typeof start !== 'number' || typeof end !== 'number' || typeof step !== 'number') return false;
  if (![start, end, step].every(Number.isFinite) || step <= 0 || end <= start) return false;
  return (end - start) / step <= MAX_RANGE_BUCKETS;
}

/** The `by` values a property takes (undefined is always allowed: the first is the default). */
function modesOf(prop: PropertyDef): readonly string[] | 'range' | 'formula' | null {
  switch (prop.type) {
    case 'select':
    case 'multi_select':
      return ['option'];
    case 'status':
      return ['option', 'group'];
    case 'title':
    case 'rich_text':
    case 'url':
    case 'email':
    case 'phone':
    case 'place':
      return TEXT_MODES;
    case 'number':
    case 'unique_id':
      return 'range';
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return DATE_MODES;
    case 'checkbox':
    case 'people':
    case 'relation':
    case 'created_by':
    case 'last_edited_by':
      return [];
    case 'formula':
      return 'formula';
    case 'rollup': {
      const kind = rollupKind(prop);
      return kind === 'number' ? 'range' : kind === 'date' ? DATE_MODES : null;
    }
    case 'files':
      return null;
  }
}

/** Checks one untrusted GroupBy. Throws GroupInvalid. */
export function checkGroupBy(props: ReadonlyMap<string, PropertyDef>, raw: unknown): GroupBy {
  if (!isObj(raw) || typeof raw.property !== 'string') throw new GroupInvalid();
  const id = raw.property;
  const prop = props.get(id);
  const modes = prop ? modesOf(prop) : null;
  if (!prop || modes === null) throw new GroupInvalid(id);
  const by = raw.by;
  if (by === undefined) return { property: id };
  const fits =
    modes === 'range' ? isRange(by)
    : modes === 'formula' ? isRange(by) || ([...TEXT_MODES, ...DATE_MODES] as readonly unknown[]).includes(by)
    : modes.includes(by as string);
  if (!fits) throw new GroupInvalid(id);
  return { property: id, by: isRange(by) ? { start: by.start, end: by.end, step: by.step } : (by as GroupBy['by']) };
}

/** A group a row falls in; `rank` then `label` (collation) then `key` order the groups. */
type Slot = { key: string; value: unknown; rank: number; label?: string };

const EMPTY_SLOT: Slot = { key: '', value: null, rank: Infinity };
const RELATIVE = ['today', 'yesterday', 'past_7_days', 'past_30_days', 'tomorrow', 'next_7_days', 'next_30_days'] as const;

/** The first letter of a text, upper-cased; outside Turkish's own letters, without accents (en: all accents). */
function initial(text: string, locale: 'tr' | 'en'): string {
  const first = Array.from(text.trim().normalize('NFC'))[0] ?? '';
  const upper = first.toLocaleUpperCase(locale === 'tr' ? 'tr-TR' : 'en-US');
  if (locale === 'tr' && 'ÇĞİÖŞÜ'.includes(upper)) return upper;
  return upper.normalize('NFD').replace(/\p{M}/gu, '') || upper;
}

type Grouper = { seeds: Slot[]; slotsOf(row: QueryRow): Slot[] };

/** How rows of `prop` are grouped by `by`; today's day number drives the relative buckets. */
export function grouper(prop: PropertyDef, by: GroupBy['by'], ctx: QueryCtx, today: number): Grouper {
  const options = optionOrder(prop);
  const optionSlot = (id: string): Slot => {
    const rank = options.get(id);
    return rank === undefined ? EMPTY_SLOT : { key: id, value: id, rank };
  };

  const numberSlot = (n: number, r: NumberRange): Slot => {
    if (n < r.start) return { key: 'below', value: { start: null, end: r.start }, rank: -1 };
    if (n >= r.end) return { key: 'above', value: { start: r.end, end: null }, rank: Number.MAX_SAFE_INTEGER };
    // Bucket edges rounded to 12 significant digits, and the index corrected against them: with
    // step 0.1, (0.3 - 0) / 0.1 is 2.9999999999999996, yet 0.3 belongs to [0.3, 0.4).
    const edge = (i: number) => Number((r.start + i * r.step).toPrecision(12));
    let i = Math.floor((n - r.start) / r.step);
    if (n >= edge(i + 1)) i++;
    else if (n < edge(i)) i--;
    const lo = edge(i);
    return { key: String(lo), value: { start: lo, end: Math.min(edge(i + 1), r.end) }, rank: i };
  };

  const dateSlot = (wall: number, mode: string): Slot => {
    const d = dayOfWall(wall);
    const { y, m } = ymdOf(d);
    switch (mode) {
      case 'day': return { key: dayKey(d), value: dayKey(d), rank: d };
      case 'week': {
        const w = weekStartOf(d, ctx.week_start);
        return { key: dayKey(w), value: dayKey(w), rank: w };
      }
      case 'month': return { key: monthKey(d), value: monthKey(d), rank: y * 12 + m };
      case 'year': return { key: String(y), value: String(y), rank: y };
      default: {
        const diff = d - today;
        const bucket =
          diff === 0 ? 'today' : diff === -1 ? 'yesterday' : diff === 1 ? 'tomorrow'
          : diff < 0 && diff >= -7 ? 'past_7_days' : diff < 0 && diff >= -30 ? 'past_30_days'
          : diff > 0 && diff <= 7 ? 'next_7_days' : diff > 0 && diff <= 30 ? 'next_30_days' : null;
        if (bucket) return { key: bucket, value: bucket, rank: RELATIVE.indexOf(bucket) };
        return { key: monthKey(d), value: monthKey(d), rank: RELATIVE.length + y * 12 + m };
      }
    }
  };

  const named = (id: string, of: 'person' | 'page'): Slot[] => {
    // A page the viewer cannot see is no group: its id never reaches the result.
    if (of === 'page' && !ctx.titles.has(id)) return [];
    const label = of === 'person' ? ctx.users.get(id)?.name ?? '' : ctx.titles.get(id)!;
    // Unknown people and untitled pages after the named ones.
    return [{ key: id, value: id, rank: label ? 0 : 1, label }];
  };

  const statusGroups = prop.type === 'status' ? (prop.config as StatusConfig).groups : [];
  const groupOfOption = new Map(statusGroups.flatMap((g) => g.option_ids.map((o) => [o, g.id] as const)));

  /** The groups a cell falls in; a formula's `by` applies when it fits the row's result type, else that type's default. */
  const slotsOfCell = (c: Cell): Slot[] => {
    switch (c.k) {
      case 'empty':
        return [EMPTY_SLOT];
      case 'option': {
        if (prop.type === 'status' && by === 'group') {
          const g = groupOfOption.get(c.v);
          return g ? [{ key: g, value: g, rank: STATUS_GROUPS.indexOf(g) }] : [EMPTY_SLOT];
        }
        return [optionSlot(c.v)];
      }
      case 'ids': {
        const of = c.of;
        const slots = of === 'option' ? c.v.map(optionSlot).filter((s) => s !== EMPTY_SLOT) : [...new Set(c.v)].flatMap((id) => named(id, of));
        return slots.length > 0 ? slots : [EMPTY_SLOT];
      }
      case 'bool':
        return [{ key: String(c.v), value: c.v, rank: c.v ? 1 : 0 }];
      case 'number':
        return [numberSlot(c.v, isRange(by) ? by : DEFAULT_RANGE)];
      case 'date':
        return [dateSlot(c.start, typeof by === 'string' && (DATE_MODES as readonly string[]).includes(by) ? by : 'relative')];
      case 'text': {
        // Whitespace-only text shows as empty, so it groups with the empty rows (last).
        if (c.v.trim() === '') return [EMPTY_SLOT];
        if (by === 'alphabet') {
          const letter = initial(c.v, ctx.locale);
          return [{ key: letter, value: letter, rank: 0, label: letter }];
        }
        return [{ key: c.v, value: c.v, rank: 0, label: c.v }];
      }
      case 'list': {
        const slots = c.v.flatMap((x) => (x.k === 'empty' || x.k === 'list' ? [] : slotsOfCell(x)));
        const seen = new Set<string>();
        const unique = slots.filter((s) => !seen.has(s.key) && seen.add(s.key));
        return unique.length > 0 ? unique : [EMPTY_SLOT];
      }
      default:
        return [EMPTY_SLOT];
    }
  };

  const seeds: Slot[] = [];
  if (prop.type === 'status' && by === 'group') {
    STATUS_GROUPS.forEach((g, rank) => seeds.push({ key: g, value: g, rank }));
  } else if (prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select') {
    for (const id of options.keys()) seeds.push(optionSlot(id));
  } else if (prop.type === 'checkbox') {
    seeds.push({ key: 'false', value: false, rank: 0 }, { key: 'true', value: true, rank: 1 });
  } else if (modesOf(prop) === DATE_MODES && (by === undefined || by === 'relative')) {
    RELATIVE.forEach((b, rank) => seeds.push({ key: b, value: b, rank }));
  }

  return { seeds, slotsOf: (row) => slotsOfCell(cellOf(prop, row, ctx.tz)) };
}

export type GroupLayout = { groups: Group[]; index: Map<string, number> };

/** Orders the groups seen (seeds first registered) and counts `counted` slots. */
export function layoutGroups(seeds: Slot[], seen: Slot[][], counted: boolean[], locale: 'tr' | 'en'): GroupLayout {
  const all = new Map<string, Slot & { count: number }>();
  for (const s of seeds) if (!all.has(s.key)) all.set(s.key, { ...s, count: 0 });
  seen.forEach((slots, i) => {
    for (const s of slots) {
      let g = all.get(s.key);
      if (!g) all.set(s.key, (g = { ...s, count: 0 }));
      if (counted[i]) g.count++;
    }
  });
  // Seeds never hold the empty group: it shows only when a row is in it.
  const collator = collatorFor(locale);
  const ordered = [...all.values()].sort(
    (a, b) => a.rank - b.rank || (a.label !== undefined && b.label !== undefined ? collator.compare(a.label, b.label) : 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return {
    groups: ordered.map((g) => ({ key: g.key, value: g.value, count: g.count })),
    index: new Map(ordered.map((g, i) => [g.key, i])),
  };
}

export type { Slot };
