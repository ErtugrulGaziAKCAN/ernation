import {
  MAX_STORED_GROUP_KEYS,
  validateQuery,
  type FType,
  type FormulaTypes,
  type FullView,
  type GroupBy,
  type GroupSettings,
  type NumberRange,
  type PropertyDef,
  type Schema,
} from '@ernation/shared';
import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { Person, QueryGroup } from '../../api';
import { useLocale, useT, type Messages } from '../../i18n';
import { Popover, type Anchor } from '../../ui/Popover';
import { usePeople } from '../cells/PeopleCell';
import { useTitles } from '../cells/RelationPicker';

// The group menu (Plan 5 Task 4, parity §2.12 "Grup ayarları"; table, board and list, and a
// chart's axes in Task 7): the property and how its values group (`by`: status "Grup"/"Seçenek";
// dates Göreli, Gün, Hafta, Ay, Yıl; text Tam değer, Baş harf; numbers a range with start, end and
// step), "Alt grupla", the group settings (each group's eye, "Boş grupları gizle", the order
// Elle/Artan/Azalan, "Renkli sütunlar" on a board) and "Gruplamayı kaldır". Group changes need
// `edit` and are saved at once (`onPatch`, one `update` of the view), never drafts. A writer's
// hidden keys stop at MAX_STORED_GROUP_KEYS (P5-R47).

const MODES = ['option', 'group', 'relative', 'day', 'week', 'month', 'year', 'exact', 'alphabet'] as const;
type Mode = (typeof MODES)[number];
const DEFAULT_RANGE: NumberRange = { start: 0, end: 1000, step: 100 };

/** The properties a view can group by (the query engine's own check). */
export function groupableProperties(schema: Schema, types?: FormulaTypes): PropertyDef[] {
  return schema.properties.filter((p) => validateQuery(schema, { group_by: { property: p.id } }, types).ok);
}

/**
 * The `by` choices `prop` takes (the first is its default), and whether it groups by number ranges.
 * The engine lets a formula take every mode (its type is known per row); here a formula's result
 * type (`formulaTypesOf`) narrows them as the engine applies them: a number by ranges, a date by
 * its date modes, a text by its text modes, anything else by value (review M8).
 */
export function groupModes(schema: Schema, prop: PropertyDef, type?: FType): { modes: Mode[]; range: boolean } {
  const fits = (by: GroupBy['by']) => validateQuery(schema, { group_by: { property: prop.id, by } }).ok;
  if (prop.type === 'formula') {
    if (type === 'number') return { modes: [], range: true };
    if (type === 'date') return { modes: DATE_MODES.filter(fits), range: false };
    if (type === 'text') return { modes: TEXT_MODES.filter(fits), range: false };
    if (type !== undefined && type !== 'any') return { modes: [], range: false };
  }
  return { modes: MODES.filter((by) => fits(by)), range: fits(DEFAULT_RANGE) };
}
const DATE_MODES: Mode[] = ['relative', 'day', 'week', 'month', 'year'];
const TEXT_MODES: Mode[] = ['exact', 'alphabet'];

const isRange = (by: GroupBy['by']): by is NumberRange => !!by && typeof by === 'object';

/** A number-range group's bounds from its key ('below', 'above' or the bucket's start), for a group not in the last read (a hidden one). */
function rangeValue(key: string, r: NumberRange): { start: number | null; end: number | null } | undefined {
  if (key === 'below') return { start: null, end: r.start };
  if (key === 'above') return { start: r.end, end: null };
  const lo = Number(key);
  return Number.isFinite(lo) ? { start: lo, end: Math.min(Number((lo + r.step).toPrecision(12)), r.end) } : undefined;
}

/** A group's name as the menu (and the views that draw groups) show it. */
export function groupLabel(
  m: Messages,
  locale: string,
  prop: PropertyDef,
  by: GroupBy['by'],
  group: { key: string; value?: unknown },
  people: readonly Person[],
  names: Readonly<Record<string, string>>,
  titles: ReadonlyMap<string, string>,
): string {
  const { key, value } = group;
  if (key === '') return m.database.groups.empty(prop.name);
  if (prop.type === 'status' && by === 'group') return m.database.status.groups[key as keyof Messages['database']['status']['groups']] ?? key;
  if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') return prop.config.options.find((o) => o.id === key)?.name ?? key;
  if (prop.type === 'checkbox') return key === 'true' ? m.database.rollup.functions.checked : m.database.rollup.functions.unchecked;
  if (prop.type === 'people' || prop.type === 'created_by' || prop.type === 'last_edited_by') return people.find((p) => p.id === key)?.name ?? names[key] ?? key;
  if (prop.type === 'relation') return titles.get(key) || m.untitled;
  const buckets = m.database.groups.buckets as Record<string, string>;
  if (buckets[key]) return buckets[key];
  if (value && typeof value === 'object' && 'start' in value) {
    const r = value as { start: number | null; end: number | null };
    if (r.start === null) return `< ${r.end}`;
    if (r.end === null) return `≥ ${r.start}`;
    return `${r.start} – ${r.end}`;
  }
  const lang = locale === 'tr' ? 'tr-TR' : 'en-US';
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    const [y, mo, d] = key.split('-').map(Number);
    return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'UTC' }).format(Date.UTC(y!, mo! - 1, d!));
  }
  if (/^\d{4}-\d{2}$/.test(key)) {
    const [y, mo] = key.split('-').map(Number);
    return new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y!, mo! - 1, 1));
  }
  return key;
}

/** A labelled control row of the menu. */
function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="db-group-field">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

/** A number range's start, end and step, written when all three make a valid range. */
function RangeFields({ range, onChange }: { range: NumberRange; onChange(r: NumberRange): void }) {
  const m = useT();
  const g = m.database.groups;
  const [text, setText] = useState({ start: String(range.start), end: String(range.end), step: String(range.step) });
  useEffect(() => setText({ start: String(range.start), end: String(range.end), step: String(range.step) }), [range.start, range.end, range.step]);
  const commit = () => {
    const r = { start: Number(text.start), end: Number(text.end), step: Number(text.step) };
    if ([r.start, r.end, r.step].every(Number.isFinite) && r.step > 0 && r.end > r.start && (r.start !== range.start || r.end !== range.end || r.step !== range.step)) onChange(r);
  };
  return (
    <div className="db-group-range">
      {(['start', 'end', 'step'] as const).map((k) => (
        <Field key={k} label={g[k]}>
          {(id) => (
            <input
              id={id}
              className="text-input"
              inputMode="decimal"
              data-testid={`db-group-range-${k}`}
              value={text[k]}
              onChange={(e) => setText({ ...text, [k]: e.currentTarget.value })}
              onBlur={commit}
              onKeyDown={(e) => e.key === 'Enter' && commit()}
            />
          )}
        </Field>
      ))}
    </div>
  );
}

export function GroupMenu(props: {
  anchor: Anchor;
  view: FullView;
  schema: Schema;
  /** The formulas' result types (`formulaTypesOf`). */
  types?: FormulaTypes;
  /** The groups the view's last read showed (hidden ones are not among them). */
  groups: readonly QueryGroup[];
  names: Readonly<Record<string, string>>;
  onClose(): void;
  onPatch(patch: Partial<FullView>): void;
}) {
  const m = useT();
  const g = m.database.groups;
  const locale = useLocale();
  const people = usePeople();
  const titles = useTitles();
  const { view, schema } = props;
  const groupable = groupableProperties(schema, props.types);
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const prop = view.group_by ? byId.get(view.group_by.property) : undefined;
  const settings = view.group_settings;
  const setSettings = (patch: Partial<GroupSettings>) => props.onPatch({ group_settings: { ...settings, ...patch } });
  const modes = prop ? groupModes(schema, prop, props.types?.get(prop.id)) : { modes: [], range: false };
  const by = view.group_by?.by;
  const range = modes.range ? (isRange(by) ? by : DEFAULT_RANGE) : null;
  // A hidden group has no value from the last read: a range bucket's bounds come from its key (review M8).
  const label = (key: string, value?: unknown) =>
    prop ? groupLabel(m, locale, prop, by, { key, value: value ?? (range ? rangeValue(key, range) : undefined) }, people, props.names, titles) : key;
  const hidden = new Set(settings.hidden);
  const shownGroups = props.groups.filter((x) => !hidden.has(x.key));

  const eye = (key: string, value: unknown, on: boolean) => {
    const name = label(key, value);
    return (
      <li key={key} className="db-group-row" data-testid="db-group-row" data-key={key}>
        <span className="db-group-name">{name}</span>
        <button
          type="button"
          className="icon-button"
          aria-label={on ? g.hideGroup(name) : g.showGroup(name)}
          title={on ? g.hideGroup(name) : g.showGroup(name)}
          data-testid="db-group-eye"
          disabled={on && settings.hidden.length >= MAX_STORED_GROUP_KEYS}
          onClick={() => setSettings({ hidden: on ? [...settings.hidden, key] : settings.hidden.filter((k) => k !== key) })}
        >
          {on ? <Eye size={16} aria-hidden /> : <EyeOff size={16} aria-hidden />}
        </button>
      </li>
    );
  };

  const propertySelect = (value: string, onChange: (id: string | null) => void, without?: string) => (id: string) => (
    <select id={id} className="text-input db-rule-select" value={value} onChange={(e) => onChange(e.currentTarget.value || null)}>
      <option value="">{g.none}</option>
      {groupable
        .filter((p) => p.id !== without)
        .map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
    </select>
  );

  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={g.group} width={320} className="db-popover db-group-menu">
      <div data-testid="db-group-menu">
        <Field label={g.group}>{propertySelect(prop?.id ?? '', (id) => props.onPatch(id ? { group_by: { property: id } } : { group_by: null, sub_group_by: null }))}</Field>
        {prop && modes.modes.length > 1 && (
          <Field label={g.byLabel}>
            {(id) => (
              <select
                id={id}
                className="text-input db-rule-select"
                data-testid="db-group-by"
                value={typeof by === 'string' ? by : modes.modes[0]}
                onChange={(e) => props.onPatch({ group_by: { property: prop.id, by: e.currentTarget.value as Mode } })}
              >
                {modes.modes.map((x) => (
                  <option key={x} value={x}>
                    {g.by[x]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {prop && modes.range && <RangeFields range={isRange(by) ? by : DEFAULT_RANGE} onChange={(r) => props.onPatch({ group_by: { property: prop.id, by: r } })} />}
        {prop && (
          <>
            <Field label={g.subGroup}>
              {propertySelect(view.sub_group_by?.property ?? '', (id) => props.onPatch({ sub_group_by: id ? { property: id } : null }), prop.id)}
            </Field>
            <Field label={g.order}>
              {(id) => (
                <select id={id} className="text-input db-rule-select" data-testid="db-group-order" value={settings.sort} onChange={(e) => setSettings({ sort: e.currentTarget.value as GroupSettings['sort'] })}>
                  <option value="manual">{g.manual}</option>
                  <option value="ascending">{g.ascending}</option>
                  <option value="descending">{g.descending}</option>
                </select>
              )}
            </Field>
            <label className="db-toggle">
              <span>{g.hideEmpty}</span>
              <input type="checkbox" role="switch" data-testid="db-group-hide-empty" checked={settings.hide_empty} onChange={(e) => setSettings({ hide_empty: e.currentTarget.checked })} />
            </label>
            {view.type === 'board' && (
              <label className="db-toggle">
                <span>{g.colored}</span>
                <input type="checkbox" role="switch" checked={settings.colored} onChange={(e) => setSettings({ colored: e.currentTarget.checked })} />
              </label>
            )}
            {shownGroups.length > 0 && (
              <>
                <div className="menu-heading">{g.shown}</div>
                <ul className="db-group-list" aria-label={g.shown}>
                  {shownGroups.map((x) => eye(x.key, x.value, true))}
                </ul>
              </>
            )}
            {settings.hidden.length > 0 && (
              <>
                <div className="menu-heading">{g.hidden}</div>
                <ul className="db-group-list" aria-label={g.hidden}>
                  {settings.hidden.map((k) => eye(k, undefined, false))}
                </ul>
              </>
            )}
            <div className="menu-divider" role="separator" />
            <button type="button" className="link-button db-group-remove" data-testid="db-group-remove" onClick={() => props.onPatch({ group_by: null, sub_group_by: null })}>
              {g.remove}
            </button>
          </>
        )}
      </div>
    </Popover>
  );
}
