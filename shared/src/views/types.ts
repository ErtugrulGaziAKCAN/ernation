// The view model (spec §4, Plan 5 Task 1): a database's (or a linked block's) views. Plan 4's
// fields (filter, sorts, groups, sub-item scope, column visibility, order and widths, calculations,
// open_in) plus the settings of each view type. validate.ts turns untrusted JSON into these shapes.
import type { OptionColor } from '../database/types';
import type { CalcFunction, Filter, GroupBy, Sort, SubItemScope } from '../query/types';

export const VIEW_TYPES = ['table', 'board', 'list', 'gallery', 'calendar', 'chart', 'form'] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

/** Views in one set (a database's or a linked block's). */
export const MAX_VIEWS = 100;
/** The stored JSON of one view set, in UTF-8 bytes. */
export const MAX_VIEWS_BYTES = 262_144;
/** Linked view blocks on one page. */
export const MAX_LINKED_VIEWS_PER_HOST = 50;
/** Rows a view loads before "Load more" (null: the view type's own default). */
export const LOAD_LIMITS = [10, 25, 50, 100] as const;
/** Operations in one PATCH of a view set. */
export const MAX_VIEW_OPS = 20;
export const MAX_FORM_QUESTIONS = 200;
/** A column width in px. */
export const MIN_VIEW_WIDTH = 32;
export const MAX_VIEW_WIDTH = 2000;

/** A bottom calculation (Notion's "Calculate"): the rollup functions that give one value per column (`count` = "Count all"). Defined by the query layer, which runs it. */
export type { CalcFunction };

/** Board columns and table groups: which are hidden, empty ones, their order and colours. Keys are group keys. */
export type GroupSettings = { hidden: string[]; hide_empty: boolean; sort: 'manual' | 'ascending' | 'descending'; manual: string[]; colored: boolean };

/** A chart: the x axis is the view's `group_by`, the stack its `sub_group_by`. */
export type ChartSettings = {
  kind: 'bar_v' | 'bar_h' | 'line' | 'donut' | 'number';
  y: { fn: CalcFunction; property: string };
  colors: 'auto' | OptionColor;
  title: string | null;
  data_labels: boolean;
  hide_empty: boolean;
  legend: boolean;
};

/**
 * A form question. `show_if`: shown only when an earlier select, status, multi_select or checkbox
 * question's answer is one of `any_of` (option ids, or "true"/"false").
 */
export type FormQuestion = {
  property: string;
  label: string | null;
  description: string | null;
  required: boolean;
  show_if: { property: string; any_of: string[] } | null;
};
export type FormSettings = { title: string; description: string; questions: FormQuestion[]; submit_label: string | null; confirmation: string | null };

export const SUB_ITEM_DISPLAYS = ['nested', 'flattened', 'off'] as const;
export type SubItemDisplay = (typeof SUB_ITEM_DISPLAYS)[number];

export type CardPreview = 'none' | 'cover' | 'content' | 'files';
export type CardSize = 'small' | 'medium' | 'large';

export type FullView = {
  // Plan 4's fields.
  id: string;
  name: string;
  type: ViewType;
  filter: Filter | null;
  sorts: Sort[];
  group_by: GroupBy | null;
  sub_group_by: GroupBy | null;
  sub_items: SubItemScope;
  hidden: string[];
  widths: Record<string, number>;
  order: string[];
  open_in: 'side' | 'center' | 'full';
  // Plan 5's.
  icon: string | null;
  load_limit: (typeof LOAD_LIMITS)[number] | null;
  calculations: Record<string, CalcFunction>;
  group_settings: GroupSettings;
  sub_group_settings: GroupSettings;
  /**
   * `sub_items`: how a table shows sub-items (Notion's "Alt öğeler": nested under their parent, a flat
   * list, or parents only); `wrapped`: the columns that wrap while `wrap` is off (Notion's "Sütunu
   * kaydır" in a column's menu). Plan 5 Task 5.
   */
  table: { wrap: boolean; vertical_lines: boolean; frozen: 0 | 1 | 2 | 3 | 4 | 5; sub_items: SubItemDisplay; wrapped: string[] };
  board: { preview: CardPreview; files_property: string | null; size: CardSize; fit_image: boolean; column_calc: { fn: CalcFunction; property: string } | null };
  gallery: { preview: CardPreview; files_property: string | null; size: CardSize; fit_image: boolean; show_title: boolean };
  calendar: { date_property: string | null; mode: 'month' | 'week'; show_weekends: boolean };
  chart: ChartSettings | null;
  form: FormSettings | null;
  /**
   * Plan 6 Task 8: the template "Yeni" uses in this view (a template row of the database), else the
   * database's own default (`databases.default_template`). Set only through `setDefaultTemplate`'s
   * partial update (F43); templates follow the database's sharing, so the id needs no masking.
   */
  default_template: string | null;
};

/** Plan 4's name for a view; every view is a FullView now. */
export type View = FullView;

/** One change of a view set (PATCH /api/databases/:id/views, PATCH /api/linked-views/:id). */
export type ViewOp =
  | { op: 'add'; view: { type: ViewType; name: string } & Partial<FullView>; after?: string | null }
  | { op: 'update'; id: string; patch: Partial<Omit<FullView, 'id'>> }
  | { op: 'duplicate'; id: string; name: string }
  | { op: 'delete'; id: string }
  | { op: 'move'; id: string; after: string | null };

/** The refusals of the view model (shared/src/errors.ts). */
export type ViewRefusal =
  | { ok: false; code: 'invalid_view'; params?: { field: string } }
  | { ok: false; code: 'invalid_request' | 'view_not_found' | 'last_view' | 'views_too_large' }
  | { ok: false; code: 'view_limit'; params: { max: number } };
