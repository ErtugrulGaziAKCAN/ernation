import { describe, expect, it } from 'vitest';
import { normalizeValue, type PropertyDef, type Schema } from '../src/database';
import type { InlineContent } from '../src/blocks/types';
import { fromNotionPropertyInput, fromNotionValue, rowValue, toNotionPage, toNotionProperty, toNotionValue, type NotionCtx, type NotionRowInput } from '../src/notion';
import { CTX, DB, DS, EXPECTED, EXPECTED_SCHEMA, HIDDEN_DB, HIDDEN_PAGE, META, ORIGIN, P, PARENT_PAGE, PEOPLE, ROW, ROWS, SCHEMA } from './fixtures/notion-objects';

// Plan 7 Task 2: property schemas, property values and page objects in Notion's shapes
// (Notion-Version 2025-09-03), and Notion inputs back to Plan 4's normalizeValue input.

const cell = rowValue;
/** The reader's context with the row's own schema, as toNotionPage gives it (rollup targets). */
const VCTX = { ...CTX, schema: SCHEMA };
const PCTX = { dataSourceOf: CTX.dataSourceOf, dbOf: (ds: string) => (ds === DS ? DB : ds), schema: SCHEMA, schemaOf: (db: string) => (db === DB ? SCHEMA : null) };
const vctx = { newId: () => 'yeni0001', isUser: () => true };

describe('toNotionValue', () => {
  it('every type of the fixture → the expected JSON', () => {
    for (const prop of SCHEMA.properties) expect(toNotionValue(prop, cell(prop, ROW), VCTX), prop.name).toEqual(EXPECTED[prop.name]);
  });

  it('rollup array items keep the Notion type of their source property: titles, unique ids, selects, times', () => {
    const rollup = (id: string, target: string) => ({ id, name: id, type: 'rollup', config: { relation: 'bagli001', target, function: 'show_original' } }) as unknown as PropertyDef;
    const list = (...v: unknown[]) => ({ t: 'list', v });
    const array = (prop: PropertyDef, c: unknown, ctx: NotionCtx = VCTX) => ((toNotionValue(prop, c, ctx) as { rollup: { array: unknown[] } }).rollup.array);
    const titles = rollup('adlar001', 'title');
    expect(array(titles, list({ t: 'text', v: 'Giriş' }, { t: 'text', v: 'Çıkış' }))).toEqual([
      { type: 'title', title: [{ type: 'text', text: { content: 'Giriş', link: null }, annotations: expect.any(Object), plain_text: 'Giriş', href: null }] },
      { type: 'title', title: [expect.objectContaining({ plain_text: 'Çıkış' })] },
    ]);
    expect(array(rollup('kimlikl1', 'kimlik01'), list({ t: 'number', v: 3 }, { t: 'number', v: 9 }))).toEqual([
      { type: 'unique_id', unique_id: { prefix: 'GRV', number: 3 } },
      { type: 'unique_id', unique_id: { prefix: 'GRV', number: 9 } },
    ]);
    expect(array(rollup('oncel002', 'oncelik1'), list({ t: 'text', v: 'Yüksek' }))).toEqual([{ type: 'select', select: { id: 'op-yuks', name: 'Yüksek', color: 'red' } }]);
    expect(array(rollup('durum002', 'durum001'), list({ t: 'text', v: 'Yeni' }))).toEqual([{ type: 'status', status: { id: 'st-yeni', name: 'Yeni', color: 'default' } }]);
    expect(array(rollup('etik0002', 'etiket01'), list({ t: 'text', v: 'veri' }))).toEqual([{ type: 'multi_select', multi_select: [{ id: 'tg-b', name: 'veri', color: 'blue' }] }]);
    expect(array(rollup('adres002', 'adres001'), list({ t: 'text', v: 'https://ornek.test' }))).toEqual([{ type: 'url', url: 'https://ornek.test' }]);
    expect(array(rollup('tel00002', 'tel00001'), list({ t: 'text', v: '+90 1' }))).toEqual([{ type: 'phone_number', phone_number: '+90 1' }]);
    expect(array(rollup('olusma02', 'olusma01'), list({ t: 'date', v: { start: '2026-11-20T12:00', end: null, tz: 'Europe/Istanbul' } }))).toEqual([
      { type: 'created_time', created_time: '2026-11-20T09:00:00.000Z' },
    ]);
    expect(array(rollup('olusan02', 'olusan01'), list({ t: 'person', v: PEOPLE.ada }))).toEqual([{ type: 'created_by', created_by: { object: 'user', id: PEOPLE.ada, name: 'Ada' } }]);
    expect(array(rollup('bagli002', 'bagli001'), list({ t: 'page', v: ROWS.other }, { t: 'page', v: HIDDEN_PAGE }))).toEqual([{ type: 'relation', relation: [{ id: ROWS.other }] }]);
    // Without the related schema (or over a masked relation) an item falls back to its own kind.
    expect(array(titles, list({ t: 'text', v: 'Giriş' }), CTX)).toEqual([{ type: 'rich_text', rich_text: [expect.objectContaining({ plain_text: 'Giriş' })] }]);
  });

  it('empty values read as Notion empties', () => {
    const empty = Object.fromEntries(SCHEMA.properties.map((p) => [p.name, toNotionValue(p, null, CTX)]));
    expect(empty).toMatchObject({
      Görev: { title: [] },
      Notlar: { rich_text: [] },
      Puan: { number: null },
      Öncelik: { select: null },
      Etiketler: { multi_select: [] },
      Durum: { status: null },
      Tarih: { date: null },
      Kişiler: { people: [], has_more: false },
      Dosyalar: { files: [] },
      Bitti: { checkbox: false },
      Adres: { url: null },
      Telefon: { phone_number: null },
      Bağlı: { relation: [], has_more: false },
      Toplam: { rollup: { type: 'number', number: null, function: 'sum' } },
      Puanlar: { rollup: { type: 'array', array: [], function: 'show_original' } },
      'İki kat': { formula: { type: 'number', number: null } },
      Kimlik: { unique_id: { prefix: 'GRV', number: null } },
      Oluşma: { created_time: null },
      Oluşturan: { created_by: null },
      Yer: { place: null },
    });
  });

  it('phone is phone_number', () => {
    expect(toNotionValue(P.phone!, '+90 1', CTX)).toEqual({ id: 'tel00001', type: 'phone_number', phone_number: '+90 1' });
    expect(toNotionProperty(P.phone!, PCTX)).toMatchObject({ type: 'phone_number', phone_number: {} });
    expect(fromNotionValue(P.phone!, { phone_number: '+90 2' })).toEqual({ ok: true, value: '+90 2' });
    expect(fromNotionValue(P.phone!, { phone: '+90 3' })).toEqual({ ok: true, value: '+90 3' });
    expect(fromNotionPropertyInput('Tel', { phone_number: {} })).toEqual({ ok: true, input: { name: 'Tel', type: 'phone', config: {} } });
    expect(fromNotionPropertyInput('Tel', { type: 'phone', phone: {} })).toEqual({ ok: true, input: { name: 'Tel', type: 'phone', config: {} } });
  });

  it('a relation of 30 ids shows 25 and has_more true', () => {
    const ids = Array.from({ length: 30 }, (_, i) => `d0000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    const out = toNotionValue(P.relation!, ids, CTX) as { relation: { id: string }[]; has_more: boolean };
    expect(out.relation).toEqual(ids.slice(0, 25).map((id) => ({ id })));
    expect(out.has_more).toBe(true);
    const people = toNotionValue(P.people!, ids, CTX) as { people: unknown[]; has_more: boolean };
    expect(people.people).toHaveLength(25);
    expect(people.has_more).toBe(true);
  });

  it('a relation to a hidden row omits it, and never counts it', () => {
    const out = toNotionValue(P.relation!, [HIDDEN_PAGE, ROWS.other, { hidden: 4 }, { $hidden: 2 }], CTX);
    expect(out).toEqual({ id: 'bagli001', type: 'relation', relation: [{ id: ROWS.other }], has_more: false });
    // 25 visible + hidden ones: has_more stays false.
    const ids = Array.from({ length: 25 }, (_, i) => `d0000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    expect(toNotionValue(P.relation!, [...ids, HIDDEN_PAGE], CTX)).toMatchObject({ has_more: false });
  });

  it('date values keep their instant and offset both ways', () => {
    const date = (v: unknown) => (toNotionValue(P.date!, v, CTX) as { date: unknown }).date;
    expect(date({ start: '2026-12-01T00:30', end: null, tz: 'Europe/Istanbul' })).toEqual({ start: '2026-12-01T00:30:00.000+03:00', end: null, time_zone: null });
    expect(date({ start: '2026-12-01', end: null, tz: null })).toEqual({ start: '2026-12-01', end: null, time_zone: null });
    expect(date({ start: '2026-12-01', end: '2026-12-03', tz: null })).toEqual({ start: '2026-12-01', end: '2026-12-03', time_zone: null });
    // A floating date-time (zone null) reads as UTC, as the filters read it (NotionCtx.tz is not applied).
    expect(date({ start: '2026-12-01T09:00', end: null, tz: null })).toEqual({ start: '2026-12-01T09:00:00.000+00:00', end: null, time_zone: null });
    expect(date({ start: '2026-12-01T09:00', end: null, tz: null })).toEqual((toNotionValue(P.date!, { start: '2026-12-01T09:00', end: null, tz: null }, { ...CTX, tz: 'Asia/Tokyo' }) as { date: unknown }).date);
    expect(date({ start: '2026-07-01T12:00', end: '2026-07-01T13:15', tz: 'America/New_York' })).toEqual({
      start: '2026-07-01T12:00:00.000-04:00',
      end: '2026-07-01T13:15:00.000-04:00',
      time_zone: null,
    });

    // An offset date-time is stored as the same instant, with an explicit zone (P5-R75).
    const z = fromNotionValue(P.date!, { date: { start: '2026-11-30T21:30:00.000Z' } });
    expect(z).toEqual({ ok: true, value: { start: '2026-11-30T21:30', end: null, tz: 'UTC' } });
    const back = (toNotionValue(P.date!, (z as { value: unknown }).value, CTX) as { date: { start: string } }).date.start;
    expect(Date.parse(back)).toBe(Date.parse('2026-11-30T21:30:00.000Z'));
    // The Istanbul read-back above, written again, keeps its instant.
    const ist = fromNotionValue(P.date!, { date: { start: '2026-12-01T00:30:00.000+03:00' } });
    expect(ist).toEqual({ ok: true, value: { start: '2026-11-30T21:30', end: null, tz: 'UTC' } });
    // With a time_zone, the wall time in that zone.
    expect(fromNotionValue(P.date!, { date: { start: '2026-11-30T21:30:00.000Z', time_zone: 'Europe/Istanbul' } })).toEqual({
      ok: true,
      value: { start: '2026-12-01T00:30', end: null, tz: 'Europe/Istanbul' },
    });
    expect(fromNotionValue(P.date!, { date: { start: '2026-12-01T09:00', time_zone: 'Europe/Istanbul' } })).toEqual({
      ok: true,
      value: { start: '2026-12-01T09:00', end: null, tz: 'Europe/Istanbul' },
    });
    expect(fromNotionValue(P.date!, { date: { start: '2026-12-01', end: '2026-12-02' } })).toEqual({ ok: true, value: { start: '2026-12-01', end: '2026-12-02', tz: null } });
    // A time without a zone is floating; its seconds (and any fraction) are dropped, as stored points hold minutes.
    expect(fromNotionValue(P.date!, { date: { start: '2026-12-01T09:00:59.123456' } })).toEqual({ ok: true, value: { start: '2026-12-01T09:00', end: null, tz: null } });
    expect(fromNotionValue(P.date!, { date: { start: '2026-11-30T21:30:45.5Z' } })).toEqual({ ok: true, value: { start: '2026-11-30T21:30', end: null, tz: 'UTC' } });
    expect(fromNotionValue(P.date!, { date: null })).toEqual({ ok: true, value: null });
    for (const bad of [{ start: 'dün' }, { start: '2026-12-01', time_zone: 'Mars/Olympus' }, { start: '2026-12-01T10:00:00.000Z', end: '2026-12-02' }]) {
      expect(fromNotionValue(P.date!, { date: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, code: 'invalid_property_value' });
    }
  });

  it('a restricted formula → {type: "number", number: null}', () => {
    const restricted = { t: 'error', code: 'restricted' };
    expect(toNotionValue(P.formula!, restricted, CTX)).toEqual({ id: 'iki00001', type: 'formula', formula: { type: 'number', number: null } });
    expect(toNotionValue(P.formula!, { t: 'error', code: 'syntax' }, CTX)).toMatchObject({ formula: { type: 'number', number: null } });
    expect(toNotionValue(P.rollup!, restricted, CTX)).toEqual({ id: 'toplam01', type: 'rollup', rollup: { type: 'number', number: null, function: 'sum' } });
    // Other result types, and a list joined by ", ".
    const f = (c: unknown, types = CTX.formulaTypes) => (toNotionValue(P.formula!, c, { ...CTX, formulaTypes: types }) as { formula: unknown }).formula;
    expect(f({ t: 'text', v: 'merhaba' }, new Map())).toEqual({ type: 'string', string: 'merhaba' });
    expect(f({ t: 'boolean', v: true }, new Map())).toEqual({ type: 'boolean', boolean: true });
    expect(f({ t: 'date', v: { start: '2026-12-01', end: null, tz: null } }, new Map())).toEqual({ type: 'date', date: { start: '2026-12-01', end: null, time_zone: null } });
    expect(f({ t: 'list', v: [{ t: 'number', v: 1 }, { t: 'text', v: 'iki' }] }, new Map())).toEqual({ type: 'string', string: '1, iki' });
    expect(f({ t: 'error', code: 'restricted' }, new Map([['iki00001', 'date']]))).toEqual({ type: 'date', date: null });
    expect(f({ t: 'error', code: 'restricted' }, new Map())).toEqual({ type: 'string', string: null });
  });

  it('a hidden value placeholder reads as an absent value and never shows its count', () => {
    for (const prop of [P.relation!, P.people!, P.select!, P.rich_text!]) {
      const out = toNotionValue(prop, { $hidden: 3 }, CTX);
      expect(out).toEqual(toNotionValue(prop, null, CTX));
      expect(JSON.stringify(out)).not.toContain('3');
    }
  });
});

describe('fromNotionValue', () => {
  it('a status value by group-less name round-trips; an unknown status name → invalid_property_value', () => {
    const read = toNotionValue(P.status!, 'st-tamm', CTX) as { status: { name: string; id: string } };
    expect(fromNotionValue(P.status!, { status: { name: read.status.name } })).toEqual({ ok: true, value: 'st-tamm' });
    expect(fromNotionValue(P.status!, { status: { id: read.status.id } })).toEqual({ ok: true, value: 'st-tamm' });
    expect(fromNotionValue(P.status!, { status: { name: 'Bilinmeyen' } })).toEqual({ ok: false, code: 'invalid_property_value', params: { property: 'Durum' } });
    expect(fromNotionValue(P.status!, { status: null })).toEqual({ ok: true, value: null });
  });

  it('formula and created_time inputs → property_read_only', () => {
    expect(fromNotionValue(P.formula!, { formula: { number: 3 } })).toEqual({ ok: false, code: 'property_read_only', params: { property: 'İki kat' } });
    expect(fromNotionValue(P.created_time!, { created_time: '2026-12-01T00:00:00.000Z' })).toMatchObject({ ok: false, code: 'property_read_only' });
    for (const p of [P.rollup!, P.unique_id!, P.created_by!, P.last_edited_time!, P.last_edited_by!]) {
      expect(fromNotionValue(p, {}), p.name).toMatchObject({ ok: false, code: 'property_read_only' });
    }
  });

  it('every writable type → an input normalizeValue takes', () => {
    const cases: [PropertyDef, unknown, unknown][] = [
      [P.title!, { title: [{ text: { content: 'Yeni ' } }, { text: { content: 'görev' }, annotations: { bold: true } }] }, 'Yeni görev'],
      [P.rich_text!, { rich_text: [{ text: { content: 'not' } }] }, [{ type: 'text', text: 'not', styles: {} }]],
      [P.number!, { number: 4 }, 4],
      [P.number!, { number: null }, null],
      [P.select!, { select: { name: 'Düşük' } }, { name: 'Düşük' }],
      [P.select!, { select: { name: 'Orta', color: 'yellow' } }, { name: 'Orta', color: 'yellow' }],
      [P.select!, { select: { id: 'op-yuks' } }, 'op-yuks'],
      [P.multi_select!, { multi_select: [{ name: 'veri' }, { id: 'tg-a' }] }, [{ name: 'veri' }, 'tg-a']],
      [P.people!, { people: [{ object: 'user', id: PEOPLE.ada }] }, [PEOPLE.ada]],
      [P.relation!, { relation: [{ id: ROWS.other.replace(/-/g, '') }] }, [ROWS.other]],
      [P.files!, { files: [{ name: 'a.png', type: 'external', external: { url: 'https://ornek.test/a.png' } }] }, [{ name: 'a.png', url: 'https://ornek.test/a.png' }]],
      [P.files!, { files: [{ name: 'b.pdf', type: 'file_upload', file_upload: { id: 'u1' } }] }, [{ name: 'b.pdf', file_upload: 'u1' }]],
      [P.checkbox!, { checkbox: false }, false],
      [P.url!, { url: 'https://ornek.test' }, 'https://ornek.test'],
      [P.email!, { email: 'a@ornek.test' }, 'a@ornek.test'],
      [P.place!, { place: { name: 'Ev', address: 'Sok. 2', lat: 1, lon: 2 } }, { name: 'Ev', address: 'Sok. 2', lat: 1, lng: 2 }],
    ];
    for (const [prop, input, value] of cases) {
      const r = fromNotionValue(prop, input, { stored: null, visible: CTX.visible, origin: ORIGIN });
      expect(r, `${prop.name} ${JSON.stringify(input)}`).toEqual({ ok: true, value });
      if (prop.type !== 'files' || !JSON.stringify(input).includes('file_upload')) expect(normalizeValue(prop, value, vctx).ok, prop.name).toBe(true);
    }
  });

  it('reads of a row write back unchanged (title, rich text, select, people, relation, files, place)', () => {
    for (const prop of [P.title!, P.rich_text!, P.select!, P.multi_select!, P.status!, P.date!, P.people!, P.relation!, P.files!, P.checkbox!, P.place!]) {
      const read = toNotionValue(prop, cell(prop, ROW), CTX);
      const r = fromNotionValue(prop, read, { stored: cell(prop, ROW), visible: CTX.visible, origin: ORIGIN });
      expect(r.ok, prop.name).toBe(true);
      const n = normalizeValue(prop, (r as { value: unknown }).value, vctx);
      expect(n.ok, prop.name).toBe(true);
    }
  });

  it('an echoed read moves a zoned value to UTC: the instant is kept, the shown zone is not (P5-R75)', () => {
    const stored = { start: '2026-12-01T00:30', end: null, tz: 'Europe/Istanbul' };
    const back = fromNotionValue(P.date!, toNotionValue(P.date!, stored, CTX));
    expect(back).toEqual({ ok: true, value: { start: '2026-11-30T21:30', end: null, tz: 'UTC' } });
  });

  it('a long text value is refused, never truncated', () => {
    expect(fromNotionValue(P.rich_text!, { rich_text: [{ text: { content: 'x'.repeat(2001) } }] })).toEqual({ ok: false, code: 'text_too_long', params: { max: 2000 } });
  });

  it('a value of another type key is refused', () => {
    expect(fromNotionValue(P.number!, { rich_text: [] })).toMatchObject({ ok: false, code: 'invalid_property_value' });
    expect(fromNotionValue(P.number!, { number: 'üç' })).toMatchObject({ ok: false, code: 'invalid_property_value' });
    expect(fromNotionValue(P.people!, { people: [{ id: 'me' }] })).toMatchObject({ ok: false, code: 'invalid_property_value' });
  });
});

describe('toNotionProperty and fromNotionPropertyInput', () => {
  it('every type of the fixture → the expected property schema', () => {
    for (const prop of SCHEMA.properties) expect(toNotionProperty(prop, PCTX), prop.name).toEqual(EXPECTED_SCHEMA[prop.name]);
  });

  it('a relation property whose target database is masked has no data_source_id or database_id', () => {
    const out = toNotionProperty(P.hidden_relation!, PCTX);
    expect(out).toEqual(EXPECTED_SCHEMA['Gizli bağ']);
    expect(JSON.stringify(out)).not.toMatch(/data_source_id|database_id/);
    expect(JSON.stringify(toNotionProperty(P.hidden_rollup!, PCTX))).not.toMatch(/rollup_property/);
  });

  it('a self relation pair names its partner (P7-R78: Bağımlı Olduğu ↔ Bunu Bekleyen); a self relation that is its own partner names itself', () => {
    const SELF = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const schema = {
      properties: [
        { id: 'title', name: 'Ad', type: 'title', config: {} },
        { id: 'deps0001', name: 'Bağımlı Olduğu', type: 'relation', config: { target: SELF, partner: 'wait0001', limit: null } },
        { id: 'wait0001', name: 'Bunu Bekleyen', type: 'relation', config: { target: SELF, partner: 'deps0001', limit: null } },
        { id: 'ilgi0001', name: 'İlgili', type: 'relation', config: { target: SELF, partner: 'ilgi0001', limit: null } },
      ],
      sub_items: null,
    } as unknown as Schema;
    const ctx = { dataSourceOf: (db: string) => db, schema, schemaOf: (db: string) => (db === SELF ? schema : null) };
    const out = (id: string) => toNotionProperty(schema.properties.find((p) => p.id === id)!, ctx).relation;
    expect(out('deps0001')).toEqual({ data_source_id: SELF, database_id: SELF, type: 'dual_property', dual_property: { synced_property_id: 'wait0001', synced_property_name: 'Bunu Bekleyen' } });
    expect(out('wait0001')).toEqual({ data_source_id: SELF, database_id: SELF, type: 'dual_property', dual_property: { synced_property_id: 'deps0001', synced_property_name: 'Bağımlı Olduğu' } });
    expect(out('ilgi0001')).toMatchObject({ dual_property: { synced_property_id: 'ilgi0001', synced_property_name: 'İlgili' } });
    // Written back, the pair's input names the partner to make.
    const r = fromNotionPropertyInput('Bağımlı Olduğu', toNotionProperty(schema.properties[1]!, ctx), ctx);
    expect(r).toEqual({ ok: true, input: { name: 'Bağımlı Olduğu', type: 'relation', config: { target: SELF }, two_way: true, partner_name: 'Bunu Bekleyen' } });
  });

  it('an ISO currency maps to its Notion name, one without a Notion name to number', () => {
    const num = (format: string) => toNotionProperty({ ...P.number!, config: { ...(P.number!.config as object), format } } as PropertyDef, PCTX);
    expect(num('TRY')).toMatchObject({ number: { format: 'lira' } });
    expect(num('XAF')).toMatchObject({ number: { format: 'number' } });
    expect(num('percent')).toMatchObject({ number: { format: 'percent' } });
  });

  it('Notion property inputs → PropertyInput', () => {
    const ok = (name: string, input: unknown) => fromNotionPropertyInput(name, input, PCTX);
    expect(ok('Puan', { number: { format: 'dollar' } })).toEqual({ ok: true, input: { name: 'Puan', type: 'number', config: { format: 'dollar' } } });
    expect(ok('Seç', { select: { options: [{ name: 'A', color: 'red' }, { name: 'B' }] } })).toEqual({
      ok: true,
      input: { name: 'Seç', type: 'select', config: { options: [{ name: 'A', color: 'red' }, { name: 'B' }] } },
    });
    expect(ok('Bağ', { relation: { data_source_id: DS, type: 'dual_property', dual_property: { synced_property_name: 'Karşı' } } })).toEqual({
      ok: true,
      input: { name: 'Bağ', type: 'relation', config: { target: DB }, two_way: true, partner_name: 'Karşı' },
    });
    expect(ok('Bağ', { relation: { data_source_id: DS.replace(/-/g, '').toUpperCase() } })).toEqual({
      ok: true,
      input: { name: 'Bağ', type: 'relation', config: { target: DB }, two_way: false },
    });
    expect(ok('Bağ', { relation: { data_source_id: 'yok' } })).toEqual({ ok: false, code: 'invalid_schema' });
    expect(ok('Bağ', { relation: { data_source_id: DS, type: 'single_property', single_property: {} } })).toEqual({
      ok: true,
      input: { name: 'Bağ', type: 'relation', config: { target: DB }, two_way: false },
    });
    expect(ok('Top', { rollup: { relation_property_name: 'Bağlı', rollup_property_name: 'Puan', function: 'average' } })).toEqual({
      ok: true,
      input: { name: 'Top', type: 'rollup', config: { relation: 'bagli001', target: 'puan0001', function: 'average' } },
    });
    expect(ok('F', { formula: { expression: '1 + 1' } })).toEqual({ ok: true, input: { name: 'F', type: 'formula', config: { expression: '1 + 1' } } });
    expect(ok('K', { unique_id: { prefix: 'ABC' } })).toEqual({ ok: true, input: { name: 'K', type: 'unique_id', config: { prefix: 'ABC' } } });
    expect(ok('A', { name: 'B', description: 'açıklama', rich_text: {} })).toEqual({ ok: true, input: { name: 'B', type: 'rich_text', config: {}, description: 'açıklama' } });
    for (const bad of [null, {}, { name: 'x' }, { rich_text: {}, number: {} }, { number: 3 }, { rollup: { function: 'sum' } }, { type: 'button', button: {} }]) {
      expect(ok('X', bad), JSON.stringify(bad)).toEqual({ ok: false, code: 'invalid_schema' });
    }
  });

  it('a read property schema writes back', () => {
    for (const prop of SCHEMA.properties.filter((p) => !p.id.startsWith('gizli'))) {
      const r = fromNotionPropertyInput(prop.name, toNotionProperty(prop, PCTX), PCTX);
      expect(r.ok, prop.name).toBe(true);
      expect((r as { input: { type: string } }).input.type, prop.name).toBe(prop.type);
    }
  });
});

describe('toNotionPage', () => {
  it('a row has parent.type data_source_id and properties limited to ["title"] when asked', () => {
    const page = toNotionPage({ row: ROW, meta: META }, SCHEMA, { ...CTX, properties: ['title'] }) as Record<string, unknown>;
    expect(page).toEqual({
      object: 'page',
      id: ROWS.self,
      created_time: '2026-11-20T09:00:00.000Z',
      last_edited_time: '2026-12-01T10:05:00.000Z',
      created_by: { object: 'user', id: PEOPLE.ada },
      last_edited_by: { object: 'user', id: PEOPLE.can },
      cover: null,
      icon: { type: 'emoji', emoji: '🧭' },
      parent: { type: 'data_source_id', data_source_id: DS, database_id: DB },
      archived: false,
      in_trash: false,
      is_archived: false,
      is_locked: false,
      properties: { Görev: EXPECTED['Görev'] },
      url: `${ORIGIN}/p/${ROWS.self}`,
      public_url: null,
    });
    // By name as well as by id; without the list, every property.
    const byName = toNotionPage({ row: ROW, meta: META }, SCHEMA, { ...CTX, properties: ['Puan', 'tel00001'] }) as { properties: object };
    expect(Object.keys(byName.properties)).toEqual(['Puan', 'Telefon']);
    const all = toNotionPage({ row: ROW, meta: META }, SCHEMA, CTX) as { properties: object };
    expect(all.properties).toEqual(EXPECTED);
  });

  it('toNotionPage of a row whose database is hidden has parent {type: "workspace", workspace: true} and names no database id', () => {
    const meta = { ...META, parent_id: HIDDEN_DB, db_id: HIDDEN_DB };
    const page = toNotionPage({ row: ROW, meta }, SCHEMA, { ...CTX, dataSourceOf: (db) => (db === HIDDEN_DB ? 'ds-gizli' : db) }) as Record<string, unknown>;
    expect(page.parent).toEqual({ type: 'workspace', workspace: true });
    expect(JSON.stringify(page)).not.toContain(HIDDEN_DB);
    expect(JSON.stringify(page)).not.toContain('ds-gizli');
    // The row's hidden-relation count is never shown.
    expect(JSON.stringify(page)).not.toContain('"hidden"');
  });

  it('a plain page: title property only, page or workspace parent, trash, lock, icon and cover kinds', () => {
    const meta = {
      ...META,
      id: ROWS.third,
      parent_kind: 'page',
      parent_id: PARENT_PAGE,
      db_id: undefined,
      icon: `file:${ROWS.third}/f0000000-0000-4000-8000-000000000002`,
      cover: 'url:https://ornek.test/kapak.jpg',
      trashed_at: NOWISH,
      locked: true,
      title: 'Toplantı notları',
    };
    const page = toNotionPage({ meta }, null, CTX) as Record<string, unknown>;
    expect(page).toMatchObject({
      parent: { type: 'page_id', page_id: PARENT_PAGE },
      archived: true,
      in_trash: true,
      is_locked: true,
      icon: { type: 'file', file: { url: `${ORIGIN}/api/files/${ROWS.third}/f0000000-0000-4000-8000-000000000002`, expiry_time: '2026-12-02T09:00:00.000Z' } },
      cover: { type: 'external', external: { url: 'https://ornek.test/kapak.jpg' } },
      properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Toplantı notları' }] } },
    });
    const root = (parent_kind: string, icon: string | null) => toNotionPage({ meta: { ...meta, parent_kind, parent_id: null, icon } }, null, CTX) as Record<string, unknown>;
    expect(root('teamspace', 'icon:star:red')).toMatchObject({ parent: { type: 'workspace', workspace: true }, icon: null });
    expect(root('private', `/api/files/${ROWS.third}/f0000000-0000-4000-8000-000000000003`)).toMatchObject({ icon: { type: 'file' } });
    expect(root('private', 'https://ornek.test/i.png')).toMatchObject({ icon: { type: 'external', external: { url: 'https://ornek.test/i.png' } } });
    expect(root('private', 'yıldız')).toMatchObject({ icon: null });
    expect(root('private', 'color:red')).toMatchObject({ icon: null });
    // A parent page the reader cannot see is never named.
    expect(toNotionPage({ meta: { ...meta, parent_id: HIDDEN_PAGE } }, null, CTX)).toMatchObject({ parent: { type: 'workspace', workspace: true } });
  });

  it('NotionRowInput fixtures compile without worker imports', async () => {
    const sources = import.meta.glob<string>(['../src/notion/**/*.ts', './fixtures/notion-objects.ts'], { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(6);
    for (const [path, text] of Object.entries(sources)) expect(text, path).not.toMatch(/from ['"][^'"]*worker/);
    const row: NotionRowInput = { ...ROW, hidden: undefined };
    expect(row.id).toBe(ROWS.self);
  });
});

const NOWISH = Date.parse('2026-12-01T00:00:00.000Z');

describe('rich text values keep hidden references (P7-R52)', () => {
  const run = (text: string): InlineContent => ({ type: 'text', text, styles: {} });
  const STORED: InlineContent[] = [
    run('Bkz. '),
    { type: 'mention', props: { kind: 'page', id: HIDDEN_PAGE, date: '', label: 'Gizli plan' }, content: undefined },
    run(' ve '),
    { type: 'link', href: `/p/${HIDDEN_PAGE}#b`, content: [{ type: 'text', text: 'gizli bağ', styles: {} }] },
    run(' ile '),
    { type: 'link', href: `/p/${ROWS.other}`, content: [{ type: 'text', text: 'açık bağ', styles: {} }] },
  ];
  const WCTX = { stored: STORED, visible: CTX.visible, origin: ORIGIN };
  const read = () => JSON.parse(JSON.stringify(toNotionValue(P.rich_text!, STORED, CTX))) as { rich_text: Record<string, unknown>[] };

  it('a round trip keeps the hidden mention and the hidden link, and own links are paths again', () => {
    const r = read();
    expect(JSON.stringify(r)).not.toContain(HIDDEN_PAGE);
    expect(fromNotionValue(P.rich_text!, r, WCTX)).toEqual({ ok: true, value: STORED });
    const n = normalizeValue(P.rich_text!, STORED, vctx);
    expect(n.ok).toBe(true);
  });

  it('editing the visible text around a placeholder is allowed', () => {
    const r = read();
    r.rich_text[0] = { text: { content: 'Bakınız: ' } };
    r.rich_text.push({ text: { content: ' (güncel)' } });
    expect(fromNotionValue(P.rich_text!, r, WCTX)).toEqual({ ok: true, value: [run('Bakınız: '), ...STORED.slice(1), run(' (güncel)')] });
  });

  it('deleting a placeholder is refused', () => {
    const r = read();
    const without = { rich_text: r.rich_text.filter((o) => o.$hidden !== 1) };
    expect(fromNotionValue(P.rich_text!, without, WCTX)).toEqual({ ok: false, code: 'hidden_reference_changed', params: { property: 'Notlar' } });
  });

  it('a rich text write without its context (stored value, the writer’s view) is refused: it cannot delete a hidden mention', () => {
    // An echo rebuilt from plain_text (markers dropped) would replace the hidden mention with the label.
    const stripped = { rich_text: read().rich_text.map((o) => ({ text: { content: o.plain_text } })) };
    expect(fromNotionValue(P.rich_text!, stripped)).toEqual({ ok: false, code: 'hidden_reference_changed', params: { property: 'Notlar' } });
    expect(fromNotionValue(P.rich_text!, stripped, { stored: STORED, origin: ORIGIN })).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    expect(fromNotionValue(P.rich_text!, stripped, { visible: CTX.visible, origin: ORIGIN })).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    expect(fromNotionValue(P.rich_text!, stripped, WCTX)).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    // Even a plain overwrite needs the context; with it, and nothing hidden stored, it goes through.
    expect(fromNotionValue(P.rich_text!, { rich_text: [{ text: { content: 'yeni' } }] })).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    expect(fromNotionValue(P.rich_text!, { rich_text: [{ text: { content: 'Erişilemeyen sayfa' } }] }, { ...WCTX, stored: null })).toEqual({ ok: true, value: [run('Erişilemeyen sayfa')] });
    // A title holds no reference: no context needed, a label or a mention is text.
    expect(fromNotionValue(P.title!, { title: [{ text: { content: 'Inaccessible page' } }] })).toEqual({ ok: true, value: 'Inaccessible page' });
  });

  it('a new mention of, or link to, a page the writer cannot see is refused', () => {
    const add = (item: unknown) => fromNotionValue(P.rich_text!, { rich_text: [item] }, { ...WCTX, stored: null });
    expect(add({ mention: { page: { id: HIDDEN_PAGE } }, plain_text: 'Sahte' })).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    expect(add({ text: { content: 'bağ', link: { url: `${ORIGIN}/p/${HIDDEN_PAGE}` } } })).toMatchObject({ ok: false, code: 'hidden_reference_changed' });
    expect(add({ mention: { page: { id: ROWS.other } }, plain_text: 'Diğer' })).toMatchObject({ ok: true });
  });
});

describe('url and files values name only pages the writer sees', () => {
  const W = { stored: null, visible: CTX.visible, origin: ORIGIN };
  const FILE = 'f0000000-0000-4000-8000-000000000001';
  // A malformed value, or one without the writer's view (fail closed).
  const refused = { ok: false, code: 'invalid_property_value' };
  // A well-formed address of a page the writer cannot see: one code for hidden references (P7-R87).
  const hidden = { ok: false, code: 'hidden_reference_changed', params: { property: 'Adres' } };

  it('a url to an unseen page, however spelled, is refused; others are kept as written', () => {
    for (const url of [`/p/${HIDDEN_PAGE}`, `//ernation.example/p/${HIDDEN_PAGE}`, `http://ernation.example/./p/${HIDDEN_PAGE}`, `/api/files/${HIDDEN_PAGE}/${FILE}`]) {
      expect(fromNotionValue(P.url!, { url }, W), url).toEqual(hidden);
    }
    expect(fromNotionValue(P.url!, { url: `/p/${ROWS.other}` }, W)).toEqual({ ok: true, value: `/p/${ROWS.other}` });
    expect(fromNotionValue(P.url!, { url: `https://github.com/p/${HIDDEN_PAGE}` }, W)).toEqual({ ok: true, value: `https://github.com/p/${HIDDEN_PAGE}` });
    // Without the writer's view (or with an empty origin) an address is refused: fail closed.
    expect(fromNotionValue(P.url!, { url: 'https://ornek.test' })).toMatchObject(refused);
    expect(fromNotionValue(P.url!, { url: 'https://ornek.test' }, { ...W, origin: '' })).toMatchObject(refused);
    expect(fromNotionValue(P.url!, { url: null })).toEqual({ ok: true, value: null });
  });

  it('a url or files address of an unseen page, file or peeked row reads as absent, and is never counted (read matches write)', () => {
    const dashless = HIDDEN_PAGE.replace(/-/g, '');
    for (const url of [`/p/${HIDDEN_PAGE}`, `https://ernation.example./p/${dashless}`, `/api/files/${HIDDEN_PAGE}/${FILE}`, `/p/${ROWS.other}?peek=${HIDDEN_PAGE}`]) {
      expect(toNotionValue(P.url!, url, CTX), url).toEqual({ id: 'adres001', type: 'url', url: null });
      expect(fromNotionValue(P.url!, { url }, W), url).toEqual(hidden);
      expect(JSON.stringify(toNotionValue(P.files!, [{ name: 'gizli', url }, { name: 'açık', url: 'https://ornek.test/a.png' }], CTX))).not.toMatch(new RegExp(`${HIDDEN_PAGE}|${dashless}|gizli`));
    }
    expect(toNotionValue(P.files!, [{ name: 'gizli', url: `/api/files/${HIDDEN_PAGE}/${FILE}` }, { name: 'kendi', url: `/api/files/${ROWS.self}/${FILE}` }], CTX)).toEqual({
      id: 'dosya001',
      type: 'files',
      files: [{ name: 'kendi', type: 'file', file: { url: `${ORIGIN}/api/files/${ROWS.self}/${FILE}`, expiry_time: '2026-12-02T09:00:00.000Z' } }],
    });
    expect(toNotionValue(P.url!, `/p/${ROWS.other}?peek=${ROWS.third}`, CTX)).toMatchObject({ url: `/p/${ROWS.other}?peek=${ROWS.third}` });
    expect(fromNotionValue(P.url!, { url: `/p/${ROWS.other}?peek=${ROWS.third}` }, W)).toEqual({ ok: true, value: `/p/${ROWS.other}?peek=${ROWS.third}` });
  });

  it('a file is given by its signed address when the context has one (P7-R76)', () => {
    const path = `/api/files/${ROWS.self}/${FILE}`;
    const signed = { url: `${ORIGIN}${path}?exp=1&sig=abc`, expiry_time: '2026-12-02T10:00:00.000Z' };
    const ctx = { ...CTX, signedFile: (p: string) => (p === path ? signed : undefined) };
    expect(toNotionValue(P.files!, [{ name: 'kendi', url: path }], ctx)).toMatchObject({ files: [{ name: 'kendi', type: 'file', file: signed }] });
  });

  it('a file of an unseen page, or an external address of one, is refused', () => {
    const files = (f: unknown) => fromNotionValue(P.files!, { files: [f] }, W);
    const hiddenFile = { ok: false, code: 'hidden_reference_changed', params: { property: P.files!.name } };
    expect(files({ name: 'a', type: 'file', file: { url: `${ORIGIN}/api/files/${HIDDEN_PAGE}/${FILE}` } })).toEqual(hiddenFile);
    // Not an uploaded file of this workspace: malformed, not hidden.
    expect(files({ name: 'a', type: 'file', file: { url: `https://elsewhere.example/api/files/${ROWS.self}/${FILE}` } })).toMatchObject(refused);
    expect(files({ name: 'a', type: 'external', external: { url: `/p/${HIDDEN_PAGE}` } })).toEqual(hiddenFile);
    expect(files({ name: 'a', type: 'external', external: { url: `//ernation.example/api/files/${HIDDEN_PAGE}/${FILE}` } })).toEqual(hiddenFile);
    expect(files({ name: 'a', type: 'file', file: { url: `http://ernation.example/api/files/${ROWS.self}/${FILE}` } })).toEqual({ ok: true, value: [{ name: 'a', url: `/api/files/${ROWS.self}/${FILE}` }] });
    expect(files({ name: 'a', type: 'external', external: { url: `${ORIGIN}/api/files/${ROWS.self}/${FILE}` } })).toEqual({ ok: true, value: [{ name: 'a', url: `/api/files/${ROWS.self}/${FILE}` }] });
    expect(fromNotionValue(P.files!, { files: [{ name: 'a', type: 'external', external: { url: 'https://ornek.test/a.png' } }] })).toMatchObject(refused);
  });
});
