import {
  CALC_FUNCTIONS,
  calcAllowed,
  displayText,
  formatNumber,
  type CalcFunction,
  type Computed,
  type FType,
  type PropertyDef,
} from '@ernation/shared';
import { useState } from 'react';
import { useT, type Messages } from '../../i18n';
import { MenuDivider, MenuItem, Popover } from '../../ui/Popover';
import type { CellCtx } from '../cells';

// The calculation row of a table (Plan 5 Task 5, parity §2.12 "Alt satır hesapları"): under each
// column, and under each group, the column's calculation ("Hesapla"). The values come from the
// view's query (`calculations` over every row the filter and search keep, `groups[i].calculations`
// per group), computed by the server on the reader's masked rows (F5): never from the rows loaded
// here. With `edit`, a column's "Hesapla" menu picks the function: "Yok" and the functions its type
// allows (a formula by its result type; a status column also counts per status group, Notion's
// "Grup başına say"); the choice is saved in the view's `calculations` for everyone.

/** A status column's per-group counts (shared views `PER_GROUP_CALC_FUNCTIONS`). */
const PER_GROUP: readonly CalcFunction[] = ['count_per_group', 'percent_per_group'];
/** Reads a computed value as text (a formula's display). */
const AS_COMPUTED = { id: '', name: '', type: 'formula', config: { expression: '' } } as PropertyDef;
const PERCENT = new Set<CalcFunction>(['percent_empty', 'percent_not_empty', 'percent_checked', 'percent_unchecked', 'percent_per_group']);
/** Functions whose number is in the column's own number format (a sum of liras is liras). */
const OWN_FORMAT = new Set<CalcFunction>(['sum', 'average', 'median', 'min', 'max', 'range']);

/** The functions a column's calculation may use, in Notion's order. */
export function calcFunctionsFor(prop: PropertyDef, types: ReadonlyMap<string, FType>): CalcFunction[] {
  return [...CALC_FUNCTIONS, ...PER_GROUP].filter((fn) => calcAllowed(prop, fn, types, { perGroup: true }));
}

/** A calculation's value as the row shows it ('' for an empty one). */
export function calcText(m: Messages, fn: CalcFunction, prop: PropertyDef, value: Computed | undefined, ctx: CellCtx): string {
  if (!value) return '';
  const locale = ctx.locale;
  if (value.t === 'number') {
    if (PERCENT.has(fn)) return formatNumber(value.v, { format: 'percent', decimals: null }, locale);
    if (OWN_FORMAT.has(fn) && prop.type === 'number') return formatNumber(value.v, prop.config, locale);
    return formatNumber(value.v, { format: 'number', decimals: null }, locale);
  }
  if (value.t === 'groups') {
    const names = m.database.status.groups as Record<string, string>;
    return value.v
      .map((g) => `${names[g.key] ?? g.key}: ${PERCENT.has(fn) ? formatNumber(g.n, { format: 'percent', decimals: null }, locale) : formatNumber(g.n, { format: 'number', decimals: null }, locale)}`)
      .join(' · ');
  }
  return displayText(AS_COMPUTED, value, ctx);
}

/** One column's calculation: its function's name and value, a button opening its menu with `edit`. */
export function CalcCell(props: {
  prop: PropertyDef;
  fn: CalcFunction | undefined;
  value: Computed | undefined;
  /** The whole view's value, shown in a group's tooltip ("Bütün satırlar: …"). */
  whole?: Computed;
  ctx: CellCtx;
  types: ReadonlyMap<string, FType>;
  canEdit: boolean;
  onChange(fn: CalcFunction | null): void;
}) {
  const m = useT();
  const mt = m.database.tableView;
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const { prop, fn, ctx } = props;
  const text = fn ? calcText(m, fn, prop, props.value, ctx) : '';
  const tip = fn && props.whole ? mt.allRows(calcText(m, fn, prop, props.whole, ctx)) : undefined;
  const content = fn ? (
    <>
      <span className="db-calc-name">{m.database.rollup.functions[fn]}</span>
      <span className="db-calc-value" data-testid="db-calc-value">
        {text}
      </span>
    </>
  ) : (
    <span className="db-calc-name db-calc-empty">{mt.calculate}</span>
  );
  if (!props.canEdit) {
    return (
      <div className={`db-calc${fn ? '' : ' unset'}`} title={tip}>
        {fn && content}
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className={`db-calc${fn ? '' : ' unset'}`}
        data-testid="db-calc"
        data-property={prop.id}
        title={tip}
        aria-label={fn ? undefined : mt.calculateFor(prop.name)}
        aria-haspopup="menu"
        aria-expanded={!!open}
        onClick={(e) => setOpen(open ? null : e.currentTarget)}
      >
        {content}
      </button>
      {open && (
        <Popover anchor={open} onClose={() => setOpen(null)} role="menu" label={mt.calculateFor(prop.name)} width={220} className="db-calc-menu">
          <MenuItem
            kind="radio"
            label={mt.none}
            checked={!fn}
            onSelect={() => {
              setOpen(null);
              if (fn) props.onChange(null);
            }}
          />
          <MenuDivider />
          {calcFunctionsFor(prop, props.types).map((f) => (
            <MenuItem
              key={f}
              kind="radio"
              label={m.database.rollup.functions[f]}
              checked={fn === f}
              onSelect={() => {
                setOpen(null);
                if (fn !== f) props.onChange(f);
              }}
            />
          ))}
        </Popover>
      )}
    </>
  );
}
