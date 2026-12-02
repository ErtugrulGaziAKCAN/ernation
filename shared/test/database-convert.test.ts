import { describe, expect, it } from 'vitest';
import { convertValue, type ConvertCtx, type Option, type PropertyDef, type PropertyType } from '../src/database';
import { PROPS, ROW_IDS, USERS } from './fixtures/database';

function ctx(options: Option[] = [], titles: [string, string][] = []): ConvertCtx {
  let n = 0;
  return {
    newId: () => `new${++n}`,
    users: USERS,
    optionsByName: new Map(options.map((o) => [o.name, o])),
    titles: new Map(titles),
  };
}

// A property of `type` with an empty option list, as a change_type target starts.
const to = (type: PropertyType): PropertyDef => {
  const p = PROPS[type] as PropertyDef;
  if (type === 'select' || type === 'multi_select') return { ...p, config: { options: [] } } as PropertyDef;
  if (type === 'status') {
    return { ...p, config: { options: [], groups: [{ id: 'to_do', option_ids: [] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: [] }], default: '' } } as PropertyDef;
  }
  return p;
};
const rich = (text: string) => [{ type: 'text', text, styles: {} }];
// A conversion that is not refused, without its `ok` flag.
const conv = (from: PropertyDef, target: PropertyDef, value: unknown, c = ctx()) => {
  const r = convertValue(from, target, value, c);
  if (!r.ok) throw new Error(r.code);
  const { ok: _, ...rest } = r;
  return rest;
};
const fromText = (text: string, type: PropertyType, c = ctx()) => conv(PROPS.rich_text, to(type), rich(text), c);

describe('convertValue', () => {
  it('any → rich_text, url, email and phone uses the English display text', () => {
    expect(conv(PROPS.select, to('rich_text'), 'opt-orta').value).toEqual(rich('Orta'));
    expect(conv(PROPS.multi_select, to('rich_text'), ['tag-tasa', 'tag-test']).value).toEqual(rich('tasarım, test'));
    expect(conv(PROPS.status, to('url'), 'st-surer').value).toBe('Sürüyor');
    expect(conv(PROPS.date, to('rich_text'), { start: '2026-12-01', end: null, tz: null }).value).toEqual(rich('2026-12-01'));
    expect(conv(PROPS.date, to('phone'), { start: '2026-12-01', end: '2026-12-03', tz: null }).value).toBe('2026-12-01 → 2026-12-03');
    expect(conv(PROPS.people, to('email'), [USERS[0].id, USERS[1].id]).value).toBe('Deniz Kaya, Ece Yıldız');
    expect(conv(PROPS.checkbox, to('rich_text'), true).value).toEqual(rich('Yes'));
    expect(conv(PROPS.checkbox, to('rich_text'), false).value).toEqual(rich('No'));
    expect(conv(PROPS.number, to('rich_text'), 1234.5).value).toEqual(rich('1234.5'));
    expect(conv(PROPS.rich_text, to('url'), [{ type: 'text', text: 'https://', styles: {} }, { type: 'text', text: 'ornek.test', styles: { bold: true } }]).value)
      .toBe('https://ornek.test');
    expect(conv(PROPS.url, to('rich_text'), 'https://ornek.test').value).toEqual(rich('https://ornek.test'));
  });

  it('relation → text uses ctx.titles ("Proje A, Proje B"); an id missing from titles is left out', () => {
    const c = ctx([], [[ROW_IDS[0], 'Proje A'], [ROW_IDS[1], 'Proje B']]);
    expect(conv(PROPS.relation, to('rich_text'), [ROW_IDS[0], ROW_IDS[2], ROW_IDS[1]], c).value).toEqual(rich('Proje A, Proje B'));
    expect(conv(PROPS.relation, to('rich_text'), [ROW_IDS[2]], c).value).toBeNull();
  });

  it('text-like → number', () => {
    expect(fromText('42', 'number').value).toBe(42);
    expect(fromText('3.5', 'number').value).toBe(3.5);
    expect(fromText('1,234.5', 'number').value).toBe(1234.5);
    expect(fromText('1.234,5', 'number').value).toBe(1234.5);
    expect(fromText(' -7 ', 'number').value).toBe(-7);
    for (const t of ['abc', '12 elma', '1.2.3,4,5', '', '1e400']) expect(fromText(t, 'number').value, t).toBeNull();
    expect(conv(PROPS.url, to('number'), '15').value).toBe(15);
  });

  it('text "a, b, a" → multi_select with options a, b; select keeps the whole text', () => {
    const c = ctx();
    expect(fromText('a, b, a', 'multi_select', c)).toEqual({
      value: ['new1', 'new2'],
      newOptions: [{ id: 'new1', name: 'a', color: 'default' }, { id: 'new2', name: 'b', color: 'default' }],
    });
    // The next row reuses the options the first one created (one option per distinct name).
    expect(fromText('b, c', 'multi_select', c)).toEqual({ value: ['new2', 'new3'], newOptions: [{ id: 'new3', name: 'c', color: 'default' }] });
    // An option name has no comma: the whole text stays one option, its commas full-width.
    expect(fromText('  Acil, Orta ', 'select', ctx())).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'Acil\uFF0C Orta', color: 'default' }] });
    expect(fromText('Acil', 'status', ctx())).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'Acil', color: 'default' }] });
    // Option names from text follow the name rules: invisible characters dropped, NFC.
    expect(fromText('Dur\u200Bum, I\u0307ş', 'multi_select', ctx()).newOptions!.map((o) => o.name)).toEqual(['Durum', 'İş']);
    expect(fromText('  ', 'select').value).toBeNull();
  });

  it('text-like → status creates options (the caller puts them in to_do)', () => {
    expect(fromText('Beklemede', 'status')).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'Beklemede', color: 'default' }] });
    const existing = { id: 'st-x', name: 'Beklemede', color: 'gray' as const };
    expect(fromText('Beklemede', 'status', ctx([existing]))).toEqual({ value: 'st-x' });
  });

  it('select ↔ multi_select ↔ status keep option names and colours; multi → select keeps the first', () => {
    expect(conv(PROPS.select, to('multi_select'), 'opt-yuks')).toEqual({ value: ['new1'], newOptions: [{ id: 'new1', name: 'Yüksek', color: 'red' }] });
    expect(conv(PROPS.multi_select, to('select'), ['tag-yazi', 'tag-tasa'])).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'yazılım', color: 'blue' }] });
    expect(conv(PROPS.multi_select, to('status'), ['tag-tasa'])).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'tasarım', color: 'purple' }] });
    expect(conv(PROPS.status, to('select'), 'st-bitti')).toEqual({ value: 'new1', newOptions: [{ id: 'new1', name: 'Tamamlandı', color: 'green' }] });
    const kept = { id: 'k', name: 'Orta', color: 'brown' as const };
    expect(conv(PROPS.select, to('multi_select'), 'opt-orta', ctx([kept]))).toEqual({ value: ['k'] });
    expect(conv(PROPS.multi_select, to('select'), []).value).toBeNull();
  });

  it('text-like → date', () => {
    const d = (start: string, end: string | null = null) => ({ start, end, tz: null });
    expect(fromText('2026-12-01', 'date').value).toEqual(d('2026-12-01'));
    expect(fromText('2026-12-01T10:30', 'date').value).toEqual(d('2026-12-01T10:30'));
    // Z or an offset names an instant: kept in the workspace's zone, which the value carries (P5-R75; UTC without one).
    const z = (start: string, tz: string) => ({ start, end: null, tz });
    expect(fromText('2026-12-01T10:30:45Z', 'date').value).toEqual(z('2026-12-01T10:30', 'UTC'));
    expect(fromText('2026-12-01T10:30+03:00', 'date').value).toEqual(z('2026-12-01T07:30', 'UTC'));
    expect(fromText('2026-12-01T10:30:45Z', 'date', { ...ctx(), tz: 'Europe/Istanbul' }).value).toEqual(z('2026-12-01T13:30', 'Europe/Istanbul'));
    expect(fromText('1.12.2026', 'date').value).toEqual(d('2026-12-01'));
    expect(fromText('01/12/2026', 'date').value).toEqual(d('2026-12-01'));
    expect(fromText('2026-12-01 → 2026-12-03', 'date').value).toEqual(d('2026-12-01', '2026-12-03'));
    for (const t of ['yarın', '31.2.2026', '2026-13-01', '12/31', '']) expect(fromText(t, 'date').value, t).toBeNull();
  });

  it('text-like → checkbox', () => {
    for (const t of ['true', 'Yes', 'EVET', 'evet', '1', '✓', ' yes ']) expect(fromText(t, 'checkbox').value, t).toBe(true);
    for (const t of ['no', 'hayır', '0', '2', '']) expect(fromText(t, 'checkbox').value, t).toBe(false);
  });

  it('text-like → people matches a name or email exactly, case-insensitively', () => {
    expect(fromText('deniz kaya, ECE@ornek.test, Bilinmeyen', 'people').value).toEqual([USERS[0].id, USERS[1].id]);
    expect(fromText('Deniz', 'people').value).toBeNull();
    expect(conv(PROPS.created_by, to('people'), USERS[1].id).value).toEqual([USERS[1].id]);
    // Case folding is not locale-sensitive: ASCII I matches i, and İ, I, ı, i are one letter.
    expect(fromText('ILKER@ORNEK.TEST', 'people').value).toEqual([USERS[2].id]);
    expect(fromText('irmak', 'people').value).toEqual([USERS[2].id]);
    expect(fromText('IŞIK', 'people').value).toEqual([USERS[3].id]);
  });

  it('a script address never becomes a url value', () => {
    expect(fromText('javascript:alert(1)', 'url').value).toBeNull();
    expect(fromText(' DATA:text/html,x', 'url').value).toBeNull();
    expect(fromText('javascript:alert(1)', 'phone').value).toBe('javascript:alert(1)');
  });

  it('number → checkbox: non-zero is true', () => {
    expect(conv(PROPS.number, to('checkbox'), 3).value).toBe(true);
    expect(conv(PROPS.number, to('checkbox'), -0.5).value).toBe(true);
    expect(conv(PROPS.number, to('checkbox'), 0).value).toBe(false);
  });

  it('anything → relation, rollup, formula, created_*, last_edited_*, unique_id drops the stored value', () => {
    for (const type of ['relation', 'rollup', 'formula', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'unique_id'] as const) {
      expect(conv(PROPS.rich_text, to(type), rich('x')), type).toEqual({ value: null });
      expect(conv(PROPS.relation, to(type), [ROW_IDS[0]]), type).toEqual({ value: null });
    }
  });

  it('the title property is never converted', () => {
    expect(convertValue(PROPS.title, to('rich_text'), 'Ad', ctx())).toEqual({ ok: false, code: 'title_property_fixed' });
    expect(convertValue(PROPS.rich_text, to('title'), rich('Ad'), ctx())).toEqual({ ok: false, code: 'title_property_fixed' });
    expect(convertValue(PROPS.rich_text, to('url'), rich('x'), ctx())).toEqual({ ok: true, value: 'x' });
  });

  it('an empty value stays empty', () => {
    for (const type of ['number', 'select', 'multi_select', 'date', 'people', 'checkbox', 'url'] as const) {
      expect(conv(PROPS.rich_text, to(type), undefined).value, type).toBeNull();
      expect(conv(PROPS.select, to(type), null).value, type).toBeNull();
    }
  });
});
