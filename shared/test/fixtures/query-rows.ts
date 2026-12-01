// Invented data only. Twelve rows over the Task 1 fixture schema, plus the sub-item pair, three
// rollups and a text formula. The sub-item tree: R1 → R2, R3; R3 → R4; R5 → R6; the rest are
// top-level. Positions are out of title order on purpose, and R11/R12 share a position.
import type { Computed, PropertyDef, Schema } from '../../src/database';
import type { QueryCtx, QueryRow } from '../../src/query';
import { DB_ID, PROPS, USERS } from './database';

export { PROPS, USERS };

export const EXTRA = {
  parent: { id: 'ustoge01', name: 'Üst öğe', type: 'relation', config: { target: DB_ID, partner: 'altoge01', limit: 1 } },
  children: { id: 'altoge01', name: 'Alt öğeler', type: 'relation', config: { target: DB_ID, partner: 'ustoge01', limit: null } },
  latest: { id: 'sontesl1', name: 'Son teslim', type: 'rollup', config: { relation: 'ilgili01', target: 'teslim01', function: 'latest_date' } },
  amounts: { id: 'adetler1', name: 'Adetler', type: 'rollup', config: { relation: 'ilgili01', target: 'adet0001', function: 'show_original' } },
  perGroup: { id: 'durumlr1', name: 'Durumlar', type: 'rollup', config: { relation: 'ilgili01', target: 'durum001', function: 'count_per_group' } },
  code: { id: 'kod00001', name: 'Kod', type: 'formula', config: { expression: 'prop("Ad")' } },
} as const satisfies Record<string, PropertyDef>;

const ALL = [...(Object.values(PROPS) as PropertyDef[]), ...(Object.values(EXTRA) as PropertyDef[])];
/** With sub-items: results come in tree order. */
export const TREE_SCHEMA: Schema = { properties: ALL, sub_items: { parent: 'ustoge01', children: 'altoge01' } };
/** The same properties without sub-items: results are one flat sorted list. */
export const FLAT_SCHEMA: Schema = { properties: ALL, sub_items: null };

/** A page the viewer cannot see: not in `qctx().titles`. */
export const HIDDEN_PAGE = 'e0000000-0000-4000-8000-0000000000ff';

export const R = Array.from({ length: 12 }, (_, i) => `d0000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, '0')}`);
const r = (n: number) => R[n - 1]!;

const n = (v: number): Computed => ({ t: 'number', v });
const text = (v: string): Computed => ({ t: 'text', v });
const day = (start: string, end: string | null = null, tz: string | null = null) => ({ start, end, tz });
const at = (iso: string) => Date.parse(iso);
const FILE = { name: 'plan.pdf', url: '/api/files/7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f/c0000000-0000-4000-8000-000000000009' };

type Spec = {
  title: string;
  position: string;
  created: string;
  edited: string;
  parent?: number;
  values?: Record<string, unknown>;
  computed?: Record<string, Computed>;
};

const SPECS: Spec[] = [
  {
    title: 'Cam', position: 'a5', created: '2026-11-02T09:00:00Z', edited: '2026-11-29T10:00:00Z',
    values: { adet0001: 2, oncelik1: 'opt-yuks', durum001: 'st-surer', etiket01: ['tag-tasa', 'tag-test'], teslim01: day('2026-12-01'), sorumlu1: [USERS[0].id], ekler001: [FILE], onayli01: true, ilgili01: [R[1]!, HIDDEN_PAGE] },
    computed: { tutar001: n(4), adetler1: { t: 'list', v: [n(3), n(5)] }, sontesl1: { t: 'date', v: day('2026-12-05') } },
  },
  {
    title: 'Çiçek', position: 'a2', created: '2026-11-03T09:00:00Z', edited: '2026-11-28T20:00:00Z', parent: 1,
    values: { adet0001: 15, oncelik1: 'opt-orta', durum001: 'st-basla', etiket01: ['tag-tasa'], teslim01: day('2026-11-29'), sorumlu1: [USERS[1].id], onayli01: false },
    computed: { tutar001: n(30), adetler1: { t: 'list', v: [n(1)] }, sontesl1: { t: 'date', v: day('2026-11-20') } },
  },
  {
    title: 'Dere', position: 'a9', created: '2026-11-04T09:00:00Z', edited: '2026-11-30T08:00:00Z', parent: 1,
    values: { adet0001: 5, oncelik1: 'opt-dusu', durum001: 'st-bitti', etiket01: ['tag-yazi'], teslim01: day('2026-12-15'), sorumlu1: [USERS[0].id, USERS[1].id], ilgili01: [HIDDEN_PAGE] },
    computed: { tutar001: n(10), adetler1: { t: 'list', v: [] }, sontesl1: { t: 'date', v: day('2026-12-31') } },
  },
  {
    title: 'İstanbul ofisi', position: 'a1', created: '2026-11-05T09:00:00Z', edited: '2026-11-20T08:00:00Z', parent: 3,
    values: { adet0001: 40, durum001: 'st-iptal', teslim01: day('2026-11-10'), sorumlu1: [USERS[2].id], onayli01: true },
    computed: { tutar001: n(80), adetler1: { t: 'list', v: [n(6), n(7)] }, sontesl1: { t: 'date', v: day('2026-12-03T10:00', null, 'Europe/Istanbul') } },
  },
  {
    title: 'Ankara', position: 'a0', created: '2026-11-06T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 150, oncelik1: 'opt-yuks', durum001: 'st-surer', teslim01: day('2026-11-25', '2026-12-02'), ekler001: [FILE] },
    computed: { tutar001: n(300) },
  },
  {
    title: 'cep', position: 'a3', created: '2026-11-07T09:00:00Z', edited: '2026-11-20T08:00:00Z', parent: 5,
    values: { adet0001: -5, oncelik1: 'opt-dusu', durum001: 'st-basla', teslim01: day('2027-01-04') },
    computed: { tutar001: n(-10) },
  },
  {
    title: 'Bina', position: 'a4', created: '2026-11-08T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 8, oncelik1: 'opt-orta', durum001: 'st-bitti', teslim01: day('2026-12-01T09:00', null, 'Europe/Istanbul'), sorumlu1: [USERS[3].id] },
    computed: { tutar001: n(16) },
  },
  {
    title: 'Zeytin', position: 'a6', created: '2026-11-09T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 25, durum001: 'st-basla' },
    computed: { tutar001: n(50) },
  },
  { title: '', position: 'a7', created: '2026-11-10T09:00:00Z', edited: '2026-11-20T08:00:00Z', values: { oncelik1: 'opt-yuks', durum001: 'st-surer' } },
  {
    title: 'Elma', position: 'a8', created: '2026-11-11T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 60, oncelik1: 'opt-dusu', durum001: 'st-bitti' },
    computed: { tutar001: n(120) },
  },
  {
    title: 'Fener', position: 'aA', created: '2026-11-12T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 3, oncelik1: 'opt-orta', durum001: 'st-basla' },
    computed: { tutar001: n(6) },
  },
  {
    title: 'Göl', position: 'aA', created: '2026-11-01T09:00:00Z', edited: '2026-11-20T08:00:00Z',
    values: { adet0001: 99, durum001: 'st-basla' },
    computed: { tutar001: n(198) },
  },
];

export const QUERY_ROWS: QueryRow[] = SPECS.map((s, i) => ({
  id: R[i]!,
  title: s.title,
  position: s.position,
  created_at: at(s.created),
  created_by: USERS[i % 2]!.id,
  edited_at: at(s.edited),
  edited_by: USERS[(i + 1) % 2]!.id,
  unique_num: i + 1,
  values: s.values ?? {},
  computed: { ...(s.title ? { kod00001: text(s.title) } : {}), ...s.computed },
  parent_item: s.parent ? r(s.parent) : null,
}));

/** Row numbers (1-based) → ids, for readable expectations. */
export const ids = (...nums: number[]) => nums.map(r);
/** Ids → row numbers (1-based). */
export const nums = (list: readonly { id: string }[] | readonly string[]) =>
  list.map((x) => R.indexOf(typeof x === 'string' ? x : x.id) + 1);

/** 2026-11-30T22:30Z: already 1 December (a Tuesday) in Istanbul, still 30 November (a Monday) in UTC. */
export const NOW = Date.parse('2026-11-30T22:30:00Z');

export function qctx(over: Partial<QueryCtx> = {}): QueryCtx {
  return {
    now: NOW,
    tz: 'Europe/Istanbul',
    week_start: 'monday',
    locale: 'tr',
    me: USERS[0].id,
    users: new Map(USERS.map((u) => [u.id, { name: u.name }])),
    titles: new Map(SPECS.map((s, i) => [R[i]!, s.title])),
    ...over,
  };
}
