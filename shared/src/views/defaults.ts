// New views and the default of every view setting (spec §4, Plan 5 Task 1).
import { READ_ONLY_TYPES, type PropertyDef, type Schema } from '../database/types';
import type { ChartSettings, FormQuestion, FormSettings, FullView, GroupSettings, ViewType } from './types';

export const defaultGroupSettings = (): GroupSettings => ({ hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true });

export const defaultChart = (): ChartSettings => ({
  kind: 'bar_v', y: { fn: 'count', property: 'title' }, colors: 'auto', title: null, data_labels: false, hide_empty: true, legend: true,
});

/** A property a form may ask (and a person may type into): not computed, not kept in page columns. */
export const isWritable = (p: PropertyDef) => !READ_ONLY_TYPES.has(p.type);

export const question = (property: string): FormQuestion => ({ property, label: null, description: null, required: false, show_if: null });

/** A form asking the title and then every writable property in schema order, none required. */
export function defaultForm(schema: Schema): FormSettings {
  const props = schema.properties.filter(isWritable);
  const ordered = [...props.filter((p) => p.type === 'title'), ...props.filter((p) => p.type !== 'title')];
  return { title: '', description: '', questions: ordered.map((p) => question(p.id)), submit_label: null, confirmation: null };
}

/** The first status property, else the first select, multi_select or people property (a board's columns, a chart's x axis). */
export function boardGroupProperty(schema: Schema): string | null {
  const status = schema.properties.find((p) => p.type === 'status');
  if (status) return status.id;
  return schema.properties.find((p) => p.type === 'select' || p.type === 'multi_select' || p.type === 'people')?.id ?? null;
}

/** The first date property (a calendar's days), or null. */
export const firstDateProperty = (schema: Schema): string | null => schema.properties.find((p) => p.type === 'date')?.id ?? null;

/** Every setting at its default, for a view of `type` on `schema` with no type-specific choice made yet. */
export function baseView(type: ViewType, schema: Schema, opts: { id: string; name: string }): FullView {
  return {
    id: opts.id, name: opts.name, type, filter: null, sorts: [], group_by: null, sub_group_by: null, sub_items: 'parents_and_children',
    hidden: [], widths: {}, order: [], open_in: 'side',
    icon: null, load_limit: null, calculations: {}, group_settings: defaultGroupSettings(), sub_group_settings: defaultGroupSettings(),
    table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested', wrapped: [] },
    board: { preview: 'cover', files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'count', property: 'title' } },
    gallery: { preview: 'content', files_property: null, size: 'medium', fit_image: false, show_title: true },
    calendar: { date_property: firstDateProperty(schema), mode: 'month', show_weekends: true },
    chart: null,
    form: null,
    default_template: null,
  };
}

/**
 * Rows the first view of a database shown in a page's body loads before "Daha fazla yükle": an
 * inline database's and a linked view's copy (Notion's inline default; plan line 212). `null`
 * stays "Tümü" (a full page's infinite scroll), never a missing setting (P5-R83, review I1).
 */
export const EMBEDDED_LOAD_LIMIT = 25;

/** `view` as the first view of an inline database or a linked copy: with no load limit, EMBEDDED_LOAD_LIMIT. */
export const embeddedView = (view: FullView): FullView => (view.load_limit === null ? { ...view, load_limit: EMBEDDED_LOAD_LIMIT } : view);

/**
 * A new view (the only `defaultView`): a board groups by the first status property (else select,
 * multi_select or people; none → no group), a chart by the same; a form asks every writable
 * property; a gallery hides every property but the title; a calendar shows by the first date
 * property (else none yet).
 */
export function defaultView(type: ViewType, schema: Schema, opts: { id: string; name: string }): FullView {
  const v = baseView(type, schema, opts);
  if (type === 'board' || type === 'chart') {
    const g = boardGroupProperty(schema);
    v.group_by = g === null ? null : { property: g };
  }
  if (type === 'chart') {
    v.chart = defaultChart();
    // Empty groups stay out, dropped by the server before the 200-group cap (Task 7 review M1).
    v.group_settings.hide_empty = true;
    v.sub_group_settings.hide_empty = true;
  }
  if (type === 'form') v.form = defaultForm(schema);
  if (type === 'gallery') v.hidden = schema.properties.filter((p) => p.type !== 'title').map((p) => p.id);
  return v;
}
