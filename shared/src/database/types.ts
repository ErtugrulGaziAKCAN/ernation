// The database model (spec §4): property types and their configs, stored values, rollup and
// formula result shapes, and the limits. Pure data; validateSchema (schema.ts) and
// normalizeValue (values.ts) turn untrusted JSON into these shapes.
import { BLOCK_COLORS } from '../blocks/spec';
import type { InlineContent } from '../blocks/types';
import type { GrantLevel } from '../permissions';

export const PROPERTY_TYPES = [
  'title', 'rich_text', 'number', 'select', 'multi_select', 'status', 'date', 'people', 'files', 'checkbox', 'url',
  'email', 'phone', 'relation', 'rollup', 'formula', 'unique_id', 'created_time', 'created_by', 'last_edited_time',
  'last_edited_by', 'place',
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Types whose value is computed or kept in page columns: never written through `props`. */
export const READ_ONLY_TYPES: ReadonlySet<PropertyType> = new Set([
  'formula', 'rollup', 'unique_id', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by',
]);

export const OPTION_COLORS = ['default', ...BLOCK_COLORS] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

export type Option = { id: string; name: string; color: OptionColor };

export const STATUS_GROUPS = ['to_do', 'in_progress', 'complete'] as const;
export type StatusGroupId = (typeof STATUS_GROUPS)[number];

/** Notion's API currency names (its number `format` list, all 42) and the code each one formats with (bitcoin: BTC, not ISO 4217). */
export const NOTION_CURRENCIES = {
  dollar: 'USD', australian_dollar: 'AUD', canadian_dollar: 'CAD', singapore_dollar: 'SGD', euro: 'EUR', pound: 'GBP',
  yen: 'JPY', ruble: 'RUB', rupee: 'INR', won: 'KRW', yuan: 'CNY', real: 'BRL', lira: 'TRY', rupiah: 'IDR', franc: 'CHF',
  hong_kong_dollar: 'HKD', new_zealand_dollar: 'NZD', krona: 'SEK', norwegian_krone: 'NOK', mexican_peso: 'MXN',
  rand: 'ZAR', new_taiwan_dollar: 'TWD', danish_krone: 'DKK', zloty: 'PLN', baht: 'THB', forint: 'HUF', koruna: 'CZK',
  shekel: 'ILS', chilean_peso: 'CLP', philippine_peso: 'PHP', dirham: 'AED', colombian_peso: 'COP', riyal: 'SAR',
  ringgit: 'MYR', leu: 'RON', argentine_peso: 'ARS', uruguayan_peso: 'UYU', peruvian_sol: 'PEN', vietnamese_dong: 'VND',
  pakistani_rupee: 'PKR', nigerian_naira: 'NGN', bitcoin: 'BTC',
} as const;
export type NotionCurrency = keyof typeof NOTION_CURRENCIES;
// `string & {}` keeps the named members visible to editors: any ISO 4217 code Intl supports.
export type NumberFormat = 'number' | 'number_with_commas' | 'percent' | NotionCurrency | (string & {});

export const DATE_FORMATS = ['full', 'short', 'mdy', 'dmy', 'ymd', 'relative'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];
export type DateConfig = { date_format: DateFormat; time_format: '12' | '24' };

export type NumberConfig = {
  format: NumberFormat;
  decimals: number | null;
  show_as: 'number' | 'bar' | 'ring';
  color: OptionColor;
  divide_by: number;
};
export type SelectConfig = { options: Option[] };
export type StatusConfig = { options: Option[]; groups: { id: StatusGroupId; option_ids: string[] }[]; default: string };
/**
 * Who a people property notifies when a person is added to it (Plan 6 Task 6, F44): 'all' (users and
 * groups), 'users' (only users; the same as 'all' until groups exist, Aşama 2) or 'none'. Schemas
 * stored before it have none: read as 'all' (`peopleNotify`).
 */
export const PEOPLE_NOTIFY = ['all', 'users', 'none'] as const;
export type PeopleNotify = (typeof PEOPLE_NOTIFY)[number];
/**
 * `row_access` (Plan 5b, R18/F13): the level the people listed in this property get on the row's page
 * (Notion's row access); `null` grants nothing. The `row_access` table is derived from it by 0036's
 * triggers. Schemas stored before it have none: read as `null`.
 */
export type PeopleConfig = { limit: 1 | null; notify?: PeopleNotify; row_access: GrantLevel | null };
/** A people property's `notify`, a missing one read as 'all'. */
export const peopleNotify = (config: { notify?: unknown }): PeopleNotify =>
  config.notify === 'users' || config.notify === 'none' ? config.notify : 'all';
export type RelationConfig = { target: string; partner: string | null; limit: 1 | null };
export type RollupConfig = { relation: string; target: string; function: RollupFunction };
export type FormulaConfig = { expression: string };
export type UniqueIdConfig = { prefix: string | null };
export type EmptyConfig = Record<string, never>;

export type PropertyConfigs = {
  title: EmptyConfig;
  rich_text: EmptyConfig;
  number: NumberConfig;
  select: SelectConfig;
  multi_select: SelectConfig;
  status: StatusConfig;
  date: DateConfig;
  people: PeopleConfig;
  files: EmptyConfig;
  checkbox: EmptyConfig;
  url: EmptyConfig;
  email: EmptyConfig;
  phone: EmptyConfig;
  relation: RelationConfig;
  rollup: RollupConfig;
  formula: FormulaConfig;
  unique_id: UniqueIdConfig;
  created_time: DateConfig;
  created_by: EmptyConfig;
  last_edited_time: DateConfig;
  last_edited_by: EmptyConfig;
  place: EmptyConfig;
};

export type PropertyOf<T extends PropertyType> = { id: string; name: string; type: T; description?: string; config: PropertyConfigs[T] };
export type PropertyDef = { [T in PropertyType]: PropertyOf<T> }[PropertyType];

export type Schema = { properties: PropertyDef[]; sub_items: { parent: string; children: string } | null };

// Stored values (`pages.props[propId]`; a missing key is empty).
/** `YYYY-MM-DD`, or `YYYY-MM-DDTHH:mm` wall time in `tz` (UTC when `tz` is null). */
export type DateValue = { start: string; end: string | null; tz: string | null };
export type FileValue = { name: string; url: string };
export type PlaceValue = { name: string; address: string; lat: number | null; lng: number | null };

export const ROLLUP_FUNCTIONS = [
  'show_original', 'show_unique', 'count', 'count_values', 'unique', 'empty', 'not_empty', 'percent_empty',
  'percent_not_empty', 'sum', 'average', 'median', 'min', 'max', 'range', 'earliest_date', 'latest_date', 'date_range',
  'checked', 'unchecked', 'percent_checked', 'percent_unchecked', 'count_per_group', 'percent_per_group',
] as const;
export type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number];

/**
 * Formula and rollup cell errors. Task 2 (formula) produces syntax, unknown_function,
 * unknown_property, type and too_complex; Task 3's regex functions regex_unsupported; Task 6
 * (recompute) cycle; Task 7 (reads) restricted.
 */
export type FormulaErrorCode = 'syntax' | 'unknown_function' | 'unknown_property' | 'type' | 'cycle' | 'too_complex' | 'regex_unsupported' | 'restricted';

/** A formula or rollup result (`pages.computed[propId]`). */
export type Computed =
  | { t: 'number'; v: number }
  | { t: 'text'; v: string; s?: InlineContent[] }
  | { t: 'boolean'; v: boolean }
  | { t: 'date'; v: DateValue }
  | { t: 'person'; v: string }
  | { t: 'page'; v: string }
  | { t: 'list'; v: Computed[] }
  | { t: 'groups'; v: { key: string; n: number }[] }
  | { t: 'empty' }
  | { t: 'error'; code: FormulaErrorCode; params?: Record<string, string | number> };

export const MAX_PROPERTIES = 500;
export const MAX_NAME_CHARS = 200;
export const MAX_OPTIONS = 1000;
/** rich_text, url, email, phone (and a formula's text, a place's name and address). */
export const MAX_TEXT_CHARS = 20_000;
/** multi_select, people, files. */
export const MAX_LIST = 1000;
export const MAX_RELATION = 5000;
