// Invented data only. Three databases for the formula tests: "Görevler" (the formula's own rows)
// relates to "Değerlendirmeler", which relates to "Notlar". The first two both have a property
// named "Eski".
import type { Computed, PropertyDef, Schema } from '../../src/database';
import { newEvalCtx, type EvalCtx, type EvalRow } from '../../src/formula';

export const OWN = 'f0000000-0000-4000-8000-00000000000a';
export const OTHER = 'f0000000-0000-4000-8000-00000000000b';
export const THIRD = 'f0000000-0000-4000-8000-00000000000c';

const NUMBER_CFG = { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } as const;
const DATE_CFG = { date_format: 'full', time_format: '24' } as const;

export const OWN_PROPS = {
  title: { id: 'title', name: 'Ad', type: 'title', config: {} },
  adet: { id: 'adet0001', name: 'Adet', type: 'number', config: NUMBER_CFG },
  fiyat: { id: 'fiyat001', name: 'Fiyat', type: 'number', config: NUMBER_CFG },
  bos: { id: 'bos00001', name: 'Boş', type: 'number', config: NUMBER_CFG },
  a: { id: 'aaaa0001', name: 'A', type: 'number', config: NUMBER_CFG },
  eski: { id: 'eski0001', name: 'Eski', type: 'rich_text', config: {} },
  ilgili: { id: 'ilgili01', name: 'İlgili', type: 'relation', config: { target: OTHER, partner: null, limit: null } },
  toplam: { id: 'toplam01', name: 'Toplam puan', type: 'rollup', config: { relation: 'ilgili01', target: 'puan0001', function: 'sum' } },
  sonTarih: { id: 'sontar01', name: 'Son tarih', type: 'rollup', config: { relation: 'ilgili01', target: 'tarih001', function: 'earliest_date' } },
  /** The "Notlar" pages of the related rows, in one list. */
  bagli: { id: 'bagli001', name: 'Bağlı notlar', type: 'rollup', config: { relation: 'ilgili01', target: 'sonraki1', function: 'show_original' } },
  /** A formula whose value is the related pages. */
  ilgililer: { id: 'ilgfor01', name: 'İlgililer', type: 'formula', config: { expression: 'prop("İlgili")' } },
} as const satisfies Record<string, PropertyDef>;

export const OTHER_PROPS = {
  title: { id: 'title', name: 'Başlık', type: 'title', config: {} },
  puan: { id: 'puan0001', name: 'Puan', type: 'number', config: NUMBER_CFG },
  eski: { id: 'eski0002', name: 'Eski', type: 'rich_text', config: {} },
  tarih: { id: 'tarih001', name: 'Tarih', type: 'date', config: DATE_CFG },
  sonraki: { id: 'sonraki1', name: 'Sonraki', type: 'relation', config: { target: THIRD, partner: null, limit: null } },
} as const satisfies Record<string, PropertyDef>;

export const THIRD_PROPS = {
  title: { id: 'title', name: 'Not adı', type: 'title', config: {} },
  not: { id: 'not00001', name: 'Not', type: 'number', config: NUMBER_CFG },
} as const satisfies Record<string, PropertyDef>;

export const SCHEMAS: ReadonlyMap<string, Schema> = new Map([
  [OWN, { properties: Object.values(OWN_PROPS) as PropertyDef[], sub_items: null }],
  [OTHER, { properties: Object.values(OTHER_PROPS) as PropertyDef[], sub_items: null }],
  [THIRD, { properties: Object.values(THIRD_PROPS) as PropertyDef[], sub_items: null }],
]);

export const ROW = 'c0000000-0000-4000-8000-000000000001';
export const RELATED = ['c0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000003'] as const;

/** Computed values by row id and property id; rows not listed are not visible (`page()` is null). */
export type Values = Record<string, { db: string; props: Record<string, Computed> }>;

export function evalCtx(values: Values = {}, rowId = ROW): EvalCtx {
  const rows = new Map<string, EvalRow>(Object.entries(values).map(([id, r]) => [id, { id, db: r.db }]));
  return newEvalCtx({
    row: rows.get(rowId) ?? { id: rowId, db: OWN },
    now: Date.UTC(2026, 10, 30, 9),
    tz: 'Europe/Istanbul',
    page: (id) => rows.get(id) ?? null,
    user: () => null,
    email: () => null,
    propValue: (row, propId) => values[row.id]?.props[propId] ?? { t: 'empty' },
  });
}
