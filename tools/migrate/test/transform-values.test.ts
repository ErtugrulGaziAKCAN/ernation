import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPeople, readPeopleOverrides, referencedUsers } from '../src/transform/people';
import { indexDataSources, transformSchema } from '../src/transform/schema';
import { rowMeta, transformRows, transformValues } from '../src/transform/values';
import { mapOptionId } from '../src/transform/options';
import { createTransformCtx, TransformError, type TransformCtx } from '../src/transform/context';
import { transformRichText } from '../src/transform/rich-text';
import { ReportSink } from '../src/report-keys';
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
    expect(Object.keys(values).sort()).toEqual(['cb1', 'dt1', 'em1', 'fl1', 'ms1', 'nt%3Ax', 'ph1', 'pl1', 'pp1', 'pr%40c', 'rel1', 'rel2', 'sel1', 'st1', 'title', 'url1'].sort());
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

describe('people the user list leaves out (P8-R64)', () => {
  const GUEST = 'a5000000-0000-4000-8000-000000000005';
  const FRIEND = 'a6000000-0000-4000-8000-000000000006';
  const NOTE_ID = 'a7000000-0000-4000-8000-000000000007';
  const mention = (id: string, name: string) => ({ type: 'mention', mention: { type: 'user', user: { object: 'user', id } }, plain_text: `@${name}`, href: null });

  it('every user id seen in the data gets a placeholder, and rowMeta maps a departed editor without seeding', () => {
    const row = { ...ROW, properties: { ...ROW.properties, Notlar: { id: 'nt%3Ax', type: 'rich_text', rich_text: [mention(GUEST, 'Misafir')] } } };
    const seen = referencedUsers(row);
    expect([...seen.keys()].sort()).toEqual([USERS.ayse, USERS.bora, USERS.bot, USERS.gone, GUEST].sort());
    const records = buildPeople(NOTION_USERS, { map: {}, placeholders: [] }, seen);
    const byId = (a: { notion_id: string }, b: { notion_id: string }) => (a.notion_id < b.notion_id ? -1 : 1);
    expect(records.filter((r) => r.notion_id === USERS.gone || r.notion_id === GUEST).sort(byId)).toEqual([
      { notion_id: USERS.gone, email: null, name: 'Adsız', avatar_url: null, bot: false, accept_placeholder: true },
      { notion_id: GUEST, email: null, name: 'Adsız', avatar_url: null, bot: false, accept_placeholder: true },
    ]);
    // Task 2 answers each record with an ErNation id; the people map is built from that.
    const people = new Map(records.map((r, i) => [r.notion_id, `e1000000-0000-4000-8000-${String(i).padStart(12, '0')}`]));
    const ctx = createTransformCtx({ origin: 'https://ernation.test', people, migrated: new Set([ROW_ID, MIGRATED_PROJECT]) });
    indexDataSources([TASKS, PROJECTS], ctx);
    expect(rowMeta(row, ctx).edited_by).toBe(people.get(USERS.gone));
    const schema = transformSchema(TASKS, ctx).full;
    expect(transformValues(row, schema, ctx)['nt%3Ax']).toEqual([{ type: 'mention', props: { kind: 'user', id: people.get(GUEST), date: '', label: 'Misafir' }, content: undefined }]);
  });

  it('a seen name is kept, and a people.json placeholder or mapping always applies', () => {
    const seen = referencedUsers([{ object: 'user', id: GUEST, name: 'Misafir Kişi' }]);
    const records = buildPeople(NOTION_USERS.slice(0, 1), { map: { [FRIEND]: ERN.bora }, placeholders: [NOTE_ID] }, seen);
    expect(records.slice(1)).toEqual([
      { notion_id: GUEST, email: null, name: 'Misafir Kişi', avatar_url: null, bot: false, accept_placeholder: true },
      { notion_id: NOTE_ID, email: null, name: 'Adsız', avatar_url: null, bot: false, accept_placeholder: true },
      { notion_id: FRIEND, email: null, name: 'Adsız', avatar_url: null, bot: false, user_id: ERN.bora },
    ]);
  });

  it('transformRows lists every row that fails before stopping', () => {
    const { ctx, schema } = setup();
    const STRANGER = 'a8000000-0000-4000-8000-000000000008';
    const bad = (n: number) => ({ ...ROW, id: `c1000000-0000-4000-8000-00000000010${n}`, last_edited_by: { object: 'user' as const, id: STRANGER } });
    const { rows, errors } = transformRows([ROW, bad(1), bad(2)], schema, ctx);
    expect(rows.map((r) => r.id)).toEqual([ROW_ID]);
    expect(errors.map((e) => [e.code, e.object, e.detail])).toEqual([
      ['person_unmapped', bad(1).id, STRANGER],
      ['person_unmapped', bad(2).id, STRANGER],
    ]);
  });
});

describe('rich text cells read references as page bodies do (P8-R64)', () => {
  it('user and page mentions are mapped or reported mention:unmigrated, and Notion links point at ErNation', () => {
    const { ctx, schema } = setup();
    const t = (content: string, url: string | null = null) => ({ type: 'text', text: { content, link: url ? { url } : null }, plain_text: content, href: url });
    const rich = [
      { type: 'mention', mention: { type: 'user', user: { object: 'user', id: USERS.bora } }, plain_text: '@Bora', href: null },
      { type: 'mention', mention: { type: 'page', page: { id: MIGRATED_PROJECT } }, plain_text: 'Proje', href: `https://www.notion.so/${MIGRATED_PROJECT.replace(/-/g, '')}` },
      { type: 'mention', mention: { type: 'page', page: { id: UNMIGRATED_PAGE } }, plain_text: 'Eski sayfa', href: null },
      t('bağlantı', `https://www.notion.so/Proje-${MIGRATED_PROJECT.replace(/-/g, '')}`),
    ];
    const row = { ...ROW, properties: { ...ROW.properties, Notlar: { id: 'nt%3Ax', type: 'rich_text', rich_text: rich } } };
    expect(transformValues(row, schema, ctx)['nt%3Ax']).toEqual([
      { type: 'mention', props: { kind: 'user', id: ERN.bora, date: '', label: 'Bora' }, content: undefined },
      { type: 'mention', props: { kind: 'page', id: MIGRATED_PROJECT, date: '', label: 'Proje' }, content: undefined },
      { type: 'text', text: 'Eski sayfa', styles: {} },
      { type: 'link', href: `https://ernation.test/p/${MIGRATED_PROJECT}`, content: [{ type: 'text', text: 'bağlantı', styles: {} }] },
    ]);
    expect(ctx.report.items().filter((i) => i.what === 'mention:unmigrated')).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'mention:unmigrated', detail: UNMIGRATED_PAGE }]);
  });

  it('an unsafe link in a cell is reported link:unsafe and a date range keeps its end, as in page bodies', () => {
    const { ctx, schema } = setup();
    const rich = [
      { type: 'text', text: { content: 'tıkla', link: { url: 'javascript:alert(1)' } }, plain_text: 'tıkla', href: 'javascript:alert(1)' },
      { type: 'mention', mention: { type: 'date', date: { start: '2026-03-14', end: '2026-03-16' } }, plain_text: 'March 14 → 16', href: null },
    ];
    const row = { ...ROW, properties: { ...ROW.properties, Notlar: { id: 'nt%3Ax', type: 'rich_text', rich_text: rich } } };
    expect(transformValues(row, schema, ctx)['nt%3Ax']).toEqual([
      { type: 'text', text: 'tıkla', styles: {} },
      { type: 'mention', props: { kind: 'date', id: '', date: '2026-03-14', label: '' }, content: undefined },
      { type: 'text', text: ' → ', styles: {} },
      { type: 'mention', props: { kind: 'date', id: '', date: '2026-03-16', label: '' }, content: undefined },
    ]);
    expect(ctx.report.items().filter((i) => i.what === 'link:unsafe')).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'link:unsafe' }]);
    expect(JSON.stringify(ctx.report.items())).not.toContain('javascript');
    // Page bodies read the same way (Task 9's transformRichText is the shared reader).
    const body = { ...ctx, pageId: ROW_ID, report: new ReportSink() };
    expect(transformRichText(rich, body)).toEqual(transformValues(row, schema, ctx)['nt%3Ax']);
    expect(body.report.items()).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'link:unsafe' }]);
  });

  it('a title over 2,000 characters is cut and reported content:cut', () => {
    const { ctx, schema } = setup();
    const long = [{ type: 'text', text: { content: 'a'.repeat(2000), link: null }, plain_text: 'a'.repeat(2000) }, { type: 'text', text: { content: 'b'.repeat(500), link: null }, plain_text: 'b'.repeat(500) }];
    const row = { ...ROW, properties: { ...ROW.properties, Ad: { id: 'title', type: 'title', title: long } } };
    expect(transformValues(row, schema, ctx).title).toBe('a'.repeat(2000));
    expect(ctx.report.items().filter((i) => i.what === 'content:cut')).toEqual([{ kind: 'dropped', object: ROW_ID, what: 'content:cut', detail: 'title' }]);
  });
});

describe('place (P8-R64)', () => {
  it('a place value is kept as ErNation\'s place', () => {
    const { ctx, schema } = setup();
    expect(schema.properties.find((p) => p.id === 'pl1')).toEqual({ id: 'pl1', name: 'Konum', type: 'place', config: {} });
    expect(transformValues(ROW, schema, ctx).pl1).toEqual({ name: 'Ofis', address: 'Beşiktaş, İstanbul', lat: 41.0422, lng: 29.0083 });
    expect(ctx.report.items().some((i) => i.what === 'property:place')).toBe(false);
  });
});
