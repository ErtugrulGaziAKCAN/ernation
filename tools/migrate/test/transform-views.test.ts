import { describe, expect, it } from 'vitest';
import { indexDataSources, transformSchema } from '../src/transform/schema';
import { fromMcpView, transformViews, viewUsers } from '../src/transform/views';
import { buildPeople, referencedUsers } from '../src/transform/people';
import { mapOptionId } from '../src/transform/options';
import { createTransformCtx, type TransformCtx } from '../src/transform/context';
import { DB_TASKS, OPT, PROJECTS, TASKS, USERS } from './fixtures/notion-databases';

// Task 8: database views (F20) — REST view objects and the MCP inventory's view definitions →
// Plan 5 FullViews, option ids mapped (F2), unsupported view types reported.

const VIEW = 'f1000000-0000-4000-8000-000000000001';

function setup(extra: Partial<TransformCtx> = {}) {
  const ctx = createTransformCtx({ origin: 'https://ernation.test', ...extra });
  indexDataSources([TASKS, PROJECTS], ctx);
  return { ctx, schema: transformSchema(TASKS, ctx).full };
}
const reports = (ctx: TransformCtx, prefix: string) => ctx.report.items().filter((i) => i.what.startsWith(prefix));

/** A board grouped by status, as the REST views endpoint gives it. */
const BOARD_REST = {
  object: 'view',
  id: VIEW,
  name: 'Pano',
  type: 'board',
  filter: { and: [{ property: 'st1', status: { does_not_equal: 'Bitti' } }, { property: 'sel1', select: { equals: OPT.high } }] },
  sorts: [{ property: 'pr%40c', direction: 'descending' }],
  configuration: {
    properties: [
      { property_id: 'title', visible: true },
      { property_id: 'sel1', visible: true, width: 180 },
      { property_id: 'nt%3Ax', visible: false },
    ],
    group_by: {
      property_id: 'st1',
      type: 'option',
      sort: 'manual',
      hide_empty: false,
      groups: [
        { value: OPT.doing, hidden: false },
        { value: OPT.todo, hidden: false },
        { value: OPT.blocked, hidden: true },
        { value: OPT.done, hidden: false },
        { value: null, hidden: true },
      ],
    },
  },
};

/** The same board as the MCP inventory captured it (names, not ids). */
const BOARD_MCP = {
  url: `view://${VIEW}`,
  name: 'Pano',
  type: 'board',
  filter: { and: [{ property: 'Durum', status: { does_not_equal: 'Bitti' } }, { property: '① Öncelik', select: { equals: 'Yüksek' } }] },
  sorts: [{ property: 'Fiyat', direction: 'descending' }],
  displayProperties: ['Ad', '① Öncelik'],
  hiddenProperties: ['Notlar'],
  widths: { '① Öncelik': 180 },
  groupBy: {
    property: 'Durum',
    groupBy: 'option',
    sort: 'manual',
    hideEmpty: false,
    groups: [
      { value: 'Sürüyor', hidden: false },
      { value: 'Yapılacak', hidden: false },
      { value: 'Engelli', hidden: true },
      { value: 'Bitti', hidden: false },
      { value: null, hidden: true },
    ],
  },
};

describe('transformViews', () => {
  it('a board grouped by status keeps its group order, hidden groups and filter with mapped option ids', () => {
    const { ctx, schema } = setup();
    const [view, ...rest] = transformViews([BOARD_REST], 'rest', schema, ctx, DB_TASKS);
    expect(rest).toEqual([]);
    expect(view).toMatchObject({
      id: VIEW,
      name: 'Pano',
      type: 'board',
      filter: {
        and: [
          { property: 'st1', condition: 'does_not_equal', value: mapOptionId(OPT.done) },
          { property: 'sel1', condition: 'equals', value: mapOptionId(OPT.high) },
        ],
      },
      sorts: [{ property: 'pr%40c', direction: 'descending' }],
      group_by: { property: 'st1' },
      group_settings: {
        hidden: [mapOptionId(OPT.blocked), ''],
        hide_empty: false,
        sort: 'manual',
        manual: [mapOptionId(OPT.doing), mapOptionId(OPT.todo), mapOptionId(OPT.blocked), mapOptionId(OPT.done), ''],
      },
      hidden: ['nt%3Ax'],
      order: ['title', 'sel1', 'nt%3Ax'],
      widths: { sel1: 180 },
    });
    expect(reports(ctx, 'view:')).toEqual([]);
  });

  it('an MCP view definition parses to the same view', () => {
    const { ctx, schema } = setup();
    expect(fromMcpView(BOARD_MCP)).toMatchObject({ id: VIEW, name: 'Pano', type: 'board' });
    expect(transformViews([BOARD_MCP], 'mcp', schema, ctx, DB_TASKS)).toEqual(transformViews([BOARD_REST], 'rest', schema, ctx, DB_TASKS));
  });

  it('a board as the REST endpoint really gives it: decoded property ids, group_by/sort/hide_empty_groups', () => {
    const { ctx, schema } = setup();
    const real = {
      ...BOARD_REST,
      filter: { property: 'pr@c', number: { greater_than: 100 } },
      sorts: [{ property: 'pr@c', direction: 'ascending' }],
      configuration: {
        type: 'board',
        group_by: { type: 'status', property_id: 'st1', group_by: 'option', sort: { type: 'ascending' }, property_name: 'Durum', hide_empty_groups: true },
        properties: [
          { property_id: 'title', property_name: 'Ad', visible: true },
          { property_id: 'nt:x', property_name: 'Notlar', visible: false },
          { property_id: 'pr@c', property_name: 'Fiyat', visible: true, width: 120 },
        ],
      },
    };
    const [view, ...rest] = transformViews([real], 'rest', schema, ctx, DB_TASKS);
    expect(rest).toEqual([]);
    expect(view).toMatchObject({
      type: 'board',
      filter: { property: 'pr%40c', condition: 'greater_than', value: 100 },
      sorts: [{ property: 'pr%40c', direction: 'ascending' }],
      group_by: { property: 'st1' },
      group_settings: { hide_empty: true, sort: 'ascending' },
      order: ['title', 'nt%3Ax', 'pr%40c'],
      hidden: ['nt%3Ax'],
      widths: { 'pr%40c': 120 },
    });
    expect(reports(ctx, 'view:')).toEqual([]);
  });

  it('a REST status board grouped by its three groups reads group_by: group', () => {
    const { ctx, schema } = setup();
    const byGroup = { ...BOARD_REST, filter: null, configuration: { group_by: { type: 'status', property_id: 'st1', group_by: 'group', sort: { type: 'manual' }, hide_empty_groups: false } } };
    const [view] = transformViews([byGroup], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({ group_by: { property: 'st1', by: 'group' }, group_settings: { sort: 'manual', hide_empty: false } });
  });

  it('a people filter on "me" keeps "me" (the viewer), with no person to map', () => {
    const { ctx, schema } = setup();
    const mine = { object: 'view', id: VIEW, name: 'Bana atananlar', type: 'table', filter: { and: [{ property: 'pp1', people: { contains: 'me' } }] }, sorts: [] };
    const [view] = transformViews([mine], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({ name: 'Bana atananlar', filter: { and: [{ property: 'pp1', condition: 'contains', value: 'me' }] } });
    expect(reports(ctx, 'view:')).toEqual([]);
  });

  it('a status board by group keeps the group keys', () => {
    const { ctx, schema } = setup();
    const byGroup = { ...BOARD_REST, filter: null, configuration: { group_by: { property_id: 'st1', type: 'group', groups: [{ value: 'Complete', hidden: true }, { value: 'To-do' }, { value: 'In progress' }] } } };
    const [view] = transformViews([byGroup], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({ group_by: { property: 'st1', by: 'group' }, group_settings: { hidden: ['complete'], manual: ['complete', 'to_do', 'in_progress'] } });
  });

  it('people in a filter and in board group keys take their ErNation ids', () => {
    const people = new Map([
      [USERS.ayse, 'e0000000-0000-4000-8000-0000000000a1'],
      [USERS.bora, 'e0000000-0000-4000-8000-0000000000b2'],
    ]);
    const { ctx, schema } = setup({ people });
    const byPerson = {
      object: 'view',
      id: VIEW,
      name: 'Kişiye göre',
      type: 'board',
      filter: { or: [{ property: 'pp1', people: { contains: USERS.ayse } }, { property: 'cby1', created_by: { contains: USERS.bora } }] },
      sorts: [],
      configuration: { group_by: { property_id: 'pp1', groups: [{ value: USERS.bora }, { value: USERS.ayse, hidden: true }, { value: null }] } },
    };
    const [view] = transformViews([byPerson], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({
      filter: {
        or: [
          { property: 'pp1', condition: 'contains', value: people.get(USERS.ayse) },
          { property: 'cby1', condition: 'contains', value: people.get(USERS.bora) },
        ],
      },
      group_by: { property: 'pp1' },
      group_settings: { manual: [people.get(USERS.bora), people.get(USERS.ayse), ''], hidden: [people.get(USERS.ayse)] },
    });
  });

  it('a person only a view names gets a people record, and one the map lacks is reported', () => {
    const ONLY_IN_VIEW = 'a9000000-0000-4000-8000-000000000009';
    const view = {
      object: 'view',
      id: VIEW,
      name: 'Kişi',
      type: 'board',
      filter: { property: 'pp1', people: { contains: ONLY_IN_VIEW } },
      sorts: [],
      configuration: { group_by: { property_id: 'cby1', groups: [{ value: USERS.ayse }] } },
    };
    const { ctx, schema } = setup();
    const users = viewUsers([view], 'rest', schema);
    expect(users.map((u) => u.id).sort()).toEqual([USERS.ayse, ONLY_IN_VIEW].sort());
    const seen = referencedUsers(users);
    expect(buildPeople([], { map: {}, placeholders: [] }, seen).find((r) => r.notion_id === ONLY_IN_VIEW)).toMatchObject({ accept_placeholder: true });
    // Without a mapping the id stays and the view is named for the user.
    transformViews([view], 'rest', schema, ctx, DB_TASKS);
    expect(reports(ctx, 'view:')).toEqual([{ kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: `${VIEW}:people` }]);
    // With one, nothing is reported.
    const mapped = setup({ people: new Map([[ONLY_IN_VIEW, 'e0000000-0000-4000-8000-0000000000f9'], [USERS.ayse, 'e0000000-0000-4000-8000-0000000000a1']]) });
    const [out] = transformViews([view], 'rest', mapped.schema, mapped.ctx, DB_TASKS);
    expect(out).toMatchObject({ filter: { property: 'pp1', condition: 'contains', value: 'e0000000-0000-4000-8000-0000000000f9' } });
    expect(reports(mapped.ctx, 'view:')).toEqual([]);
  });

  it('a board with no readable grouping and a calendar with no date are named view:unreadable', () => {
    const { ctx, schema } = setup();
    const board = { object: 'view', id: 'f5000000-0000-4000-8000-000000000005', name: 'Pano', type: 'board', filter: null, sorts: [] };
    const cal = { object: 'view', id: 'f6000000-0000-4000-8000-000000000006', name: 'Takvim', type: 'calendar', filter: null, sorts: [], configuration: { calendar_by: { property_id: 'yok' } } };
    expect(transformViews([board, cal], 'rest', schema, ctx, DB_TASKS).map((v) => v.type)).toEqual(['board', 'calendar']);
    expect(reports(ctx, 'view:')).toEqual([
      { kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: 'f5000000-0000-4000-8000-000000000005:group_by' },
      { kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: 'f6000000-0000-4000-8000-000000000006:calendar_by' },
    ]);
  });

  it('a form view is skipped and reported view:form', () => {
    const { ctx, schema } = setup();
    const form = { object: 'view', id: 'f2000000-0000-4000-8000-000000000002', name: 'Başvuru', type: 'form', filter: null, sorts: [] };
    const out = transformViews([BOARD_REST, form], 'rest', schema, ctx, DB_TASKS);
    expect(out.map((v) => v.type)).toEqual(['board']);
    expect(reports(ctx, 'view:')).toEqual([{ kind: 'manual', object: DB_TASKS, what: 'view:form', detail: 'f2000000-0000-4000-8000-000000000002' }]);
  });

  it('a timeline becomes a table with the same filter and is reported view:timeline', () => {
    const { ctx, schema } = setup();
    const timeline = { object: 'view', id: 'f3000000-0000-4000-8000-000000000003', name: 'Zaman', type: 'timeline', filter: { property: 'cb1', checkbox: { equals: true } }, sorts: [] };
    const [view] = transformViews([timeline], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({ id: 'f3000000-0000-4000-8000-000000000003', name: 'Zaman', type: 'table', filter: { property: 'cb1', condition: 'equals', value: true } });
    expect(reports(ctx, 'view:')).toEqual([{ kind: 'unsupported', object: DB_TASKS, what: 'view:timeline', detail: 'f3000000-0000-4000-8000-000000000003' }]);
  });

  it('null views give one default table view and a view:unreadable report', () => {
    const { ctx, schema } = setup();
    const out = transformViews(null, 'rest', schema, ctx, DB_TASKS);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'table', filter: null, sorts: [], group_by: null });
    expect(reports(ctx, 'view:')).toEqual([{ kind: 'manual', object: DB_TASKS, what: 'view:unreadable' }]);
  });

  // Review 13: one item per skipped view (its id, never its name), so verify can count them.
  it('a view that does not read is reported with its id and type (one item each), and a database keeps one view', () => {
    const { ctx, schema } = setup();
    const odd = { object: 'view', id: 'f4000000-0000-4000-8000-000000000004', name: 'Garip', type: 'board', filter: { property: 'yok', checkbox: { equals: true } }, sorts: [] };
    const out = transformViews([odd, { object: 'view', id: 'f4000000-0000-4000-8000-000000000005' }, { object: 'view', id: 'f4000000-0000-4000-8000-000000000006' }], 'rest', schema, ctx, DB_TASKS);
    expect(out.map((v) => v.type)).toEqual(['table']);
    expect(reports(ctx, 'view:')).toEqual([
      { kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: 'f4000000-0000-4000-8000-000000000004:skipped:board' },
      { kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: 'f4000000-0000-4000-8000-000000000005:skipped:?' },
      { kind: 'manual', object: DB_TASKS, what: 'view:unreadable', detail: 'f4000000-0000-4000-8000-000000000006:skipped:?' },
    ]);
  });

  it('a view with quick filters ErNation has no place for is reported view:quick_filters', () => {
    const { ctx, schema } = setup();
    const quick = { ...BOARD_REST, quick_filters: { st1: { status: { equals: 'Bitti' } } } };
    const [view] = transformViews([quick, { ...BOARD_REST, id: 'f5000000-0000-4000-8000-000000000005', quick_filters: {} }], 'rest', schema, ctx, DB_TASKS);
    expect(view).toMatchObject({ type: 'board' });
    expect(reports(ctx, 'view:quick')).toEqual([{ kind: 'unsupported', object: DB_TASKS, what: 'view:quick_filters', detail: VIEW }]);
  });

  it('a database with templates gets one database:template and one page:layout report', () => {
    const { ctx, schema } = setup({ inventory: { templates: [DB_TASKS] } });
    transformViews([BOARD_REST], 'rest', schema, ctx, DB_TASKS);
    transformViews([BOARD_REST], 'rest', schema, ctx, DB_TASKS);
    expect(ctx.report.items().filter((i) => i.what === 'database:template' || i.what === 'page:layout')).toEqual([
      { kind: 'manual', object: DB_TASKS, what: 'database:template' },
      { kind: 'manual', object: DB_TASKS, what: 'page:layout' },
    ]);
  });
});
