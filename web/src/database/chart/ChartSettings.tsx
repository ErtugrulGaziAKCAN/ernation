import {
  defaultChart,
  OPTION_COLORS,
  validateQuery,
  type ChartSettings as ChartConfig,
  type FType,
  type FullView,
  type GroupBy,
  type OptionColor,
  type PropertyDef,
  type Schema,
} from '@ernation/shared';
import { useEffect, useId, useMemo, useState } from 'react';
import { useT } from '../../i18n';
import { Popover, type Anchor } from '../../ui/Popover';
import { formulaTypesOf } from '../db-store';
import { colorName } from '../NumberSettings';
import { hideEmptyPatch, hidesEmpty, numericY, Y_FUNCTIONS } from './chart-model';

// "Grafik ayarları" (Plan 5 Task 7, `edit`): what to show (Dikey çubuk, Yatay çubuk, Çizgi, Halka,
// Sayı), the X axis (the view's group property and how it groups), the Y axis (Say, or a number
// property's, number formula's or number rollup's sum, average, median, min, max or range), the stack (the sub-group), the colour,
// the title, data labels, the legend and "Boş grupları gizle" (the view's group settings, one switch
// with the group menu's: the server drops empty groups before its cap). Each choice is one `update` of the
// view through the store (`updateViews`), saved at once like the group menu's changes.

const KINDS: readonly ChartConfig['kind'][] = ['bar_v', 'bar_h', 'line', 'donut', 'number'];
const BYS = ['option', 'group', 'relative', 'day', 'week', 'month', 'year', 'exact', 'alphabet'] as const;
type By = (typeof BYS)[number];

/** The properties a chart can group by: those the query engine groups (validateQuery), in schema order. */
export function axisProperties(schema: Schema, types: ReadonlyMap<string, FType>): PropertyDef[] {
  return schema.properties.filter((p) => validateQuery(schema, { group_by: { property: p.id } }, types).ok);
}

/** The groupings ("by") `prop` takes, the first being what it groups by when none is set. */
export function axisModes(schema: Schema, prop: string, types: ReadonlyMap<string, FType>): By[] {
  return BYS.filter((by) => validateQuery(schema, { group_by: { property: prop, by } }, types).ok);
}

export function ChartSettings(props: { anchor: Anchor; view: FullView; schema: Schema; dbId: string; onClose(): void; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mc = m.database.chart;
  const id = useId();
  const { view, schema } = props;
  const chart = view.chart ?? defaultChart();
  const types = formulaTypesOf(props.dbId, schema);
  const axes = useMemo(() => axisProperties(schema, types), [schema, types]);
  const numbers = useMemo(() => numericY(schema, types), [schema, types]);
  const modes = view.group_by ? axisModes(schema, view.group_by.property, types) : [];
  const setChart = (patch: Partial<ChartConfig>) => props.onPatch({ chart: { ...chart, ...patch } });
  const [title, setTitle] = useState(chart.title ?? '');
  useEffect(() => setTitle(chart.title ?? ''), [chart.title]);
  const commitTitle = () => {
    const next = title.trim() || null;
    if (next !== chart.title) setChart({ title: next });
  };
  const yValue = chart.y.fn === 'count' ? 'count' : `${chart.y.fn}:${chart.y.property}`;
  const field = (key: string, label: string, control: React.ReactNode) => (
    <label className="db-setting" htmlFor={`${id}-${key}`}>
      <span className="field-label">{label}</span>
      {control}
    </label>
  );
  const toggle = (key: 'data_labels' | 'legend' | 'hide_empty', label: string) => (
    <label className="db-toggle" data-testid={`chart-toggle-${key}`}>
      <span>{label}</span>
      {key === 'hide_empty' ? (
        // The group settings' switch (the group menu's too): the server drops empty groups before its cap.
        <input type="checkbox" role="switch" checked={hidesEmpty(view)} onChange={(e) => props.onPatch(hideEmptyPatch(view, e.currentTarget.checked))} />
      ) : (
        <input type="checkbox" role="switch" checked={chart[key]} onChange={(e) => setChart({ [key]: e.currentTarget.checked })} />
      )}
    </label>
  );

  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={mc.settings} placement="bottom-start" width={300} className="chart-settings">
      <div className="db-settings" data-testid="chart-settings">
        {field(
          'kind',
          mc.whatToShow,
          <select id={`${id}-kind`} className="text-input" data-testid="chart-kind" value={chart.kind} onChange={(e) => setChart({ kind: e.currentTarget.value as ChartConfig['kind'] })}>
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {mc.kinds[k]}
              </option>
            ))}
          </select>,
        )}
        {chart.kind !== 'number' &&
          field(
            'x',
            mc.xAxis,
            <select
              id={`${id}-x`}
              className="text-input"
              data-testid="chart-x"
              value={view.group_by?.property ?? ''}
              onChange={(e) => {
                const p = e.currentTarget.value;
                const group_by: GroupBy | null = p ? { property: p } : null;
                // A stack on the same property means nothing: it goes with the new axis.
                props.onPatch({ group_by, ...(group_by === null || view.sub_group_by?.property === p ? { sub_group_by: null } : {}) });
              }}
            >
              <option value="">{mc.none}</option>
              {axes.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>,
          )}
        {chart.kind !== 'number' &&
          view.group_by &&
          modes.length > 1 &&
          field(
            'by',
            mc.groupBy,
            <select
              id={`${id}-by`}
              className="text-input"
              data-testid="chart-x-by"
              value={typeof view.group_by.by === 'string' ? view.group_by.by : modes[0]}
              onChange={(e) => props.onPatch({ group_by: { property: view.group_by!.property, by: e.currentTarget.value as By } })}
            >
              {modes.map((b) => (
                <option key={b} value={b}>
                  {mc.by[b]}
                </option>
              ))}
            </select>,
          )}
        {field(
          'y',
          mc.yAxis,
          <select
            id={`${id}-y`}
            className="text-input"
            data-testid="chart-y"
            value={yValue}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === 'count') return setChart({ y: { fn: 'count', property: 'title' } });
              const [fn, property] = v.split(':') as [ChartConfig['y']['fn'], string];
              setChart({ y: { fn, property } });
            }}
          >
            <option value="count">{mc.count}</option>
            {numbers.flatMap((p) =>
              Y_FUNCTIONS.map((fn) => (
                <option key={`${fn}:${p.id}`} value={`${fn}:${p.id}`}>
                  {mc.yOf(m.database.rollup.functions[fn], p.name)}
                </option>
              )),
            )}
          </select>,
        )}
        {chart.kind !== 'number' &&
          chart.kind !== 'donut' &&
          view.group_by &&
          field(
            'stack',
            mc.stackBy,
            <select
              id={`${id}-stack`}
              className="text-input"
              data-testid="chart-stack"
              value={view.sub_group_by?.property ?? ''}
              onChange={(e) => props.onPatch({ sub_group_by: e.currentTarget.value ? { property: e.currentTarget.value } : null })}
            >
              <option value="">{mc.none}</option>
              {axes
                .filter((p) => p.id !== view.group_by!.property)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>,
          )}
        {chart.kind !== 'number' &&
          field(
            'color',
            mc.color,
            <select id={`${id}-color`} className="text-input" data-testid="chart-color" value={chart.colors} onChange={(e) => setChart({ colors: e.currentTarget.value as 'auto' | OptionColor })}>
              <option value="auto">{mc.auto}</option>
              {OPTION_COLORS.map((c) => (
                <option key={c} value={c}>
                  {colorName(m, c)}
                </option>
              ))}
            </select>,
          )}
        {field(
          'title',
          mc.title,
          <input
            id={`${id}-title`}
            className="text-input"
            data-testid="chart-title-input"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.currentTarget.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              commitTitle();
            }}
          />,
        )}
        {chart.kind !== 'number' && (
          <>
            {toggle('data_labels', mc.dataLabels)}
            {toggle('legend', mc.legend)}
            {toggle('hide_empty', mc.hideEmpty)}
          </>
        )}
      </div>
    </Popover>
  );
}
