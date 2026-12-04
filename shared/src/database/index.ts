// The database model (spec §4, Plan 4 Task 1): property types, stored values, type conversion,
// display text and the agent format. Pure code for the Worker, the Workspace DO and the browser.
export * from './types';
export { isNumberRollup, ROLLUP_FUNCTIONS_BY_TYPE, rollupResultType, type FType } from './result-types';
export { cleanName, foldCase, isObj, MAX_DESCRIPTION_CHARS, MAX_ID_CHARS, nameOf, randomId, ROW_ADDRESS, rowAccessChanged, rowAccessSpec, UNIQUE_ID_PREFIX, validateSchema, type SchemaResult } from './schema';
export { databaseDescription, isScriptUrl, MAX_FILE_NAME_CHARS, normalizeValue, parseDateValue, type ValueCtx, type ValueResult } from './values';
export { convertValue, type ConvertCtx, type Converted } from './convert';
export { displayText, formatDateValue, formatNumber, inlineText, utcMinute, zonedValue, type DisplayCtx, type Locale } from './display';
export { fromAgentValue, pageIdOf, toAgentValue, type AgentCtx } from './agent';
export { MAX_SEARCH_PROPS, SEARCHED_TYPES, searchPropsText } from './search-props';
export {
  isTemplateToken,
  normalizeTemplateValue,
  resolveTemplateValues,
  TEMPLATE_MAX,
  TEMPLATE_MAX_SUBPAGES,
  TEMPLATE_ME,
  TEMPLATE_NOW,
  TEMPLATE_TODAY,
  usableTemplateValues,
} from './templates';
export { editInline } from './edit-inline';
