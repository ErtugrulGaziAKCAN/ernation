import { describe, expect, it } from 'vitest';
import { MAX_LIST, MAX_TEXT_CHARS, MAX_TITLE, normalizeValue, type PropertyDef, type ValueCtx } from '../src';
import { PROPS, ROW_IDS, ROWS, USERS } from './fixtures/database';

function ctx(): ValueCtx {
  let n = 0;
  return { newId: () => `new${++n}`, isUser: (id) => USERS.some((u) => u.id === id) };
}

const accept = (prop: PropertyDef, value: unknown) => {
  const r = normalizeValue(prop, value, ctx());
  if (!r.ok) throw new Error(`refused ${prop.type}: ${r.code}`);
  return r;
};
const refuse = (prop: PropertyDef, value: unknown) => {
  const r = normalizeValue(prop, value, ctx());
  return r.ok ? 'accepted' : r.code;
};

const RICH = [{ type: 'text', text: 'Merhaba ', styles: { bold: true } }, { type: 'link', href: 'https://ornek.test', content: [{ type: 'text', text: 'bağlantı', styles: {} }] }];

// One valid and one invalid input per writable type (the stored shape, as ROWS holds it).
const CASES: [keyof typeof PROPS, unknown, unknown][] = [
  ['title', 'Yeni görev', 42],
  ['rich_text', RICH, [{ type: 'paragraph', content: [] }]],
  ['number', 2.5, '2.5'],
  ['select', 'opt-orta', 'opt-yok'],
  ['multi_select', ['tag-tasa', 'tag-yazi'], 'tag-tasa'],
  ['status', 'st-bitti', 7],
  ['date', { start: '2026-12-01T10:15', end: '2026-12-01T11:00', tz: 'Europe/Istanbul' }, { start: '2026-02-30', end: null, tz: null }],
  ['people', [USERS[0].id], ['c0000000-0000-4000-8000-00000000dead']],
  ['files', [{ name: 'rapor.pdf', url: 'https://ornek.test/rapor.pdf' }], [{ name: 'rapor.pdf', url: 'javascript:alert(1)' }]],
  ['checkbox', true, 'true'],
  ['url', 'https://ornek.test', 12],
  ['email', 'ece@ornek.test', ['ece@ornek.test']],
  ['phone', '+90 212 000 00 00', { number: '1' }],
  ['relation', [ROW_IDS[1], ROW_IDS[2]], ['not-a-page-id']],
  ['place', { name: 'Kafe', address: 'İstiklal Cad. 5', lat: 41.03, lng: 28.98 }, { name: 'Kafe', address: '', lat: 91, lng: 0 }],
];

describe('normalizeValue', () => {
  it.each(CASES)('%s: accepts the stored shape and refuses a wrong one', (type, good, bad) => {
    expect(accept(PROPS[type], good).value).toEqual(good);
    expect(refuse(PROPS[type], bad)).toBe('invalid_property_value');
  });

  it('accepts every value of the fixture rows', () => {
    const byId = new Map(Object.values(PROPS).map((p) => [p.id as string, p as PropertyDef]));
    for (const row of ROWS) {
      for (const [id, v] of Object.entries(row.props)) expect(accept(byId.get(id)!, v).value, `${row.title} ${id}`).toEqual(v);
    }
  });

  it('null clears every writable type', () => {
    for (const [type] of CASES) expect(accept(PROPS[type], null).value, type).toBeNull();
  });

  it('a select item {name: "Yeni"} returns a new option with color default', () => {
    expect(accept(PROPS.select, { name: 'Yeni' })).toEqual({ ok: true, value: 'new1', newOptions: [{ id: 'new1', name: 'Yeni', color: 'default' }] });
    // An existing name maps to its option; a new one may carry a colour; names are trimmed.
    expect(accept(PROPS.select, { name: ' Orta ' })).toEqual({ ok: true, value: 'opt-orta' });
    expect(accept(PROPS.select, { name: 'Acil', color: 'orange' }).newOptions).toEqual([{ id: 'new1', name: 'Acil', color: 'orange' }]);
    expect(refuse(PROPS.select, { name: 'a, b' })).toBe('invalid_property_value');
    expect(refuse(PROPS.select, { name: '' })).toBe('invalid_property_value');
  });

  it('multi_select mixes ids and new names, drops repeats and keeps the order', () => {
    expect(accept(PROPS.multi_select, ['tag-yazi', { name: 'Yeni' }, { name: 'tasarım' }, 'tag-yazi', { name: 'Yeni' }])).toEqual({
      ok: true,
      value: ['tag-yazi', 'new1', 'tag-tasa'],
      newOptions: [{ id: 'new1', name: 'Yeni', color: 'default' }],
    });
    expect(refuse(PROPS.multi_select, Array.from({ length: MAX_LIST + 1 }, (_, i) => ({ name: `t${i}` })))).toBe('invalid_property_value');
  });

  it('a status value outside the options → invalid_status_option', () => {
    const r = normalizeValue(PROPS.status, 'st-yok', ctx());
    expect(r).toEqual({ ok: false, code: 'invalid_status_option', params: { option: 'st-yok' } });
    expect(refuse(PROPS.status, { name: 'Sürüyor' })).toBe('invalid_property_value');
  });

  it('a date whose end is before its start → invalid_property_value', () => {
    expect(refuse(PROPS.date, { start: '2026-12-03', end: '2026-12-01', tz: null })).toBe('invalid_property_value');
    expect(refuse(PROPS.date, { start: '2026-12-01T10:00', end: '2026-12-01T09:59', tz: null })).toBe('invalid_property_value');
    // A date and a date-time do not mix; an unknown zone is refused; a missing end or tz reads as null.
    expect(refuse(PROPS.date, { start: '2026-12-01', end: '2026-12-01T10:00', tz: null })).toBe('invalid_property_value');
    expect(refuse(PROPS.date, { start: '2026-12-01T10:00', end: null, tz: 'Mars/Olympus' })).toBe('invalid_property_value');
    expect(accept(PROPS.date, { start: '2026-12-01' }).value).toEqual({ start: '2026-12-01', end: null, tz: null });
    expect(accept(PROPS.date, { start: '2026-12-01', end: '2026-12-01', tz: null }).value).toEqual({ start: '2026-12-01', end: '2026-12-01', tz: null });
  });

  it('formula, rollup, created_time … → property_read_only', () => {
    for (const type of ['formula', 'rollup', 'unique_id', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by'] as const) {
      expect(normalizeValue(PROPS[type], 1, ctx()), type).toEqual({ ok: false, code: 'property_read_only', params: { property: PROPS[type].name } });
    }
  });

  it('rich_text over 20,000 characters → invalid_property_value', () => {
    const text = (n: number) => [{ type: 'text', text: 'a'.repeat(n), styles: {} }];
    expect(accept(PROPS.rich_text, text(MAX_TEXT_CHARS)).value).toEqual(text(MAX_TEXT_CHARS));
    expect(normalizeValue(PROPS.rich_text, text(MAX_TEXT_CHARS + 1), ctx()))
      .toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Açıklama' } });
    expect(refuse(PROPS.url, 'a'.repeat(MAX_TEXT_CHARS + 1))).toBe('invalid_property_value');
  });

  it('people with limit 1 and relations with limit 1 take one item', () => {
    const one: PropertyDef = { ...PROPS.people, config: { limit: 1 } };
    expect(accept(one, [USERS[0].id]).value).toEqual([USERS[0].id]);
    expect(refuse(one, [USERS[0].id, USERS[1].id])).toBe('invalid_property_value');
    const rel: PropertyDef = { ...PROPS.relation, config: { ...PROPS.relation.config, limit: 1 } };
    expect(refuse(rel, [ROW_IDS[0], ROW_IDS[1]])).toBe('invalid_property_value');
    expect(accept(PROPS.relation, [ROW_IDS[0], ROW_IDS[0]]).value).toEqual([ROW_IDS[0]]);
  });

  it('a row title follows the page route: invisible characters dropped, trimmed, NFC, at most MAX_TITLE', () => {
    expect(accept(PROPS.title, '  Görev\u202E adı\u200B ').value).toBe('Görev adı');
    expect(accept(PROPS.title, 'I\u0307ş').value).toBe('İş');
    expect(accept(PROPS.title, '👩\u200D💻 Kod').value).toBe('👩\u200D💻 Kod');
    expect(accept(PROPS.title, ' \u200B ').value).toBe('');
    expect(accept(PROPS.title, '🚀'.repeat(MAX_TITLE)).value).toBe('🚀'.repeat(MAX_TITLE));
    expect(refuse(PROPS.title, '🚀'.repeat(MAX_TITLE + 1))).toBe('invalid_property_value');
  });

  it('new option names follow the name rules', () => {
    expect(accept(PROPS.select, { name: ' Ye\u200Bni\u202E ' }).newOptions![0]!.name).toBe('Yeni');
    expect(accept(PROPS.select, { name: 'Dü\u200Bşük' }).value).toBe('opt-dusu');
  });

  it('url, email and phone: script addresses refused, text trimmed, whitespace only is empty', () => {
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'java\tscript:x', 'data:text/html,<b>x</b>', 'vbscript:msgbox']) {
      expect(refuse(PROPS.url, bad), bad).toBe('invalid_property_value');
    }
    expect(accept(PROPS.url, ' https://ornek.test ').value).toBe('https://ornek.test');
    for (const type of ['url', 'email', 'phone'] as const) expect(accept(PROPS[type], ' \n\t ').value, type).toBeNull();
  });

  it('a rich_text made only of empty runs is empty', () => {
    expect(accept(PROPS.rich_text, [{ type: 'text', text: '', styles: {} }, { type: 'text', text: '', styles: { bold: true } }]).value).toBeNull();
    expect(accept(PROPS.rich_text, []).value).toBeNull();
  });

  it('files may point at an uploaded file of this workspace', () => {
    const f = [{ name: 'a.png', url: '/api/files/7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f/c0000000-0000-4000-8000-000000000001' }];
    expect(accept(PROPS.files, f).value).toEqual(f);
    expect(refuse(PROPS.files, [{ name: 'a.png', url: '/etc/passwd' }])).toBe('invalid_property_value');
  });
});

describe('databaseDescription (P7-R78)', () => {
  it('takes rich text as a rich_text value holds it; none, [] and empty runs are no description', async () => {
    const { databaseDescription } = await import('../src');
    expect(databaseDescription(RICH)).toEqual({ ok: true, value: RICH });
    const mention = [{ type: 'mention', props: { kind: 'page', id: '6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b', label: 'Kurallar' } }];
    expect(databaseDescription(mention)).toEqual({ ok: true, value: [{ type: 'mention', props: { kind: 'page', id: '6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b', date: '', label: 'Kurallar' }, content: undefined }] });
    expect(databaseDescription(null)).toEqual({ ok: true, value: null });
    expect(databaseDescription([])).toEqual({ ok: true, value: null });
    expect(databaseDescription([{ type: 'text', text: '', styles: {} }])).toEqual({ ok: true, value: null });
  });

  it('refuses a non-array, an unknown inline type and more text than a rich_text value holds', async () => {
    const { databaseDescription } = await import('../src');
    for (const bad of ['metin', 5, {}, [{ type: 'image' }], [{ type: 'text', text: 3 }]]) expect(databaseDescription(bad), JSON.stringify(bad)).toEqual({ ok: false });
    expect(databaseDescription([{ type: 'text', text: 'a'.repeat(MAX_TEXT_CHARS), styles: {} }]).ok).toBe(true);
    expect(databaseDescription([{ type: 'text', text: 'a'.repeat(MAX_TEXT_CHARS + 1), styles: {} }])).toEqual({ ok: false });
  });
});
