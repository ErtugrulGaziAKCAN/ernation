import { describe, expect, it } from 'vitest';
import {
  displayText,
  formatDateValue,
  formatNumber,
  fromAgentValue,
  toAgentValue,
  type ConvertCtx,
  type DateValue,
  type DisplayCtx,
  type NumberConfig,
  type PropertyDef,
} from '../src/database';
import { PROPS, ROW_IDS, ROWS, USERS } from './fixtures/database';

const FILE = '7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f/c0000000-0000-4000-8000-000000000002';
const NOW = Date.parse('2026-11-30T12:00:00Z');
const num = (cfg: Partial<NumberConfig>): NumberConfig => ({ format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100, ...cfg });
const day = (start: string, end: string | null = null, tz: string | null = null): DateValue => ({ start, end, tz });
const full = { date_format: 'full', time_format: '24' } as const;
const at = (locale: 'tr' | 'en', tz = 'Europe/Istanbul') => ({ locale, tz, now: NOW });

function dctx(locale: 'tr' | 'en' = 'en'): DisplayCtx {
  return {
    locale,
    tz: 'Europe/Istanbul',
    now: NOW,
    users: new Map(USERS.map((u) => [u.id, { name: u.name, email: u.email }])),
    titles: new Map([[ROW_IDS[1], 'Giriş ekranı'], [ROW_IDS[2], 'Test planı']]),
  };
}

describe('formatNumber', () => {
  it('formats by format and locale', () => {
    expect(formatNumber(1234.5, num({ format: 'number_with_commas' }), 'en')).toBe('1,234.5');
    expect(formatNumber(1234.5, num({ format: 'number_with_commas' }), 'tr')).toBe('1.234,5');
    expect(formatNumber(1234.5, num({}), 'en')).toBe('1234.5');
    expect(formatNumber(1234.5, num({}), 'tr')).toBe('1234,5');
    expect(formatNumber(0.25, num({ format: 'percent' }), 'en')).toBe('25%');
    expect(formatNumber(0.25, num({ format: 'percent' }), 'tr')).toBe('%25');
    expect(formatNumber(10, num({ format: 'lira' }), 'tr')).toBe('₺10,00');
    expect(formatNumber(10, num({ format: 'euro' }), 'en')).toBe('€10.00');
    expect(formatNumber(10, num({ format: 'EUR' }), 'en')).toBe('€10.00');
    expect(formatNumber(2.5, num({ decimals: 0 }), 'en')).toBe('3');
    expect(formatNumber(2, num({ decimals: 2 }), 'tr')).toBe('2,00');
    expect(formatNumber(1500, num({ format: 'yen' }), 'en')).toBe('¥1,500');
  });
});

describe('formatDateValue', () => {
  it('formats a date by date_format', () => {
    expect(formatDateValue(day('2026-12-01'), full, at('en'))).toBe('December 1, 2026');
    expect(formatDateValue(day('2026-12-01'), full, at('tr'))).toBe('1 Aralık 2026');
    expect(formatDateValue(day('2026-12-01'), { ...full, date_format: 'short' }, at('en'))).toBe('Dec 1, 2026');
    expect(formatDateValue(day('2026-12-01'), { ...full, date_format: 'dmy' }, at('tr'))).toBe('01/12/2026');
    expect(formatDateValue(day('2026-12-01'), { ...full, date_format: 'mdy' }, at('en'))).toBe('12/01/2026');
    expect(formatDateValue(day('2026-12-01'), { ...full, date_format: 'ymd' }, at('en'))).toBe('2026/12/01');
  });

  it('relative dates count calendar days in the viewer time zone', () => {
    const rel = { ...full, date_format: 'relative' } as const;
    expect(formatDateValue(day('2026-12-01'), rel, at('en'))).toBe('Tomorrow');
    expect(formatDateValue(day('2026-12-01'), rel, at('tr'))).toBe('Yarın');
    expect(formatDateValue(day('2026-11-30'), rel, at('en'))).toBe('Today');
    expect(formatDateValue(day('2026-11-29'), rel, at('tr'))).toBe('Dün');
    // 22:30 UTC is already 1 December in Istanbul, still 30 November in UTC.
    const late = Date.parse('2026-11-30T22:30:00Z');
    expect(formatDateValue(day('2026-12-01'), rel, { locale: 'en', tz: 'Europe/Istanbul', now: late })).toBe('Today');
    expect(formatDateValue(day('2026-12-01'), rel, { locale: 'en', tz: 'UTC', now: late })).toBe('Tomorrow');
    expect(formatDateValue(day('2027-03-01'), rel, at('en'))).toBe('March 1, 2027');
  });

  it('a range shows both ends', () => {
    expect(formatDateValue(day('2026-12-01', '2026-12-03'), full, at('en'))).toBe('December 1, 2026 → December 3, 2026');
  });

  it('shows the time as written (P5-R75): a wall time with a zone in its zone, a floating time as it is', () => {
    expect(formatDateValue(day('2026-12-03T09:30', null, 'Europe/Istanbul'), full, at('en', 'UTC'))).toBe('December 3, 2026 09:30');
    expect(formatDateValue(day('2026-12-03T09:30'), full, at('en'))).toBe('December 3, 2026 09:30');
    expect(formatDateValue(day('2026-12-03T21:30'), full, at('tr'))).toBe('3 Aralık 2026 21:30');
    // The reviewer's probe: 22:30 written in UTC shows 30 Kasım 22:30 to an Istanbul reader.
    expect(formatDateValue(day('2026-11-30T22:30', null, 'UTC'), full, at('tr', 'Europe/Istanbul'))).toBe('30 Kasım 2026 22:30');
    expect(formatDateValue(day('2026-12-03T14:05', null, 'UTC'), { ...full, time_format: '12' }, at('en'))).toBe('December 3, 2026 2:05 PM');
  });
});

describe('displayText', () => {
  const row = ROWS[0]!.props;
  it('shows each stored value as text', () => {
    const c = dctx();
    expect(displayText(PROPS.title, 'Ana sayfa', c)).toBe('Ana sayfa');
    expect(displayText(PROPS.rich_text, row.aciklama, c)).toBe('İlk taslak hazır');
    expect(displayText(PROPS.number, 3, c)).toBe('3');
    expect(displayText(PROPS.select, 'opt-yuks', c)).toBe('Yüksek');
    expect(displayText(PROPS.multi_select, row.etiket01, c)).toBe('tasarım, test');
    expect(displayText(PROPS.status, 'st-surer', c)).toBe('Sürüyor');
    expect(displayText(PROPS.date, row.teslim01, c)).toBe('December 1, 2026');
    expect(displayText(PROPS.people, [USERS[0].id, 'c0000000-0000-4000-8000-00000000dead', USERS[1].id], c)).toBe('Deniz Kaya, Ece Yıldız');
    expect(displayText(PROPS.files, row.ekler001, c)).toBe('taslak.pdf');
    expect(displayText(PROPS.checkbox, true, c)).toBe('Yes');
    expect(displayText(PROPS.checkbox, false, dctx('tr'))).toBe('Hayır');
    expect(displayText(PROPS.url, 'https://ornek.test', c)).toBe('https://ornek.test');
    expect(displayText(PROPS.relation, row.ilgili01, c)).toBe('Giriş ekranı, Test planı');
    expect(displayText(PROPS.place, row.konum001, c)).toBe('Ofis');
    expect(displayText(PROPS.unique_id, 7, c)).toBe('GRV-7');
    expect(displayText(PROPS.created_by, USERS[1].id, c)).toBe('Ece Yıldız');
    expect(displayText(PROPS.created_time, Date.parse('2026-12-01T07:00:00Z'), c)).toBe('December 1, 2026 10:00');
    expect(displayText(PROPS.formula, { t: 'number', v: 6 }, c)).toBe('6');
    expect(displayText(PROPS.rollup, { t: 'list', v: [{ t: 'text', v: 'a' }, { t: 'boolean', v: true }] }, c)).toBe('a, Yes');
    expect(displayText(PROPS.formula, { t: 'error', code: 'type' }, c)).toBe('');
  });

  it('an empty or malformed value shows nothing', () => {
    for (const p of Object.values(PROPS)) {
      expect(displayText(p as PropertyDef, undefined, dctx()), p.type).toBe('');
      expect(displayText(p as PropertyDef, { bogus: true }, dctx()), p.type).toBe('');
    }
  });
});

describe('agent format', () => {
  const actx = { ...dctx(), origin: 'https://ernation.test' };
  const cctx = (): ConvertCtx & { origin: string } => {
    let n = 0;
    return { newId: () => `new${++n}`, users: USERS, optionsByName: new Map(), titles: new Map(), origin: 'https://ernation.test', tz: 'Europe/Istanbul' };
  };

  it('writes names instead of ids', () => {
    const row = ROWS[0]!.props;
    expect(toAgentValue(PROPS.select, 'opt-yuks', actx)).toBe('Yüksek');
    expect(toAgentValue(PROPS.status, 'st-surer', actx)).toBe('Sürüyor');
    expect(toAgentValue(PROPS.multi_select, row.etiket01, actx)).toEqual(['tasarım', 'test']);
    expect(toAgentValue(PROPS.people, row.sorumlu1, actx)).toEqual(['deniz@ornek.test']);
    expect(toAgentValue(PROPS.rich_text, row.aciklama, actx)).toBe('İlk taslak **hazır**');
    expect(toAgentValue(PROPS.date, row.teslim01, actx)).toEqual({ start: '2026-12-01', end: null, tz: null });
    expect(toAgentValue(PROPS.files, row.ekler001, actx)).toEqual([
      { name: 'taslak.pdf', url: 'https://ernation.test/api/files/7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f/c0000000-0000-4000-8000-000000000001' },
    ]);
    expect(toAgentValue(PROPS.relation, row.ilgili01, actx)).toEqual([`https://ernation.test/p/${ROW_IDS[1]}`, `https://ernation.test/p/${ROW_IDS[2]}`]);
    expect(toAgentValue(PROPS.unique_id, 7, actx)).toEqual({ prefix: 'GRV', number: 7 });
    expect(toAgentValue({ ...PROPS.unique_id, config: { prefix: null } }, 7, actx)).toEqual({ prefix: null, number: 7 });
    expect(toAgentValue(PROPS.created_time, Date.parse('2026-12-01T07:00:00Z'), actx)).toBe('2026-12-01T07:00:00.000Z');
    expect(toAgentValue(PROPS.created_by, USERS[1].id, actx)).toBe('ece@ornek.test');
    expect(toAgentValue(PROPS.formula, { t: 'list', v: [{ t: 'number', v: 1 }, { t: 'date', v: day('2026-12-01') }] }, actx))
      .toEqual([1, { start: '2026-12-01', end: null, tz: null }]);
    expect(toAgentValue(PROPS.checkbox, undefined, actx)).toBe(false);
    expect(toAgentValue(PROPS.number, undefined, actx)).toBeNull();
  });

  it('reads names, emails, links and markdown into stored values', () => {
    const ok = (p: PropertyDef, v: unknown) => {
      const r = fromAgentValue(p, v, cctx());
      if (!r.ok) throw new Error(r.code);
      return r;
    };
    expect(ok(PROPS.select, 'Orta').value).toBe('opt-orta');
    expect(ok(PROPS.select, 'Acil')).toEqual({ ok: true, value: 'new1', newOptions: [{ id: 'new1', name: 'Acil', color: 'default' }] });
    expect(ok(PROPS.status, 'Tamamlandı').value).toBe('st-bitti');
    expect(fromAgentValue(PROPS.status, 'Yok', cctx())).toEqual({ ok: false, code: 'invalid_status_option', params: { option: 'Yok' } });
    expect(ok(PROPS.multi_select, ['test', 'yeni']).value).toEqual(['tag-test', 'new1']);
    expect(ok(PROPS.people, ['ECE@ornek.test', USERS[0].id]).value).toEqual([USERS[1].id, USERS[0].id]);
    expect(ok(PROPS.people, 'ILKER@ORNEK.TEST').value).toEqual([USERS[2].id]);
    expect(fromAgentValue(PROPS.people, ['kimse@ornek.test'], cctx())).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Sorumlu' } });
    expect(ok(PROPS.relation, [ROW_IDS[1], `https://ernation.test/p/${ROW_IDS[2].toUpperCase()}`]).value).toEqual([ROW_IDS[1], ROW_IDS[2]]);
    // Notion-style links and ids: 32 hex digits, after a title slug or alone.
    const hex = (id: string) => id.replace(/-/g, '');
    expect(ok(PROPS.relation, [`https://www.notion.so/ornek/Proje-A-${hex(ROW_IDS[3])}?pvs=4`, hex(ROW_IDS[4])]).value).toEqual([ROW_IDS[3], ROW_IDS[4]]);
    expect(fromAgentValue(PROPS.relation, [`${hex(ROW_IDS[3])}ab`], cctx()).ok).toBe(false);
    expect(ok(PROPS.rich_text, 'İlk taslak **hazır**').value).toEqual(ROWS[0]!.props.aciklama);
    expect(ok(PROPS.date, '2026-12-01').value).toEqual(day('2026-12-01'));
    expect(ok(PROPS.date, { start: '2026-12-01T09:00', tz: 'Europe/Istanbul' }).value).toEqual(day('2026-12-01T09:00', null, 'Europe/Istanbul'));
    // Seconds are dropped; a Z or an offset is an instant kept in the workspace's zone, which the value carries (P5-R75).
    expect(ok(PROPS.date, '2026-12-01T10:00:00Z').value).toEqual(day('2026-12-01T13:00', null, 'Europe/Istanbul'));
    expect(ok(PROPS.date, '2026-12-01T10:00:30.5+03:00').value).toEqual(day('2026-12-01T10:00', null, 'Europe/Istanbul'));
    // A floating time (no offset, no zone) stays as written.
    expect(ok(PROPS.date, '2026-12-01T10:00').value).toEqual(day('2026-12-01T10:00'));
    expect(ok(PROPS.date, { start: '2026-12-01T09:00:59', tz: 'Europe/Istanbul' }).value).toEqual(day('2026-12-01T09:00', null, 'Europe/Istanbul'));
    expect(ok(PROPS.date, { start: '2026-12-01T09:00:00-05:00', end: '2026-12-01T15:00:00Z', tz: 'Europe/Istanbul' }).value)
      .toEqual(day('2026-12-01T17:00', '2026-12-01T18:00', 'Europe/Istanbul'));
    expect(fromAgentValue(PROPS.date, '1 Aralık', cctx()).ok).toBe(false);
    // An offset with a zone the runtime does not know is refused, never stored as UTC (P5-R79).
    expect(fromAgentValue(PROPS.date, { start: '2026-12-01T10:00:00Z', tz: 'Foo/Bar' }, cctx())).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Teslim' } });
    expect(fromAgentValue(PROPS.date, { start: '2026-12-01T10:00', tz: 'Foo/Bar' }, cctx()).ok).toBe(false);
    expect(ok(PROPS.files, [{ name: 'a.pdf', url: 'https://ornek.test/a.pdf' }]).value).toEqual([{ name: 'a.pdf', url: 'https://ornek.test/a.pdf' }]);
    // A link to an uploaded file of this workspace is stored as its path again.
    expect(ok(PROPS.files, [{ name: 'b.png', url: `https://ernation.test/api/files/${FILE}` }]).value).toEqual([{ name: 'b.png', url: `/api/files/${FILE}` }]);
    expect(ok(PROPS.number, 4).value).toBe(4);
    expect(ok(PROPS.select, null).value).toBeNull();
    expect(fromAgentValue(PROPS.formula, 1, cctx())).toEqual({ ok: false, code: 'property_read_only', params: { property: 'Tutar' } });
  });

  it('round-trips every fixture value', () => {
    const byId = new Map(Object.values(PROPS).map((p) => [p.id as string, p as PropertyDef]));
    for (const r of ROWS) {
      for (const [id, v] of Object.entries(r.props)) {
        const p = byId.get(id)!;
        const back = fromAgentValue(p, toAgentValue(p, v, actx), cctx());
        expect(back, `${r.title} ${p.name}`).toEqual({ ok: true, value: v });
      }
    }
  });
});
