// The one test of a property a calendar can lay rows out by (Plan 5 Task 13): the view model
// (views/validate.ts, a calendar's date property) and the query (run.ts, `range` and `no_date`)
// share it (Task 13 review M5).
import type { PropertyDef } from '../database/types';
import type { FormulaTypes } from './filter';

/**
 * A date, a created or edited time, or a formula with a date result. Without `types` a formula's
 * result is only known per row, so any formula passes (each row then matches by its own result).
 */
export function isDateLike(prop: PropertyDef | undefined, types?: FormulaTypes): boolean {
  if (!prop) return false;
  if (prop.type === 'formula') return !types || types.get(prop.id) === 'date';
  return prop.type === 'date' || prop.type === 'created_time' || prop.type === 'last_edited_time';
}
