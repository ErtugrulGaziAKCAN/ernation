// The table's sizes (Plan 5 Task 5, review M11): the column widths, the row handle's gutter, the
// nesting step and the row height are theme.css tokens. The table reads them from its own element
// (a theme or a page font may change them); DEFAULT_SIZES holds the same values for the first
// render and for tests (web/test/table-sizes.test.ts pins them to theme.css).

export type TableSizes = { title: number; col: number; add: number; gutter: number; indent: number; row: number };

export const DEFAULT_SIZES: TableSizes = { title: 280, col: 200, add: 48, gutter: 24, indent: 24, row: 33 };

/** On a phone the first (title) column is drawn at most this wide, so a second column shows beside it. */
export const PHONE_TITLE_COL = 160;

/**
 * The drawn column widths, how many columns stay frozen and where each starts (px from the table's
 * left edge). On a phone the first column is capped at PHONE_TITLE_COL and only it is frozen; the
 * view's saved widths and freezing are not changed. Elsewhere the widths are used as they are.
 */
export function tableLayout(saved: number[], frozenSetting: number, sizes: TableSizes, phone: boolean) {
  const widths = phone && saved.length > 0 ? saved.map((w, i) => (i === 0 ? Math.min(w, PHONE_TITLE_COL) : w)) : saved;
  const frozen = Math.min(phone ? Math.min(frozenSetting, 1) : frozenSetting, widths.length);
  const lefts = widths.reduce<number[]>((acc, w, i) => [...acc, (acc[i] ?? sizes.gutter) + w], [sizes.gutter]);
  const tableWidth = sizes.gutter + widths.reduce((a, b) => a + b, 0) + sizes.add;
  return { widths, frozen, lefts, tableWidth };
}

/** The theme.css token of each size. */
export const SIZE_TOKENS: Record<keyof TableSizes, string> = {
  title: '--db-title-col-width',
  col: '--db-col-width',
  add: '--db-add-col-width',
  gutter: '--db-gutter-width',
  indent: '--indent',
  row: '--db-row-height',
};

/** The sizes as `el` sees its tokens (a token missing or unreadable keeps its default). */
export function readSizes(el: Element): TableSizes {
  const style = getComputedStyle(el);
  const out = { ...DEFAULT_SIZES };
  for (const k of Object.keys(SIZE_TOKENS) as (keyof TableSizes)[]) {
    const v = parseFloat(style.getPropertyValue(SIZE_TOKENS[k]));
    if (Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

export const sameSizes = (a: TableSizes, b: TableSizes) => (Object.keys(a) as (keyof TableSizes)[]).every((k) => a[k] === b[k]);

/**
 * The nearest ancestor of `el` that scrolls vertically (the page), else the document's. The table's
 * own sideways scroller (`.db-scroll`: overflow-x auto computes overflow-y auto too) is not it.
 */
export function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = (el.closest('.db-scroll') ?? el).parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === 'auto' || o === 'scroll') return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** Where item `index` starts, in px from the list's top. */
export function offsetOf(heights: Float64Array | number, index: number): number {
  if (typeof heights === 'number') return heights * index;
  let y = 0;
  for (let i = 0; i < index; i++) y += heights[i]!;
  return y;
}
