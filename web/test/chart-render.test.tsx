// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultView, type FullView, type Schema } from '@ernation/shared';
import type { QueryGroup } from '../src/api';
import { ChartView } from '../src/database/chart/Chart';
import type { DbState, DbStore } from '../src/database/db-store';
import { setLocale } from '../src/i18n';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// The chart on screen (Task 7 review M5, M6, M11): a hover or arrow step redraws only the overlay,
// not the marks; the tooltip is read out only when the keyboard moved it, with its share in the
// app's language; groups whose values are all 0 still draw.

const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'durum', name: 'Durum', type: 'select', config: { options: [{ id: 'a', name: 'Açık', color: 'blue' }, { id: 'b', name: 'Kapalı', color: 'green' }] } },
    { id: 'metin', name: 'Metin', type: 'rich_text', config: {} },
  ],
  sub_items: null,
} as Schema;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const store = { dbId: 'db', updateViews: async () => [] } as unknown as DbStore;
const state = (view: FullView, groups: QueryGroup[], subGroups: QueryGroup[] = []): DbState =>
  ({ status: 'ready', view, views: [view], groups, subGroups, groupsTruncated: false, subGroupsTruncated: false, calculations: {}, people: {} }) as unknown as DbState;
const ctx = (locale: 'tr' | 'en') => ({ m: locale === 'tr' ? tr : en, locale, tz: 'Europe/Istanbul', now: 0, users: new Map(), titles: new Map() });

function render(view: FullView, groups: QueryGroup[], subGroups: QueryGroup[] = [], locale: 'tr' | 'en' = 'tr', onRender?: (phase: string, ms: number) => void) {
  act(() => setLocale(locale));
  const tree = <ChartView store={store} state={state(view, groups, subGroups)} schema={SCHEMA} canEdit={false} ctx={ctx(locale)} />;
  act(() => root.render(onRender ? <Profiler id="chart" onRender={(_id, phase, ms) => onRender(phase, ms)}>{tree}</Profiler> : tree));
}
const svg = () => host.querySelector<SVGSVGElement>('[data-testid="chart-svg"]')!;
const key = (k: string) => act(() => void svg().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
const live = () => host.querySelector('[data-testid="chart-live"]')!.textContent;

describe('ChartView', () => {
  it('reads out the tooltip on arrow moves only, with the share in the app language', () => {
    const view = defaultView('chart', SCHEMA, { id: 'c', name: 'Grafik' });
    render(view, [{ key: 'a', count: 1 }, { key: 'b', count: 3 }]);
    act(() => void svg().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 150, clientY: 100 })));
    expect(host.querySelector('[data-testid="chart-tooltip"]')).not.toBeNull();
    expect(live()).toBe('');
    act(() => void svg().dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    act(() => void svg().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    key('ArrowRight');
    expect(live()).toBe('Açık, 1 (%25)');
    key('ArrowRight');
    expect(live()).toBe('Kapalı, 3 (%75)');
    act(() => void svg().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    render(view, [{ key: 'a', count: 1 }, { key: 'b', count: 3 }], [], 'en');
    key('ArrowRight');
    expect(live()).toBe('Açık, 1 (25%)');
  });

  it('groups whose values are all 0 draw zero-height bars, not "no data" (review M11)', () => {
    const view = defaultView('chart', SCHEMA, { id: 'c', name: 'Grafik' });
    render({ ...view, group_settings: { ...view.group_settings, hide_empty: false } }, [{ key: 'a', count: 0 }, { key: 'b', count: 0 }]);
    expect(host.querySelector('[data-testid="chart-empty"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="chart-category"]')).toHaveLength(2);
  });

  it('in one colour, stacks differ by shade and the legend swatches match them (review M3)', () => {
    const base = defaultView('chart', SCHEMA, { id: 'c', name: 'Grafik' });
    const view = { ...base, group_by: { property: 'metin' }, sub_group_by: { property: 'durum' }, chart: { ...base.chart!, colors: 'purple' as const } } as FullView;
    render(view, [{ key: 'x', count: 2, cells: [{ key: 'a', count: 1 }, { key: 'b', count: 1 }] }], [{ key: 'a', count: 1 }, { key: 'b', count: 1 }]);
    const shade = (el: Element) => (el as SVGElement).style.fillOpacity;
    const bars = [...host.querySelectorAll('[data-testid="chart-bar"]')];
    expect(bars.map((b) => b.getAttribute('fill'))).toEqual(['var(--chart-purple)', 'var(--chart-purple)']);
    expect(bars.map(shade)).toEqual(['1', '0.7']);
    expect([...host.querySelectorAll('[data-testid="chart-legend"] .chart-swatch')].map(shade)).toEqual(['1', '0.7']);
  });

  it('an arrow step on 200 groups × 50 stacks redraws the overlay, not the 10,000 bars (review M5)', () => {
    const view = { ...defaultView('chart', SCHEMA, { id: 'c', name: 'Grafik' }), group_by: { property: 'metin' }, sub_group_by: { property: 'durum' } } as FullView;
    const subs = Array.from({ length: 50 }, (_, j) => ({ key: `s${j}`, count: 200 }));
    const groups = Array.from({ length: 200 }, (_, i) => ({ key: `g${i}`, count: 50, cells: subs.map((s) => ({ key: s.key, count: 1 })) }));
    const times: { phase: string; ms: number }[] = [];
    render(view, groups, subs, 'tr', (phase, ms) => times.push({ phase, ms }));
    expect(host.querySelectorAll('[data-testid="chart-bar"]')).toHaveLength(10_000);
    for (let i = 0; i < 5; i++) key('ArrowRight');
    const update = Math.max(...times.filter((t) => t.phase === 'update').map((t) => t.ms));
    const first = times.find((t) => t.phase === 'mount')!.ms;
    // The memoized drawing is skipped: an arrow step costs a small part of the first render.
    // Measured (jsdom, M-series Mac): mount 271 ms, an arrow step ≤ 3 ms (117 ms before the drawing was memoized).
    expect(update).toBeLessThan(first / 5);
  });
});
