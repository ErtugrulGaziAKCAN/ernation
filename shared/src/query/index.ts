// The query engine (parity §2.12, Plan 4 Task 4): filters, sorts, groups and sub-item scopes over
// one database's rows. Pure code; the Workspace DO runs it, the browser can too. Plan 5 Task 2 adds
// in-view search, calculations, group settings and row moves.
export * from './types';
export { instantOfWall, RELATIVE_DAYS, todayIn, type RelativeDay, type WeekStart } from '../database/dates';
export { groupSlice, pagePerGroup, perGroupSize, runQuery, validateQuery, type QueryCheck } from './run';
export { cursorJson, encodeCursor } from './cursor';
// The order of a view's sorts, for a client placing a changed row where the sort puts it (a sorted board, Plan 5 Task 6).
export { rowComparator } from './sort';
// A keyset cursor's sort keys (`format: 'notion'`, Plan 7 Task 3, P7-R31/F24).
export { collatorFor, compareSortKeys, sortKeysOf, type SortKey } from './sort';
export { matchesSearch, searcher, shownValue } from './search';
export { calculate, calculateAll } from './calculate';
export { groupChange, MAX_MOVES, STATUS_GROUP_PREFIX, type GroupChange, type RowMove } from './moves';
export { ANY_FILTER_CONDITIONS, conditionsOf, conditionTakesValue, isDayCondition, isNumberOnlyCondition, ROLLUP_QUANTIFIERS, type FormulaTypes } from './filter';
