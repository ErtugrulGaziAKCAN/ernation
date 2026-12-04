import { describe, expect, it } from 'vitest';
import { fromNotionPageValue, readRichText, type RichTextRefs } from '../src/notion';

// Plan 8 F33: Notion's read shapes (a page object's property values and property items) → stored
// values. Invented data; shapes as Notion-Version 2025-09-03 returns them.

const USER_A = 'a1a1a1a1-0000-4000-8000-000000000001';
const USER_B = 'b2b2b2b2-0000-4000-8000-000000000002';
const page = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A read text object, as Notion returns it (full annotations, plain_text, href). */
const textObj = (content: string, extra: Record<string, unknown> = {}) => ({
  type: 'text',
  text: { content, link: null },
  annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
  plain_text: content,
  href: null,
  ...extra,
});

describe('fromNotionPageValue', () => {
  it('a 150-item rich text reads without a cap', () => {
    const rich = Array.from({ length: 150 }, (_, i) => textObj(`p${i} `));
    const r = fromNotionPageValue({ id: 'nt%3Ax', type: 'rich_text', rich_text: rich });
    expect(r.ok).toBe(true);
    expect((r as { value: unknown[] }).value).toHaveLength(150);
    expect((r as { value: unknown[] }).value[149]).toEqual({ type: 'text', text: 'p149 ', styles: {} });
  });

  it('rich text from property items replaces the page object list', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ object: 'property_item', id: 'nt%3Ax', type: 'rich_text', rich_text: textObj(`${i}`) }));
    const r = fromNotionPageValue({ id: 'nt%3Ax', type: 'rich_text', rich_text: [textObj('0')] }, items);
    expect((r as { value: unknown[] }).value).toHaveLength(120);
  });

  it('a select reads by its read shape', () => {
    const id = '8e5b2c1a-4d3f-4e6a-9b7c-0d1e2f3a4b5c';
    expect(fromNotionPageValue({ id: 'sel', type: 'select', select: { id, name: 'Yüksek', color: 'red' } })).toEqual({ ok: true, value: id });
    expect(fromNotionPageValue({ id: 'sel', type: 'select', select: null })).toEqual({ ok: true, value: null });
    expect(fromNotionPageValue({ id: 'st', type: 'status', status: { id: 'abc1', name: 'Bitti', color: 'green' } })).toEqual({ ok: true, value: 'abc1' });
    expect(fromNotionPageValue({ id: 'ms', type: 'multi_select', multi_select: [{ id: 'x1', name: 'a', color: 'blue' }, { id: 'x2', name: 'b', color: 'red' }] })).toEqual({
      ok: true,
      value: ['x1', 'x2'],
    });
  });

  it('a date-time with +03:00 is stored as Istanbul wall time; one with +05:00 as UTC', () => {
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-03-14T09:30:00.000+03:00', end: null, time_zone: null } })).toEqual({
      ok: true,
      value: { start: '2026-03-14T09:30', end: null, tz: 'Europe/Istanbul' },
    });
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-03-14T09:30:00.000+05:00', end: '2026-03-14T11:00:00.000+05:00', time_zone: null } })).toEqual({
      ok: true,
      value: { start: '2026-03-14T04:30', end: '2026-03-14T06:00', tz: 'UTC' },
    });
  });

  it('a day reads as written, and a named time zone wins', () => {
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-03-14', end: '2026-03-16', time_zone: null } })).toEqual({
      ok: true,
      value: { start: '2026-03-14', end: '2026-03-16', tz: null },
    });
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-07-01T10:00:00.000-04:00', end: null, time_zone: 'America/New_York' } })).toEqual({
      ok: true,
      value: { start: '2026-07-01T10:00', end: null, tz: 'America/New_York' },
    });
  });

  it('a 25,000-character text is refused text_too_long', () => {
    const rich = Array.from({ length: 12 }, () => textObj('x'.repeat(2000))).concat([textObj('y'.repeat(1000))]); // 25,000 characters
    const r = fromNotionPageValue({ id: 'nt', type: 'rich_text', rich_text: rich });
    expect(r).toEqual({ ok: false, code: 'text_too_long', params: { property: 'nt', max: 20_000 } });
    expect(fromNotionPageValue({ id: 'u', type: 'url', url: `https://x.test/${'a'.repeat(25_000)}` })).toMatchObject({ ok: false, code: 'text_too_long' });
  });

  it('people and relations read ids, from property items past 25', () => {
    expect(fromNotionPageValue({ id: 'pp', type: 'people', people: [{ object: 'user', id: USER_A }, { object: 'user', id: USER_B, name: 'Bora' }] })).toEqual({ ok: true, value: [USER_A, USER_B] });
    const items = Array.from({ length: 30 }, (_, i) => ({ object: 'property_item', id: 'rel', type: 'relation', relation: { id: page(i) } }));
    const r = fromNotionPageValue({ id: 'rel', type: 'relation', relation: items.slice(0, 25).map((i) => i.relation), has_more: true }, items);
    expect((r as { value: string[] }).value).toHaveLength(30);
  });

  it('files mark the ones Notion hosts', () => {
    const r = fromNotionPageValue({
      id: 'f',
      type: 'files',
      files: [
        { name: 'plan.pdf', type: 'file', file: { url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/x/plan.pdf?X-Amz-Signature=1', expiry_time: '2026-12-02T09:00:00.000Z' } },
        { name: 'site', type: 'external', external: { url: 'https://example.test/a.png' } },
      ],
    });
    expect(r).toEqual({
      ok: true,
      value: [
        { name: 'plan.pdf', url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/x/plan.pdf?X-Amz-Signature=1', hosted: true },
        { name: 'site', url: 'https://example.test/a.png' },
      ],
    });
  });

  it('page columns read as ErNation keeps them; computed types are read-only', () => {
    expect(fromNotionPageValue({ id: 'u', type: 'unique_id', unique_id: { prefix: 'GRV', number: 12 } })).toEqual({ ok: true, value: 12 });
    expect(fromNotionPageValue({ id: 'c', type: 'created_time', created_time: '2026-01-02T03:04:00.000Z' })).toEqual({ ok: true, value: Date.parse('2026-01-02T03:04:00.000Z') });
    expect(fromNotionPageValue({ id: 'b', type: 'last_edited_by', last_edited_by: { object: 'user', id: USER_B } })).toEqual({ ok: true, value: USER_B });
    expect(fromNotionPageValue({ id: 'f', type: 'formula', formula: { type: 'number', number: 3 } })).toMatchObject({ ok: false, code: 'property_read_only' });
    expect(fromNotionPageValue({ id: 'v', type: 'verification', verification: { state: 'unverified' } })).toMatchObject({ ok: false, code: 'unsupported_property' });
  });

  it('a title reads as text; a rich text object ErNation cannot hold keeps its text and link', () => {
    expect(fromNotionPageValue({ id: 'title', type: 'title', title: [textObj('Görev '), textObj('bir', { annotations: { bold: true } })] })).toEqual({ ok: true, value: 'Görev bir' });
    const preview = { type: 'mention', mention: { type: 'link_preview', link_preview: { url: 'https://figma.test/f' } }, plain_text: 'figma.test/f', href: 'https://figma.test/f', annotations: textObj('').annotations };
    expect(fromNotionPageValue({ id: 'n', type: 'rich_text', rich_text: [preview] })).toEqual({
      ok: true,
      value: [{ type: 'link', href: 'https://figma.test/f', content: [{ type: 'text', text: 'figma.test/f', styles: {} }] }],
    });
  });

  it('a time with a named zone and no offset keeps that zone', () => {
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-03-14T09:30:00.000', end: null, time_zone: 'Europe/Berlin' } })).toEqual({
      ok: true,
      value: { start: '2026-03-14T09:30', end: null, tz: 'Europe/Berlin' },
    });
    expect(fromNotionPageValue({ id: 'd', type: 'date', date: { start: '2026-03-14T09:30:00.000', end: null, time_zone: null } })).toEqual({
      ok: true,
      value: { start: '2026-03-14T09:30', end: null, tz: null },
    });
  });

  it('a place reads as ErNation keeps it', () => {
    expect(fromNotionPageValue({ id: 'pl', type: 'place', place: { lat: 41.0422, lon: 29.0083, name: 'Ofis', address: 'Beşiktaş', google_place_id: null } })).toEqual({
      ok: true,
      value: { name: 'Ofis', address: 'Beşiktaş', lat: 41.0422, lng: 29.0083 },
    });
    expect(fromNotionPageValue({ id: 'pl', type: 'place', place: null })).toEqual({ ok: true, value: null });
  });

  it('rich text references go through the reader\'s refs', () => {
    const lost: string[] = [];
    const refs: RichTextRefs = { user: (id) => (id === USER_A ? 'ern-a' : null), page: (id) => id === page(1), origin: 'https://ernation.test', tz: 'Europe/Istanbul', lost: (k, id) => lost.push(`${k}:${id}`) };
    const rich = [
      { type: 'mention', mention: { type: 'user', user: { object: 'user', id: USER_A } }, plain_text: '@Ada', href: null },
      { type: 'mention', mention: { type: 'user', user: { object: 'user', id: USER_B } }, plain_text: '@Bora', href: null },
      { type: 'mention', mention: { type: 'page', page: { id: page(2) } }, plain_text: 'Eski', href: null },
      textObj('git', { text: { content: 'git', link: { url: `https://acme.notion.site/Sayfa-${page(1).replace(/-/g, '')}#${page(3).replace(/-/g, '')}` } } }),
      { type: 'mention', mention: { type: 'date', date: { start: '2026-03-14T09:30:00.000+03:00', end: null } }, plain_text: 'March 14', href: null },
    ];
    expect(fromNotionPageValue({ id: 'n', type: 'rich_text', rich_text: rich }, undefined, { refs })).toEqual({
      ok: true,
      value: [
        { type: 'mention', props: { kind: 'user', id: 'ern-a', date: '', label: 'Ada' }, content: undefined },
        { type: 'text', text: '@Bora', styles: {} },
        { type: 'text', text: 'Eski', styles: {} },
        { type: 'link', href: `https://ernation.test/p/${page(1)}#b-${page(3)}`, content: [{ type: 'text', text: 'git', styles: {} }] },
        { type: 'mention', props: { kind: 'date', id: '', date: '2026-03-14T09:30', label: '' }, content: undefined },
      ],
    });
    expect(lost).toEqual([`user:${USER_B}`, `page:${page(2)}`]);
    // Without refs every reference is kept as written.
    expect(readRichText([rich[2]], { user: (id) => id, page: () => true, origin: null, tz: 'UTC' })).toEqual([{ type: 'mention', props: { kind: 'page', id: page(2), date: '', label: 'Eski' }, content: undefined }]);
    expect(readRichText([textObj('x', { text: { content: 'x', link: { url: 'javascript:alert(1)' } } })], { user: () => null, page: () => false, origin: null, tz: 'UTC' })).toEqual([{ type: 'text', text: 'x', styles: {} }]);
  });

  // P8-R99: a page id that stands for another ErNation page (a Notion linked database → its host page).
  it('resolve maps a kept page mention and a Notion link to the page it stands for', () => {
    const refs: RichTextRefs = { user: () => null, page: () => true, resolve: (id) => (id === page(2) ? page(9) : id), origin: 'https://ernation.test', tz: 'UTC' };
    const mention = { type: 'mention', mention: { type: 'page', page: { id: page(2) } }, plain_text: 'Eski', href: null };
    expect(readRichText([mention], refs)).toEqual([{ type: 'mention', props: { kind: 'page', id: page(9), date: '', label: 'Eski' }, content: undefined }]);
    const link = textObj('git', { text: { content: 'git', link: { url: `https://www.notion.so/${page(2).replace(/-/g, '')}` } } });
    expect(readRichText([link], refs)).toEqual([{ type: 'link', href: `https://ernation.test/p/${page(9)}`, content: [{ type: 'text', text: 'git', styles: {} }] }]);
  });

  it('an unsafe link keeps its text and is passed to lost as a link, without its address', () => {
    const lost: [string, string][] = [];
    const refs: RichTextRefs = { user: () => null, page: () => false, origin: null, tz: 'UTC', lost: (k, id) => lost.push([k, id]) };
    expect(readRichText([textObj('tıkla', { text: { content: 'tıkla', link: { url: ' JaVaScRiPt:alert(1)' } } }), textObj('boş', { text: { content: 'boş', link: { url: '  ' } } })], refs)).toEqual([
      { type: 'text', text: 'tıkla', styles: {} },
      { type: 'text', text: 'boş', styles: {} },
    ]);
    expect(lost).toEqual([['link', '']]);
  });

  it('a date-range mention keeps start and end with Notion\'s arrow', () => {
    const range = { type: 'mention', mention: { type: 'date', date: { start: '2026-03-14', end: '2026-03-16' } }, plain_text: 'March 14 → 16', href: null, annotations: { bold: true } };
    expect(readRichText([range], { user: () => null, page: () => false, origin: null, tz: 'Europe/Istanbul' })).toEqual([
      { type: 'mention', props: { kind: 'date', id: '', date: '2026-03-14', label: '' }, content: undefined },
      { type: 'text', text: ' → ', styles: { bold: true } },
      { type: 'mention', props: { kind: 'date', id: '', date: '2026-03-16', label: '' }, content: undefined },
    ]);
  });
});
