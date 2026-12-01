// Result types of formulas and rollups (P4-R28): which rollup functions apply to a target
// property and what type each one gives. Task 2's type checker and Task 4's rollup() read these.
import type { PropertyDef, PropertyType, RollupFunction } from './types';

/**
 * The type of a formula or rollup result. `{ page: db }` is a row of that database; `'groups'` is
 * the result of the per-group rollups, which formulas can only pass to `empty()` and `format()`.
 */
export type FType = 'number' | 'text' | 'boolean' | 'date' | 'person' | 'groups' | 'empty' | 'any' | { page: string } | { list: FType };

const GENERIC: readonly RollupFunction[] = [
  'show_original', 'show_unique', 'count', 'count_values', 'unique', 'empty', 'not_empty', 'percent_empty', 'percent_not_empty',
];
const NUMERIC: readonly RollupFunction[] = [...GENERIC, 'sum', 'average', 'median', 'min', 'max', 'range'];
const DATES: readonly RollupFunction[] = [...GENERIC, 'earliest_date', 'latest_date', 'date_range'];
const CHECKS: readonly RollupFunction[] = [...GENERIC, 'checked', 'unchecked', 'percent_checked', 'percent_unchecked'];
const STATUS: readonly RollupFunction[] = [...GENERIC, 'count_per_group', 'percent_per_group'];
// A formula target can be any of the rows its result type maps to (number, text, boolean, date).
const FORMULA: readonly RollupFunction[] = [...new Set([...NUMERIC, ...DATES, ...CHECKS])];

/** Which functions apply to a target property of each type; a rollup cannot target a rollup. */
export const ROLLUP_FUNCTIONS_BY_TYPE: Readonly<Record<PropertyType, readonly RollupFunction[]>> = {
  title: GENERIC,
  rich_text: GENERIC,
  number: NUMERIC,
  select: GENERIC,
  multi_select: GENERIC,
  status: STATUS,
  date: DATES,
  people: GENERIC,
  files: GENERIC,
  checkbox: CHECKS,
  url: GENERIC,
  email: GENERIC,
  phone: GENERIC,
  relation: GENERIC,
  rollup: [],
  formula: FORMULA,
  unique_id: NUMERIC,
  created_time: DATES,
  created_by: GENERIC,
  last_edited_time: DATES,
  last_edited_by: GENERIC,
  place: GENERIC,
};

/** The functions that apply to a formula whose result has type `t` (its row: number, rich_text, checkbox, date). */
function formulaFunctions(t: FType): readonly RollupFunction[] {
  switch (t) {
    case 'number': return NUMERIC;
    case 'text': return GENERIC;
    case 'boolean': return CHECKS;
    case 'date': return DATES;
    case 'any': return FORMULA;
    default: return GENERIC;
  }
}

/** Rollup functions whose result is no number: a list, a date or per-group counts. */
const NOT_NUMBER: ReadonlySet<RollupFunction> = new Set(['show_original', 'show_unique', 'earliest_date', 'latest_date', 'count_per_group', 'percent_per_group']);

/** A rollup property whose result is a number (by its own function, whatever it reads). */
export const isNumberRollup = (p: PropertyDef): boolean => p.type === 'rollup' && !NOT_NUMBER.has(p.config.function);

/**
 * The result type of `fn` over `target`, whose own formula type is `targetType` (as Task 2's
 * `propType` gives it); null when `fn` does not apply to `target`.
 */
export function rollupResultType(fn: RollupFunction, target: PropertyDef, targetType: FType): FType | null {
  const allowed = target.type === 'formula' ? formulaFunctions(targetType) : ROLLUP_FUNCTIONS_BY_TYPE[target.type];
  if (!allowed.includes(fn)) return null;
  switch (fn) {
    case 'show_original':
    case 'show_unique':
      // The values of every related row in one list; list values (tags, people, relations) are flattened.
      return { list: typeof targetType === 'object' && 'list' in targetType ? targetType.list : targetType };
    case 'earliest_date':
    case 'latest_date':
      return 'date';
    case 'count_per_group':
    case 'percent_per_group':
      return 'groups';
    default:
      return 'number';
  }
}
