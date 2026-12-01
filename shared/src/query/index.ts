// The query engine (parity §2.12, Plan 4 Task 4): filters, sorts, groups and sub-item scopes over
// one database's rows. Pure code; the Workspace DO runs it, the browser can too. Plan 5 Task 2 adds
// in-view search, calculations, group settings and row moves.
export * from './types';
export { RELATIVE_DAYS, type RelativeDay, type WeekStart } from '../database/dates';
export { groupSlice, pagePerGroup, runQuery, validateQuery, type QueryCheck } from './run';
export { cursorJson, encodeCursor } from './cursor';
export { matchesSearch, searcher, shownValue } from './search';
export { calculate, calculateAll } from './calculate';
export { firstOfGroups, groupChange, inGroup, MAX_MOVES, STATUS_GROUP_PREFIX, type GroupChange, type RowMove } from './moves';
export { ANY_FILTER_CONDITIONS, conditionsOf, conditionTakesValue, isDayCondition, isNumberOnlyCondition, ROLLUP_QUANTIFIERS, type FormulaTypes } from './filter';
