import { env } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { dbHelpers, ops, pid, query as dbQuery, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, type Who } from './helpers';

// The full table's queries (Plan 5 Task 5, fix round 1): an ids read answers every entry of the
// rows it names (a row in two groups is two entries, P5-R63); a list or date rollup's column
// calculation and a status column's per-group counts run on the reader's masked rows (P5-R12).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@tablo-sorgu.test');
  ali = await newUser(owner, 'ali@tablo-sorgu.test', 'member');
  bea = await newUser(owner, 'bea@tablo-sorgu.test', 'member');
  ts = await createTeamspace(owner, 'Tablo sorgu alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
type Computed = { t: string; v?: unknown };
type Answer = { total: number; rows: { id: string; group?: string }[]; calculations: Record<string, Computed>; groups?: { key: string; count: number; calculations?: Record<string, Computed> }[]; next_cursor: string | null };
const query = (who: Who, db: string, body: Record<string, unknown> = {}) => dbQuery<Answer>(who, db, body);
const n = (v: number) => ({ t: 'number', v });

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('ids reads of rows in several groups (P5-R63)', () => {
  it('an ids read of 150 rows in two groups each answers 300 entries, none dropped', async () => {
    const { id: db, schema } = await newDb(ali, 'İki grup', [{ name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'A', color: 'red' }, { name: 'B', color: 'blue' }] } }]);
    const tags = schema.properties.find((p) => p.name === 'Etiketler') as { id: string; config: { options: { id: string }[] } };
    const [a, b] = tags.config.options.map((o) => o.id);
    const made: { id: string }[] = [];
    for (let i = 0; i < 150; i += 20) made.push(...(await rows(ali, db, Array.from({ length: Math.min(20, 150 - i) }, (_, k) => ({ title: `Satır ${i + k}`, values: { [tags.id]: [a, b] } })))));
    const body = { group_by: { property: tags.id }, ids: made.map((r) => r.id), page_size: 100 };
    const got = await query(ali, db, body);
    expect(got.rows).toHaveLength(300);
    expect(got.rows.filter((r) => r.group === a)).toHaveLength(150);
    expect(got.rows.filter((r) => r.group === b)).toHaveLength(150);
    expect(got.next_cursor).toBeNull();
  });
});

describe('calculations on masked rows (P5-R12)', () => {
  it('a list rollup counts only the related pages the reader sees; a date rollup gives the date functions', async () => {
    const { id: projeler, schema: s0 } = await newDb(ali, 'Projeler (rollup)', [{ name: 'Bitiş', type: 'date' }], [[bea, 'view']]);
    const bitis = pid(s0, 'Bitiş');
    const [acik, gizli] = await rows(ali, projeler, [
      { title: 'Açık Proje', values: { [bitis]: { start: '2026-12-01', end: null, tz: null } } },
      { title: 'Gizli Proje', values: { [bitis]: { start: '2026-12-20', end: null, tz: null } } },
    ]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler (rollup)', [], [[bea, 'view']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    const proje = pid(s1, 'Proje');
    const s2 = await ops(ali, db, [
      { op: 'add', property: { name: 'Adlar', type: 'rollup', config: { relation: proje, target: 'title', function: 'show_original' } } },
      { op: 'add', property: { name: 'Son', type: 'rollup', config: { relation: proje, target: bitis, function: 'latest_date' } } },
    ]);
    const adlar = pid(s2, 'Adlar');
    const son = pid(s2, 'Son');
    await rows(ali, db, [
      { title: 'Görev 1', values: { [proje]: [acik!.id] } },
      { title: 'Görev 2', values: { [proje]: [gizli!.id] } },
      { title: 'Görev 3', values: {} },
    ]);
    const body = { calculations: { [adlar]: 'count_values', [son]: 'latest_date' } };
    const mine = await query(ali, db, body);
    expect(mine.calculations[adlar]).toEqual(n(2));
    expect(mine.calculations[son]).toMatchObject({ t: 'date', v: { start: '2026-12-20' } });
    const text = JSON.stringify(await query(bea, db, body));
    const hers = JSON.parse(text) as Answer;
    // The hidden project is no value for her: one name, and the latest date she may see.
    expect(hers.calculations[adlar]).toEqual(n(1));
    expect(hers.calculations[son]).toMatchObject({ t: 'date', v: { start: '2026-12-01' } });
    expect(text).not.toContain('2026-12-20');
    expect(text).not.toContain(gizli!.id);
  });

  it('a status column counts per group over the rows the reader sees only', async () => {
    const { id: db, schema } = await newDb(ali, 'Durumlar (gizli)', [{ name: 'Durum', type: 'status' }], [[bea, 'view']]);
    const durum = schema.properties.find((p) => p.name === 'Durum') as { id: string; config: { options: { id: string }[] } };
    const [basla, surer, bitti] = durum.config.options.map((o) => o.id);
    const made = await rows(ali, db, [
      { title: 'a', values: { [durum.id]: basla } },
      { title: 'b', values: { [durum.id]: surer } },
      { title: 'c', values: { [durum.id]: bitti } },
      { title: 'gizli', values: { [durum.id]: bitti } },
    ]);
    await ownAcl(made[3]!.id, [[ali, 'full']]);
    const body = { calculations: { [durum.id]: 'count_per_group' } };
    expect((await query(ali, db, body)).calculations[durum.id]).toEqual({ t: 'groups', v: [{ key: 'to_do', n: 1 }, { key: 'in_progress', n: 1 }, { key: 'complete', n: 2 }] });
    expect((await query(bea, db, body)).calculations[durum.id]).toEqual({ t: 'groups', v: [{ key: 'to_do', n: 1 }, { key: 'in_progress', n: 1 }, { key: 'complete', n: 1 }] });
  });
});

describe('sub-items off (Task 5 review M9, re-review M-r3)', () => {
  it('a table view with sub-items off counts only the top-level rows; any other view type keeps every row', async () => {
    const { id: db } = await newDb(ali, 'Alt öğeler kapalı', []);
    const schema = await ops(ali, db, [{ op: 'sub_items', on: true }]);
    const parent = (schema as unknown as { sub_items: { parent: string } }).sub_items.parent;
    const [top] = await rows(ali, db, [{ title: 'Üst' }]);
    await rows(ali, db, [{ title: 'Alt', values: { [parent]: [top!.id] } }, { title: 'Başka' }]);
    const add = async (view: Record<string, unknown>) => {
      const res = await (await import('./helpers')).send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'add', view: { name: 'G', ...view } }] });
      expect(res.status).toBe(200);
      return ((await res.json()) as { views: { id: string }[] }).views.at(-1)!.id;
    };
    const off = { table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'off', wrapped: [] } };
    const table = await add({ type: 'table', ...off });
    const board = await add({ type: 'list', ...off });
    expect((await query(ali, db, { view_id: table })).total).toBe(2);
    expect((await query(ali, db, { view_id: board })).total).toBe(3);
  });
});
