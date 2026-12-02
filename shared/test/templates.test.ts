import { describe, expect, it } from 'vitest';
import { normalizeTemplateValue, resolveTemplateValues, runQuery, usableTemplateValues, TEMPLATE_ME, TEMPLATE_NOW, TEMPLATE_TODAY, type QueryRow, type Schema, type ValueCtx } from '../src';
import { PROPS, USERS } from './fixtures/database';

// Database templates (Plan 6 Task 8): tokens a template's values may hold, and what they become
// when the template is used.

const ctx: ValueCtx = { newId: () => 'new', isUser: (id) => USERS.some((u) => u.id === id) };
const schema: Schema = { properties: [PROPS.title, PROPS.people, PROPS.date, PROPS.rich_text], sub_items: null };
const ME = 'c0000000-0000-4000-8000-0000000000aa';
const AT = Date.parse('2026-11-30T22:30:00Z');

describe('template tokens', () => {
  it('@me becomes the creator', () => {
    const r = normalizeTemplateValue(PROPS.people, [TEMPLATE_ME, USERS[0].id], ctx);
    expect(r).toEqual({ ok: true, value: [TEMPLATE_ME, USERS[0].id] });
    const out = resolveTemplateValues(schema, { [PROPS.people.id]: [TEMPLATE_ME, USERS[0].id] }, { me: ME, now: AT, tz: 'UTC' });
    expect(out[PROPS.people.id]).toEqual([ME, USERS[0].id]);
    // The creator already named in the cell is named once.
    expect(resolveTemplateValues(schema, { [PROPS.people.id]: [TEMPLATE_ME, ME] }, { me: ME, now: AT, tz: 'UTC' })[PROPS.people.id]).toEqual([ME]);
  });

  it('@today is 2026-12-01 in Europe/Istanbul at 2026-11-30T22:30Z and 2026-11-30 in UTC', () => {
    const v = normalizeTemplateValue(PROPS.date, { start: TEMPLATE_TODAY, end: null, tz: null }, ctx);
    expect(v).toEqual({ ok: true, value: { start: TEMPLATE_TODAY, end: null, tz: null } });
    const stored = { [PROPS.date.id]: { start: TEMPLATE_TODAY, end: null, tz: null } };
    expect(resolveTemplateValues(schema, stored, { me: ME, now: AT, tz: 'Europe/Istanbul' })[PROPS.date.id]).toEqual({ start: '2026-12-01', end: null, tz: null });
    expect(resolveTemplateValues(schema, stored, { me: ME, now: AT, tz: 'UTC' })[PROPS.date.id]).toEqual({ start: '2026-11-30', end: null, tz: null });
  });

  it('@now is a date-time with tz', () => {
    const stored = { [PROPS.date.id]: { start: TEMPLATE_NOW, end: null, tz: null } };
    expect(resolveTemplateValues(schema, stored, { me: ME, now: AT, tz: 'Europe/Istanbul' })[PROPS.date.id]).toEqual({ start: '2026-12-01T01:30', end: null, tz: 'Europe/Istanbul' });
    expect(resolveTemplateValues(schema, stored, { me: ME, now: AT, tz: 'UTC' })[PROPS.date.id]).toEqual({ start: '2026-11-30T22:30', end: null, tz: 'UTC' });
    // A range of the same token stays a range.
    const range = { [PROPS.date.id]: { start: TEMPLATE_NOW, end: TEMPLATE_NOW, tz: null } };
    expect(resolveTemplateValues(schema, range, { me: ME, now: AT, tz: 'UTC' })[PROPS.date.id]).toEqual({ start: '2026-11-30T22:30', end: '2026-11-30T22:30', tz: 'UTC' });
  });

  it('a token in a text property → invalid_property_value', () => {
    for (const [prop, v] of [
      [PROPS.rich_text, TEMPLATE_TODAY],
      [PROPS.title, TEMPLATE_ME],
      [PROPS.relation, [TEMPLATE_ME]],
      [PROPS.date, { start: TEMPLATE_TODAY, end: TEMPLATE_NOW, tz: null }],
      [PROPS.people, [TEMPLATE_TODAY]],
    ] as const) {
      expect(normalizeTemplateValue(prop, v, ctx)).toMatchObject({ ok: false, code: 'invalid_property_value' });
    }
    // Plain values go through normalizeValue as on any row.
    expect(normalizeTemplateValue(PROPS.rich_text, [{ type: 'text', text: 'Gündem', styles: {} }], ctx).ok).toBe(true);
  });
});

describe('runQuery and templates (F10)', () => {
  it('a template is no row of a query: not listed, counted or calculated', () => {
    const row = (id: string, n: number, template?: true): QueryRow => ({
      id, title: id, position: id, created_at: 0, created_by: ME, edited_at: 0, edited_by: ME, unique_num: null, values: { [PROPS.number.id]: n }, computed: {}, parent_item: null,
      ...(template ? { template } : {}),
    });
    const s: Schema = { properties: [PROPS.title, PROPS.number], sub_items: null };
    const ctx = { now: AT, tz: 'UTC', week_start: 'monday' as const, locale: 'tr' as const, me: ME, users: new Map(), titles: new Map() };
    const r = runQuery(s, [row('a', 1), row('t', 100, true), row('b', 2)], {}, ctx, { calculations: { [PROPS.number.id]: 'sum' } });
    expect(r.entries.map((e) => e.row.id)).toEqual(['a', 'b']);
    expect(r.calculations).toEqual({ [PROPS.number.id]: { t: 'number', v: 3 } });
  });
});

describe('usableTemplateValues (P6-R65 I2)', () => {
  it('keeps values the current schema takes and drops wrong-typed ones and unknown options', () => {
    const s: Schema = { properties: [PROPS.title, PROPS.number, PROPS.select, PROPS.multi_select, PROPS.people, PROPS.date], sub_items: null };
    const opts = (PROPS.multi_select.config as { options: { id: string }[] }).options.map((o) => o.id);
    const sel = (PROPS.select.config as { options: { id: string }[] }).options[0]!.id;
    const out = usableTemplateValues(s, {
      [PROPS.number.id]: 'beş',
      [PROPS.select.id]: 'yok-boyle',
      [PROPS.multi_select.id]: [opts[0], 'yok-boyle'],
      [PROPS.people.id]: [ME],
      [PROPS.date.id]: { start: '2026-12-01', end: null, tz: null },
      silinmis: 'eski',
    });
    expect(out).toEqual({ [PROPS.multi_select.id]: [opts[0]], [PROPS.people.id]: [ME], [PROPS.date.id]: { start: '2026-12-01', end: null, tz: null } });
    expect(usableTemplateValues(s, { [PROPS.select.id]: sel, [PROPS.number.id]: 3 })).toEqual({ [PROPS.select.id]: sel, [PROPS.number.id]: 3 });
  });
});
