import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPeople, readPeopleOverrides } from '../src/transform/people';
import { indexDataSources, transformSchema } from '../src/transform/schema';
import { rowMeta, transformValues } from '../src/transform/values';
import { mapOptionId } from '../src/transform/options';
import { createTransformCtx, TransformError, type TransformCtx } from '../src/transform/context';
import { DB_TASKS, HOSTED_URL, MIGRATED_PROJECT, NOTION_USERS, OPT, PROJECTS, RELATION_ITEMS, ROW, ROW_ID, TASKS, UNMIGRATED_PAGE, USERS } from './fixtures/notion-databases';

// Task 8: row values (F33 read side), people (F47), relations outside the extract, files,
// unique numbers (F11) and row metadata.

const ERN = {
  ayse: 'e0000000-0000-4000-8000-0000000000a1',
  bora: 'e0000000-0000-4000-8000-0000000000b2',
  botPlaceholder: 'e0000000-0000-4000-8000-0000000000c3',
  gonePlaceholder: 'e0000000-0000-4000-8000-0000000000d4',
};
const project = (n: number) => `c2000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function setup(): { ctx: TransformCtx; schema: ReturnType<typeof transformSchema>['full'] } {
  const migrated = new Set([ROW_ID, MIGRATED_PROJECT, ...Array.from({ length: 30 }, (_, i) => project(i + 1))]);
  const people = new Map([
    [USERS.ayse, ERN.ayse],
    [USERS.bora, ERN.bora],
    [USERS.bot, ERN.botPlaceholder],
    [USERS.gone, ERN.gonePlaceholder],
  ]);
  const ctx = createTransformCtx({ origin: 'https://ernation.test', migrated, people });
  indexDataSources([TASKS, PROJECTS], ctx);
  return { ctx, schema: transformSchema(TASKS, ctx).full };
}
const dropped = (ctx: TransformCtx) => ctx.report.items().filter((i) => i.what === 'relation:target_missing' && i.object === ROW_ID);

describe('buildPeople', () => {
  it('people map to ErNation ids, a people.json override wins, and a bot maps to its placeholder', () => {
    const out = buildPeople(NOTION_USERS, { map: { [USERS.bora]: ERN.bora }, placeholders: [] });
    expect(out).toEqual([
      { notion_id: USERS.ayse, email: 'ayse@ernation.test', name: 'Ayşe', avatar_url: null, bot: false },
      { notion_id: USERS.bora, email: 'bora.k@ernation.test', name: 'Bora', avatar_url: 'https://cdn.ernation.test/b.png', bot: false, user_id: ERN.bora },
      { notion_id: USERS.bot, email: null, name: 'Atlas', avatar_url: null, bot: true, accept_placeholder: true },
    ]);
    const { ctx, schema } = setup();
    expect(transformValues(ROW, schema, ctx).pp1).toEqual([ERN.ayse, ERN.bora, ERN.botPlaceholder]);
  });

  it('people.json is read when present; no file is no override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrate-people-'));
    try {
      expect(readPeopleOverrides(join(dir, 'people.json'))).toEqual({ map: {}, placeholders: [] });
      writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: { [USERS.bora]: ERN.bora }, placeholders: [USERS.gone] }));
      expect(readPeopleOverrides(join(dir, 'people.json'))).toEqual({ map: { [USERS.bora]: ERN.bora }, placeholders: [USERS.gone] });
      writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: { [USERS.bora]: 7 } }));
      expect(() => readPeopleOverrides(join(dir, 'people.json'))).toThrow(/people\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a person the user accepts by name becomes a placeholder', () => {
    const out = buildPeople(NOTION_USERS.slice(0, 1), { map: {}, placeholders: [USERS.ayse] });
    expect(out[0]).toMatchObject({ notion_id: USERS.ayse, accept_placeholder: true });
  });
});

describe('transformValues', () => {
  it('a relation to an unmigrated page is dropped and reported', () => {
    const { ctx, schema } = setup();
    expect(transformValues(ROW, schema, ctx).rel2).toEqual([MIGRATED_PROJECT]);
    expect(dropped(ctx)).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'relation:target_missing', detail: `rel2→${UNMIGRATED_PAGE}` }]);
  });

  it('a 30-item relation keeps 30 ids from property items', () => {
    const { ctx, schema } = setup();
    expect(transformValues(ROW, schema, ctx).rel1).toHaveLength(25);
    const values = transformValues(ROW, schema, ctx, { rel1: RELATION_ITEMS });
    expect(values.rel1).toEqual(Array.from({ length: 30 }, (_, i) => project(i + 1)));
  });

  it('an uploaded file becomes ernfile:<key>, an external file keeps its URL', () => {
    const { ctx, schema } = setup();
    const key = createHash('sha256').update(HOSTED_URL.split('?')[0]!).digest('hex');
    expect(transformValues(ROW, schema, ctx).fl1).toEqual([
      { name: 'plan.pdf', url: `ernfile:${key}` },
      { name: 'logo', url: 'https://cdn.ernation.test/logo.png' },
    ]);
  });

  it('formula and rollup values are not written', () => {
    const { ctx, schema } = setup();
    const values = transformValues(ROW, schema, ctx);
    for (const id of ['ru1', 'fx1', 'fx2', 'uid1', 'ct1', 'cby1', 'et1', 'btn1']) expect(values, id).not.toHaveProperty(id);
    expect(Object.keys(values).sort()).toEqual(['cb1', 'dt1', 'em1', 'fl1', 'ms1', 'nt%3Ax', 'ph1', 'pp1', 'pr%40c', 'rel1', 'rel2', 'sel1', 'st1', 'title', 'url1'].sort());
    expect(values.title).toBe('Menüyü bitir');
    expect(values.dt1).toEqual({ start: '2026-03-14T09:30', end: null, tz: 'Europe/Istanbul' });
  });

  it('option values use the mapped ids', () => {
    const { ctx, schema } = setup();
    const values = transformValues(ROW, schema, ctx);
    expect(values.sel1).toBe(mapOptionId(OPT.high));
    expect(values.st1).toBe(mapOptionId(OPT.doing));
    expect(values.ms1).toEqual([mapOptionId(OPT.tagA)]);
  });

  it('a text over 20,000 characters is left out and reported text:too_long', () => {
    const { ctx, schema } = setup();
    const long = Array.from({ length: 11 }, () => ({ type: 'text', text: { content: 'x'.repeat(2000), link: null }, plain_text: 'x'.repeat(2000), href: null }));
    const row = { ...ROW, properties: { ...ROW.properties, Notlar: { id: 'nt%3Ax', type: 'rich_text', rich_text: long } } };
    expect(transformValues(row, schema, ctx)).not.toHaveProperty('nt%3Ax');
    expect(ctx.report.items().filter((i) => i.what === 'text:too_long')).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'text:too_long', detail: 'nt%3Ax' }]);
  });

  it('a person no mapping knows stops the transform', () => {
    const { ctx, schema } = setup();
    ctx.people.delete(USERS.bora);
    expect(() => transformValues(ROW, schema, ctx)).toThrow(TransformError);
  });
});

describe('rowMeta', () => {
  it('unique_num comes from the row\'s unique id', () => {
    const { ctx } = setup();
    expect(rowMeta(ROW, ctx).unique_num).toBe(7);
    const { ID: _id, ...rest } = ROW.properties;
    expect(rowMeta({ ...ROW, properties: rest }, ctx).unique_num).toBeNull();
  });

  it('edited_by of a deleted Notion user maps to a placeholder', () => {
    const { ctx } = setup();
    expect(rowMeta({ ...ROW, is_locked: true }, ctx)).toEqual({
      created_by: ERN.ayse,
      created_at: Date.parse('2026-02-01T08:15:00.000Z'),
      edited_by: ERN.gonePlaceholder,
      edited_at: Date.parse('2026-03-04T10:20:00.000Z'),
      locked: true,
      unique_num: 7,
    });
    expect(ctx.report.items().filter((i) => i.what === 'lock:unknown')).toEqual([]);
  });

  it('without is_locked a row is unlocked with one lock:unknown report per database', () => {
    const { ctx } = setup();
    expect(rowMeta(ROW, ctx).locked).toBe(false);
    rowMeta({ ...ROW, id: 'c1000000-0000-4000-8000-000000000002' }, ctx);
    expect(ctx.report.items().filter((i) => i.what === 'lock:unknown')).toEqual([{ kind: 'unsupported', object: DB_TASKS, what: 'lock:unknown' }]);
  });
});
