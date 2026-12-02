import {
  ANY_FILTER_CONDITIONS,
  conditionTakesValue,
  isDayCondition,
  isHiddenValue,
  isNumberOnlyCondition,
  MAX_TEXT_CHARS,
  RELATIVE_DAYS,
  ROLLUP_QUANTIFIERS,
  validateQuery,
  type Condition,
  type ConditionName,
  type FType,
  type Option,
  type PropertyCondition,
  type PropertyDef,
  type RelativeDay,
  type Schema,
} from '@ernation/shared';
import { Ellipsis, FileText, GitFork, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Person } from '../../api';
import { useLocale, useT, type Messages } from '../../i18n';
import { Avatar } from '../../ui/Avatar';
import { MenuItem, Popover } from '../../ui/Popover';
import { tagClass } from '../cells';
import { PeoplePicker, usePeople } from '../cells/PeopleCell';
import { RelationPicker, useTitles } from '../cells/RelationPicker';
import { OptionPicker } from '../cells/SelectCell';
import { formulaTypesOf } from '../db-store';
import { conditionsFor, valueChoices } from '../filter-model';
import { PropertyName } from '../Table';

// One filter rule (Plan 5 Task 4): its property, condition and value. In a chip's popover the
// property is its heading; in the advanced editor it is a choice of the row. Value editors per type:
// text and number fields ("Değer girin…", written 300 ms after the last keystroke), a day (exact or
// relative to today, from the condition list of Plan 4), an option (Plan 4's option picker, a
// status's groups first), a person (Plan 4's people picker with "Ben" first; people the reader
// cannot list keep their name from the query's `people`, F29), a page (Plan 4's relation picker)
// and a checkbox. A masked value (`{ "$hidden": n }`, an id the reader cannot see, F6; typed text never is one) shows as a muted
// chip that cannot be edited, whatever editor its rule would take, and the rule keeps it as it is:
// saving sends it back unchanged and the server restores that rule's stored id (P5-R41, P5-R59).

/** What a rule needs besides itself: the properties, the formulas' result types (`formulaTypesOf`), the names of people the reader cannot list. */
export type RuleEnv = {
  properties: readonly PropertyDef[];
  byId: ReadonlyMap<string, PropertyDef>;
  types: ReadonlyMap<string, FType>;
  names: Readonly<Record<string, string>>;
};

/** A rule's surroundings for a database's schema: formulas typed as the server types them (`formulaTypesOf`), never from the rows loaded (review I1). */
export function ruleEnv(dbId: string, schema: Schema, names: Readonly<Record<string, string>>): RuleEnv {
  return { properties: schema.properties, byId: new Map(schema.properties.map((p) => [p.id, p])), types: formulaTypesOf(dbId, schema), names };
}

type ValueKind = 'none' | 'text' | 'number' | 'date' | 'option' | 'person' | 'page' | 'checkbox';
type Quantifier = (typeof ROLLUP_QUANTIFIERS)[number];

const isListRollup = (p: PropertyDef) => p.type === 'rollup' && (p.config.function === 'show_original' || p.config.function === 'show_unique');
/** A formula result type's items: a list's element, else the type itself. */
const itemType = (t: FType | undefined): FType | undefined => (t && typeof t === 'object' && 'list' in t ? t.list : t);

/** What a masked value of `prop` stands for: a person, an option, or (relations, page formulas, rollups, anything else) a page. */
export function hiddenText(m: Messages, prop: PropertyDef, type?: FType): string {
  const item = itemType(type);
  const person = prop.type === 'people' || prop.type === 'created_by' || prop.type === 'last_edited_by' || (prop.type === 'formula' && item === 'person');
  const option = prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status';
  return person || option ? m.database.restricted : m.database.filters.hiddenPage;
}

/** The value editor a condition on `prop` takes (`type`: a formula's result type). */
export function valueKind(prop: PropertyDef, condition: ConditionName, type?: FType): ValueKind {
  if (!conditionTakesValue(condition)) return 'none';
  if (isDayCondition(condition)) return 'date';
  const formula = prop.type === 'formula' ? itemType(type) : undefined;
  switch (prop.type) {
    case 'select':
    case 'multi_select':
    case 'status':
      return 'option';
    case 'people':
    case 'created_by':
    case 'last_edited_by':
      return 'person';
    case 'relation':
      return 'page';
    case 'checkbox':
      return 'checkbox';
    case 'number':
    case 'unique_id':
      return 'number';
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return 'date';
    case 'rollup':
      return isListRollup(prop) ? (isNumberOnlyCondition(condition) ? 'number' : 'text') : prop.config.function === 'earliest_date' || prop.config.function === 'latest_date' ? 'date' : 'number';
    case 'formula':
      if (formula === 'number' || isNumberOnlyCondition(condition)) return 'number';
      if (formula === 'date') return 'date';
      if (formula === 'boolean') return 'checkbox';
      if (formula === 'person') return 'person';
      if (formula && typeof formula === 'object' && 'page' in formula) return 'page';
      return 'text';
    default:
      return 'text';
  }
}

/** A day as the rule shows it: a relative day's name, or the date in the reader's language. */
function dayText(m: Messages, locale: string, v: unknown): string {
  if (v && typeof v === 'object' && 'relative' in v) return m.database.filters.relative[(v as { relative: RelativeDay }).relative] ?? '';
  if (typeof v !== 'string') return '';
  const [y, mo, d] = v.split('-').map(Number);
  if (!y || !mo || !d) return v;
  return new Intl.DateTimeFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(Date.UTC(y, mo - 1, d));
}

/** The text of a rule's value, or '' when it has none yet. */
export function valueText(m: Messages, locale: string, env: RuleEnv, people: readonly Person[], titles: ReadonlyMap<string, string>, prop: PropertyDef, c: PropertyCondition): string {
  const value = c.rollup ? c.rollup.value : c.value;
  const condition = c.rollup ? c.rollup.condition : c.condition;
  if (value === undefined || value === null || value === '') return '';
  // A masked value reads the same whatever its rule's editor would be (review I2).
  if (isHiddenValue(value)) return hiddenText(m, prop, env.types.get(prop.id));
  const kind = valueKind(prop, condition, env.types.get(prop.id));
  switch (kind) {
    case 'option': {
      const choice = valueChoices(prop).find((o) => o.id === value);
      if (!choice) return '';
      return choice.group ? m.database.status.groups[choice.name as keyof Messages['database']['status']['groups']] : choice.name;
    }
    case 'person':
      return value === 'me' ? m.database.filters.me : (people.find((p) => p.id === value)?.name ?? env.names[value as string] ?? '');
    case 'page':
      return titles.get(value as string) || m.untitled;
    case 'checkbox':
      return value === true ? m.database.rollup.functions.checked : m.database.rollup.functions.unchecked;
    case 'date':
      if (condition === 'between' && typeof value === 'object') {
        const r = value as { start?: unknown; end?: unknown };
        return `${dayText(m, locale, r.start)} – ${dayText(m, locale, r.end)}`;
      }
      return dayText(m, locale, value);
    default:
      return String(value);
  }
}

/** A chip's text: "Durum: Tamamlandı", "Sayı: büyüktür 10", "Tarih: bu hafta", or the property's name while the value is missing. */
export function ruleText(m: Messages, locale: string, env: RuleEnv, people: readonly Person[], titles: ReadonlyMap<string, string>, c: Condition): string {
  const f = m.database.filters;
  if (!('property' in c)) {
    const name = m.database.types[c.timestamp];
    const v = c.value === undefined ? '' : dayText(m, locale, c.value);
    return `${name}: ${f.conditions[c.condition]}${v ? ` ${v}` : ''}`;
  }
  const prop = env.byId.get(c.property);
  if (!prop) return '';
  const condition = c.rollup ? c.rollup.condition : c.condition;
  const value = valueText(m, locale, env, people, titles, prop, c);
  const quantifier = c.rollup ? `${f.quantifiers[c.rollup.quantifier]} ` : '';
  if (!conditionTakesValue(condition)) return `${prop.name}: ${quantifier}${f.conditions[condition]}`;
  if (!value) return prop.name;
  if (!quantifier && (condition === 'equals' || condition === 'contains')) return `${prop.name}: ${value}`;
  return `${prop.name}: ${quantifier}${f.conditions[condition]} ${value}`;
}

const schemaOf = (env: RuleEnv) => ({ properties: [...env.properties], sub_items: null });

/** The rule with a new condition: the value stays when it still fits (formulas by their result type), else goes. */
function withCondition(env: RuleEnv, c: PropertyCondition, condition: ConditionName): PropertyCondition {
  const fits = (filter: PropertyCondition) => validateQuery(schemaOf(env), { filter }, env.types).ok;
  if (c.rollup) {
    const inner = { ...c.rollup, condition };
    if (inner.value !== undefined && !fits({ ...c, condition, rollup: inner })) delete inner.value;
    return { ...c, condition, rollup: inner };
  }
  const next: PropertyCondition = { property: c.property, condition };
  if (c.value !== undefined && fits({ ...next, value: c.value })) next.value = c.value;
  return next;
}

/** A text or number field that writes 300 ms after the last keystroke (and at once on Enter, on leaving it and when it goes away). */
function TextValue({ value, number, label, onChange }: { value: unknown; number: boolean; label: string; onChange(v: unknown): void }) {
  const m = useT();
  const shown = value === undefined || value === null ? '' : String(value);
  const [text, setText] = useState(shown);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(onChange);
  latest.current = onChange;
  const typed = useRef(text);
  typed.current = text;
  // Another rule took this place (one above it removed), or the value changed elsewhere.
  useEffect(() => {
    if (timer.current === undefined) setText(shown);
  }, [shown]);
  // Closed (Escape) or removed with a write still waiting: it is written now, not lost (review M3).
  useEffect(
    () => () => {
      if (timer.current !== undefined) commitRef.current(typed.current);
    },
    [],
  );
  const parse = (t: string): unknown => {
    const s = t.trim();
    if (!number) return s === '' ? undefined : t;
    const n = Number(s.replace(',', '.'));
    return s === '' || !Number.isFinite(n) ? undefined : n;
  };
  const commit = (t: string) => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const v = parse(t);
    if (v !== value) latest.current(v);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;
  return (
    <input
      className="text-input db-rule-input"
      value={text}
      inputMode={number ? 'decimal' : undefined}
      maxLength={MAX_TEXT_CHARS}
      placeholder={m.database.filters.valuePlaceholder}
      aria-label={label}
      data-testid="db-rule-value"
      onChange={(e) => {
        const t = e.currentTarget.value;
        setText(t);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => commit(t), 300);
      }}
      onBlur={() => timer.current !== undefined && commit(text)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(text);
      }}
    />
  );
}

/** A day: exact (a date field) or one of Plan 4's relative days. */
function DayValue({ value, label, onChange }: { value: unknown; label: string; onChange(v: unknown): void }) {
  const m = useT();
  const f = m.database.filters;
  const relative = value && typeof value === 'object' && 'relative' in value ? (value as { relative: RelativeDay }).relative : null;
  return (
    <span className="db-rule-day">
      <select
        className="text-input db-rule-select"
        aria-label={label}
        value={relative ?? 'exact'}
        onChange={(e) => {
          const v = e.currentTarget.value;
          onChange(v === 'exact' ? undefined : { relative: v as RelativeDay });
        }}
      >
        <option value="exact">{f.exactDate}</option>
        {RELATIVE_DAYS.map((d) => (
          <option key={d} value={d}>
            {f.relative[d]}
          </option>
        ))}
      </select>
      {!relative && (
        <input
          type="date"
          className="text-input db-rule-input"
          aria-label={`${label}: ${f.exactDate}`}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.currentTarget.value || undefined)}
        />
      )}
    </span>
  );
}

const ME = (m: Messages): Person => ({ id: 'me', name: m.database.filters.me, email: '', role: 'member' });

/** A button showing the chosen value; it opens one of Plan 4's pickers. */
function PickedValue({ env, prop, value, onChange }: { env: RuleEnv; prop: PropertyDef; value: unknown; onChange(v: unknown): void }) {
  const m = useT();
  const f = m.database.filters;
  const people = usePeople();
  const titles = useTitles();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const kind = valueKind(prop, 'equals', env.types.get(prop.id));
  const me = useMemo(() => [ME(m)], [m]);
  const extra = useMemo<Option[]>(
    // A status's groups, named apart from options of the same name ("Grup: Tamamlandı").
    () => valueChoices(prop).flatMap((c) => (c.group ? [{ id: c.id, name: `${m.database.groups.by.group}: ${m.database.status.groups[c.name as 'to_do']}`, color: c.color }] : [])),
    [prop, m],
  );
  let shown: ReactNode = <span className="db-muted">{f.valuePlaceholder}</span>;
  /** The chosen value's name, for the button's accessible name (review M7). */
  let name = '';
  if (typeof value === 'string' && value) {
    if (kind === 'option') {
      const choice = valueChoices(prop).find((o) => o.id === value);
      name = choice ? (choice.group ? m.database.status.groups[choice.name as 'to_do'] : choice.name) : '';
      if (choice) shown = <span className={tagClass(choice.color)}>{name}</span>;
    } else if (kind === 'person') {
      name = value === 'me' ? f.me : (people.find((p) => p.id === value)?.name ?? env.names[value] ?? '');
      shown = (
        <span className="db-chip">
          <Avatar id={value} name={name || '?'} emoji={people.find((p) => p.id === value)?.avatar} small />
          {name && <span className="db-chip-label">{name}</span>}
        </span>
      );
    } else {
      name = titles.get(value) || m.untitled;
      shown = (
        <span className="db-chip">
          <FileText size={14} aria-hidden />
          <span className="db-chip-label">{name}</span>
        </span>
      );
    }
  }
  const close = () => setAnchor(null);
  const one = (v: unknown) => {
    const list = Array.isArray(v) ? v : v === null || v === undefined ? [] : [v];
    onChange(list.length ? list[list.length - 1] : undefined);
  };
  return (
    <>
      <button type="button" className="db-rule-pick" aria-haspopup="dialog" aria-expanded={!!anchor} aria-label={name ? `${f.value}: ${name}` : f.value} data-testid="db-rule-pick" onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}>
        {shown}
      </button>
      {anchor && kind === 'option' && (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') && (
        <OptionPicker prop={prop} value={value ?? null} label={prop.name} anchor={anchor} m={m} single fixed extra={extra} onWrite={(v) => onChange(v ?? undefined)} onClose={close} />
      )}
      {anchor && kind === 'person' && (
        <PeoplePicker
          value={typeof value === 'string' ? [value] : []}
          limit={1}
          label={prop.name}
          anchor={anchor}
          extra={me}
          names={env.names}
          onWrite={one}
          onClose={close}
        />
      )}
      {anchor && kind === 'page' && prop.type === 'relation' && (
        <RelationPicker prop={{ ...prop, config: { ...prop.config, limit: 1 } }} value={typeof value === 'string' ? [value] : []} label={prop.name} anchor={anchor} onWrite={one} onClose={close} />
      )}
    </>
  );
}

/** The value editor of a rule's (inner) condition. */
function ValueEditor({ env, prop, condition, value, onChange }: { env: RuleEnv; prop: PropertyDef; condition: ConditionName; value: unknown; onChange(v: unknown): void }) {
  const m = useT();
  const f = m.database.filters;
  const type = env.types.get(prop.id);
  // A masked value, before any editor is chosen: shown, never edited or replaced (P5-R41, review I2).
  if (isHiddenValue(value)) {
    return (
      <span className="db-rule-hidden" data-testid="db-rule-hidden">
        {hiddenText(m, prop, type)}
      </span>
    );
  }
  const kind = valueKind(prop, condition, type);
  switch (kind) {
    case 'none':
      return null;
    case 'text':
    case 'number':
      return <TextValue value={value} number={kind === 'number'} label={f.value} onChange={onChange} />;
    case 'page':
      // Only a relation has a database to pick pages from; a page formula's value is typed.
      if (prop.type !== 'relation') return <TextValue value={value} number={false} label={f.value} onChange={onChange} />;
      return <PickedValue env={env} prop={prop} value={value} onChange={onChange} />;
    case 'date':
      if (condition === 'between') {
        const r = (value && typeof value === 'object' ? value : {}) as { start?: unknown; end?: unknown };
        // A range needs both ends: until then it holds what is chosen and sends nothing.
        const set = (part: 'start' | 'end', v: unknown) => onChange({ ...r, [part]: v });
        return (
          <span className="db-rule-range">
            <DayValue value={r.start} label={m.database.groups.start} onChange={(v) => set('start', v)} />
            <DayValue value={r.end} label={m.database.groups.end} onChange={(v) => set('end', v)} />
          </span>
        );
      }
      return <DayValue value={value} label={f.value} onChange={onChange} />;
    case 'checkbox':
      return (
        <select className="text-input db-rule-select" aria-label={f.value} value={value === false ? 'false' : 'true'} onChange={(e) => onChange(e.currentTarget.value === 'true')}>
          <option value="true">{m.database.rollup.functions.checked}</option>
          <option value="false">{m.database.rollup.functions.unchecked}</option>
        </select>
      );
    default:
      return <PickedValue env={env} prop={prop} value={value} onChange={onChange} />;
  }
}

/** The rule's "⋯": Filtreyi sil, and in the advanced editor Gruba dönüştür. */
function RuleMenu({ onRemove, onTurnIntoGroup, canTurnIntoGroup }: { onRemove(): void; onTurnIntoGroup?: () => void; canTurnIntoGroup?: boolean }) {
  const m = useT();
  const f = m.database.filters;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="icon-button db-rule-more"
        aria-label={f.ruleMenu}
        title={f.ruleMenu}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        data-testid="db-rule-more"
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <Ellipsis size={16} aria-hidden />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={f.ruleMenu} placement="bottom-end" width={220}>
          <MenuItem
            icon={<Trash2 size={16} />}
            label={f.delete}
            danger
            onSelect={() => {
              setAnchor(null);
              onRemove();
            }}
          />
          {onTurnIntoGroup && (
            <MenuItem
              icon={<GitFork size={16} />}
              label={f.turnIntoGroup}
              disabled={!canTurnIntoGroup}
              onSelect={() => {
                setAnchor(null);
                onTurnIntoGroup();
              }}
            />
          )}
        </Popover>
      )}
    </>
  );
}

export function FilterRule(props: {
  env: RuleEnv;
  condition: Condition;
  /** A chip's popover (the property as its heading) or a row of the advanced editor (the property a choice). */
  layout: 'popover' | 'row';
  onChange(c: Condition): void;
  onRemove(): void;
  onTurnIntoGroup?: () => void;
  canTurnIntoGroup?: boolean;
  /** A new rule on this property (the advanced editor's property choice). */
  onProperty?: (prop: PropertyDef) => void;
}) {
  const m = useT();
  const f = m.database.filters;
  const id = useId();
  const locale = useLocale();
  const people = usePeople();
  const titles = useTitles();
  const { env, condition: c } = props;
  const menu = <RuleMenu onRemove={props.onRemove} onTurnIntoGroup={props.onTurnIntoGroup} canTurnIntoGroup={props.canTurnIntoGroup} />;
  // A rule on a timestamp (Plan 4's API) or on a property gone from the schema: its text, read-only, removable (review M6).
  const prop = 'property' in c ? env.byId.get(c.property) : undefined;
  if (!prop || !('property' in c)) {
    return (
      <div className={`db-rule db-rule-${props.layout}`} data-testid="db-rule">
        <span className="db-muted">{ruleText(m, locale, env, people, titles, c) || f.conditions[c.condition]}</span>
        {menu}
      </div>
    );
  }
  const hidden = isHiddenValue(c.value) || isHiddenValue(c.rollup?.value);
  const listRollup = isListRollup(prop);
  const conditions = listRollup ? (['is_empty', 'is_not_empty'] as ConditionName[]) : conditionsFor(prop, env.types.get(prop.id));
  const selected = c.rollup ? `q:${c.rollup.quantifier}` : c.condition;
  const onCondition = (v: string) => {
    if (v.startsWith('q:')) {
      const quantifier = v.slice(2) as Quantifier;
      const inner = c.rollup ?? { quantifier, condition: 'contains' as ConditionName };
      props.onChange({ property: c.property, condition: inner.condition, rollup: { ...inner, quantifier } });
      return;
    }
    props.onChange(c.rollup ? { property: c.property, condition: v as ConditionName } : withCondition(env, c, v as ConditionName));
  };

  const conditionSelect = (
    <select
      id={`${id}-condition`}
      className="text-input db-rule-select"
      aria-label={f.condition}
      data-testid="db-rule-condition"
      value={selected}
      // A masked value is kept as it is: its condition is the key the server restores it by.
      disabled={hidden}
      onChange={(e) => onCondition(e.currentTarget.value)}
    >
      {listRollup &&
        ROLLUP_QUANTIFIERS.map((q) => (
          <option key={q} value={`q:${q}`}>
            {f.quantifiers[q]}
          </option>
        ))}
      {conditions.map((x) => (
        <option key={x} value={x}>
          {f.conditions[x]}
        </option>
      ))}
    </select>
  );
  const innerSelect = c.rollup && (
    <select
      className="text-input db-rule-select"
      aria-label={f.condition}
      value={c.rollup.condition}
      disabled={hidden}
      onChange={(e) => {
        const condition = e.currentTarget.value as ConditionName;
        props.onChange(withCondition(env, c, condition));
      }}
    >
      {ANY_FILTER_CONDITIONS.map((x) => (
        <option key={x} value={x}>
          {f.conditions[x]}
        </option>
      ))}
    </select>
  );
  const value = (
    <ValueEditor
      env={env}
      prop={prop}
      condition={c.rollup ? c.rollup.condition : c.condition}
      value={c.rollup ? c.rollup.value : c.value}
      onChange={(v) => {
        if (c.rollup) {
          const { value: _old, ...inner } = c.rollup;
          props.onChange({ ...c, rollup: v === undefined ? inner : { ...inner, value: v } });
          return;
        }
        const { value: _old, ...rest } = c;
        props.onChange(v === undefined ? rest : { ...rest, value: v });
      }}
    />
  );

  if (props.layout === 'popover') {
    return (
      <div className="db-rule db-rule-popover" data-testid="db-rule" data-property={prop.id}>
        <div className="db-rule-head">
          <PropertyName prop={prop} />
          {conditionSelect}
          {menu}
        </div>
        {innerSelect}
        <div className="db-rule-value">{value}</div>
      </div>
    );
  }
  return (
    <div className="db-rule db-rule-row" data-testid="db-rule" data-property={prop.id}>
      <select
        className="text-input db-rule-select db-rule-property"
        aria-label={f.property}
        data-testid="db-rule-property"
        value={prop.id}
        disabled={hidden}
        onChange={(e) => {
          const next = env.byId.get(e.currentTarget.value);
          if (next) props.onProperty?.(next);
        }}
      >
        {env.properties.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      {conditionSelect}
      {innerSelect}
      <div className="db-rule-value">{value}</div>
      {menu}
    </div>
  );
}
