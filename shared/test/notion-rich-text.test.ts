import { describe, expect, it } from 'vitest';
import type { InlineContent } from '../src/blocks/types';
import { fromRichText, MAX_RICH_TEXT_ITEMS, MAX_TEXT_OBJECT_CHARS, toRichText } from '../src/notion';
import { CTX, HIDDEN_PAGE, ORIGIN, PEOPLE, ROWS } from './fixtures/notion-objects';

// Plan 7 Task 2: rich text both ways. Text objects hold at most 2,000 characters (Notion's limit):
// reads split, writes over it are refused, never truncated (Review Focus 4).

const run = (text: string, styles: Record<string, unknown> = {}): InlineContent => ({ type: 'text', text, styles }) as InlineContent;
const plain = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };

describe('toRichText', () => {
  it('long text splits into 2,000-character objects', () => {
    const long = 'a'.repeat(4500);
    const out = toRichText([run(long)], CTX);
    expect(out).toHaveLength(3);
    expect(out.map((o) => o.text!.content.length)).toEqual([2000, 2000, 500]);
    expect(out.map((o) => o.plain_text).join('')).toBe(long);
    expect(MAX_TEXT_OBJECT_CHARS).toBe(2000);
  });

  it('an emoji at position 1,999 is not split', () => {
    const text = `${'b'.repeat(1999)}😀${'c'.repeat(10)}`;
    const out = toRichText([run(text)], CTX);
    expect(out.map((o) => o.text!.content.length)).toEqual([1999, 12]);
    expect(out[1]!.text!.content.startsWith('😀')).toBe(true);
    expect(out.map((o) => o.plain_text).join('')).toBe(text);
  });

  it('bold and a link round-trip', () => {
    const inline: InlineContent[] = [
      run('Kalın', { bold: true }),
      { type: 'link', href: 'https://ornek.test/x', content: [run('bağlantı', { italic: true, textColor: 'red' }) as never] },
      run(' arka', { backgroundColor: 'yellow', strike: true }),
    ];
    const out = toRichText(inline, CTX);
    expect(out[0]).toEqual({ type: 'text', text: { content: 'Kalın', link: null }, annotations: { ...plain, bold: true }, plain_text: 'Kalın', href: null });
    expect(out[1]).toEqual({
      type: 'text',
      text: { content: 'bağlantı', link: { url: 'https://ornek.test/x' } },
      annotations: { ...plain, italic: true, color: 'red' },
      plain_text: 'bağlantı',
      href: 'https://ornek.test/x',
    });
    expect(out[2]!.annotations).toEqual({ ...plain, strikethrough: true, color: 'yellow_background' });
    expect(fromRichText(out)).toEqual({ ok: true, inline });
  });

  it('a user mention → a mention object with plain_text "@" + the label', () => {
    const out = toRichText([{ type: 'mention', props: { kind: 'user', id: PEOPLE.ada, date: '', label: 'Ad' }, content: undefined }], CTX);
    expect(out).toEqual([
      { type: 'mention', mention: { type: 'user', user: { object: 'user', id: PEOPLE.ada } }, annotations: plain, plain_text: '@Ad', href: null },
    ]);
  });

  it('a date mention and an equation', () => {
    const out = toRichText(
      [
        { type: 'mention', props: { kind: 'date', id: '', date: '2026-12-01', label: '' }, content: undefined },
        { type: 'inlineEquation', props: { latex: 'e=mc^2' }, content: undefined },
      ],
      CTX,
    );
    expect(out[0]).toMatchObject({ type: 'mention', mention: { type: 'date', date: { start: '2026-12-01', end: null, time_zone: null } }, plain_text: '2026-12-01' });
    expect(out[1]).toEqual({ type: 'equation', equation: { expression: 'e=mc^2' }, annotations: plain, plain_text: 'e=mc^2', href: null });
  });

  it('a visible page mention links to its ErNation address', () => {
    const out = toRichText([{ type: 'mention', props: { kind: 'page', id: ROWS.other, date: '', label: 'Diğer' }, content: undefined }], CTX);
    expect(out).toEqual([
      { type: 'mention', mention: { type: 'page', page: { id: ROWS.other } }, annotations: plain, plain_text: 'Diğer', href: `${ORIGIN}/p/${ROWS.other}` },
    ]);
  });

  it('a mention of a hidden page renders "Erişilemeyen sayfa" with no id or href', () => {
    const mention: InlineContent = { type: 'mention', props: { kind: 'page', id: HIDDEN_PAGE, date: '', label: 'Gizli plan' }, content: undefined };
    const tr = toRichText([mention], CTX);
    expect(tr).toEqual([{ type: 'text', text: { content: 'Erişilemeyen sayfa', link: null }, annotations: plain, plain_text: 'Erişilemeyen sayfa', href: null }]);
    const en = toRichText([mention], { ...CTX, lang: 'en' });
    expect(en[0]!.plain_text).toBe('Inaccessible page');
    for (const out of [tr, en]) {
      expect(JSON.stringify(out)).not.toContain(HIDDEN_PAGE);
      expect(JSON.stringify(out)).not.toContain('Gizli plan');
    }
  });

  it('a link to a hidden page keeps only its text; a link to a visible page gets the absolute address', () => {
    const out = toRichText(
      [
        { type: 'link', href: `/p/${HIDDEN_PAGE}`, content: [run('gizli') as never] },
        { type: 'link', href: `/p/${ROWS.other}`, content: [run('açık') as never] },
      ],
      CTX,
    );
    expect(out[0]).toEqual({ type: 'text', text: { content: 'gizli', link: null }, annotations: plain, plain_text: 'gizli', href: null });
    expect(out[1]!.href).toBe(`${ORIGIN}/p/${ROWS.other}`);
    expect(JSON.stringify(out)).not.toContain(HIDDEN_PAGE);
  });
});

describe('fromRichText', () => {
  it('a 2,001-character text.content → text_too_long {max: 2000}', () => {
    expect(fromRichText([{ type: 'text', text: { content: 'x'.repeat(2001) } }])).toEqual({ ok: false, code: 'text_too_long', params: { max: 2000 } });
    expect(fromRichText([{ type: 'text', text: { content: 'x'.repeat(2000) } }])).toMatchObject({ ok: true });
  });

  it('more than 100 items → invalid_rich_text', () => {
    const items = Array.from({ length: MAX_RICH_TEXT_ITEMS + 1 }, () => ({ text: { content: 'a' } }));
    expect(fromRichText(items)).toEqual({ ok: false, code: 'invalid_rich_text' });
    expect(fromRichText(items.slice(1))).toMatchObject({ ok: true });
  });

  it('takes Notion request shapes: type optional, partial annotations, mentions and equations', () => {
    expect(
      fromRichText([
        { text: { content: 'a', link: { url: 'https://ornek.test' } }, annotations: { code: true, color: 'blue_background' } },
        { mention: { user: { id: PEOPLE.ada.toUpperCase() } } },
        { type: 'mention', mention: { type: 'page', page: { id: ROWS.other.replace(/-/g, '') } }, plain_text: 'Diğer' },
        { mention: { date: { start: '2026-12-01' } } },
        { equation: { expression: 'x^2' } },
      ]),
    ).toEqual({
      ok: true,
      inline: [
        { type: 'link', href: 'https://ornek.test', content: [{ type: 'text', text: 'a', styles: { code: true, backgroundColor: 'blue' } }] },
        { type: 'mention', props: { kind: 'user', id: PEOPLE.ada, date: '', label: '' }, content: undefined },
        { type: 'mention', props: { kind: 'page', id: ROWS.other, date: '', label: 'Diğer' }, content: undefined },
        { type: 'mention', props: { kind: 'date', id: '', date: '2026-12-01', label: '' }, content: undefined },
        { type: 'inlineEquation', props: { latex: 'x^2' }, content: undefined },
      ],
    });
  });

  it('refuses malformed items, unknown colours and script links', () => {
    for (const bad of [
      'metin',
      [{ text: { content: 3 } }],
      [{ text: { content: 'a' }, annotations: { bold: 'yes' } }],
      [{ text: { content: 'a' }, annotations: { color: 'teal' } }],
      [{ text: { content: 'a', link: { url: 'javascript:alert(1)' } } }],
      [{ mention: { user: { id: 'me' } } }],
      [{ mention: { link_preview: { url: 'https://ornek.test' } } }],
      [{}],
    ]) {
      expect(fromRichText(bad), JSON.stringify(bad)).toEqual({ ok: false, code: 'invalid_rich_text' });
    }
  });
});
