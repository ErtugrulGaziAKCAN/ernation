import { describe, expect, it } from 'vitest';
import type { InlineContent } from '../src/blocks/types';
import { fromRichText, MAX_RICH_TEXT_ITEMS, MAX_TEXT_OBJECT_CHARS, mergeHiddenRefs, toRichText } from '../src/notion';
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
    // `$hidden`: the placeholder of the value's first hidden reference (P7-R52), never the page.
    expect(tr).toEqual([{ type: 'text', text: { content: 'Erişilemeyen sayfa', link: null }, annotations: plain, plain_text: 'Erişilemeyen sayfa', href: null, $hidden: 0 }]);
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
    expect(out[0]).toEqual({ type: 'text', text: { content: 'gizli', link: null }, annotations: plain, plain_text: 'gizli', href: null, $hidden: 0 });
    expect(out[1]!.href).toBe(`${ORIGIN}/p/${ROWS.other}`);
    expect(JSON.stringify(out)).not.toContain(HIDDEN_PAGE);
  });

  it('a page link keeps its anchor; only a relative or own-origin /p/ link is a page of this workspace', () => {
    const out = toRichText(
      [
        { type: 'link', href: `/p/${ROWS.other}#blok-1`, content: [run('çapa') as never] },
        { type: 'link', href: `${ORIGIN}/p/${HIDDEN_PAGE}?x=1`, content: [run('kendi') as never] },
        { type: 'link', href: `https://github.com/p/${HIDDEN_PAGE}`, content: [run('dış') as never] },
      ],
      CTX,
    );
    expect(out.map((o) => o.href)).toEqual([`${ORIGIN}/p/${ROWS.other}#blok-1`, null, `https://github.com/p/${HIDDEN_PAGE}`]);
    expect(out.map((o) => o.$hidden)).toEqual([undefined, 0, undefined]);
  });

  it('a run with a text and a background colour reads as its text colour (Notion holds one)', () => {
    expect(toRichText([run('iki renk', { textColor: 'red', backgroundColor: 'yellow' })], CTX)[0]!.annotations.color).toBe('red');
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

  it('lenient: mention kinds ErNation cannot hold become their text or link (Plan 8)', () => {
    const items = [
      { type: 'mention', mention: { type: 'link_preview', link_preview: { url: 'https://ornek.test/p' } }, plain_text: 'https://ornek.test/p' },
      { type: 'mention', mention: { type: 'template_mention', template_mention: { type: 'template_mention_date' } }, plain_text: '@Today' },
      { type: 'mention', mention: { type: 'custom_emoji', custom_emoji: { id: 'e1', name: 'logo' } }, plain_text: ':logo:' },
    ];
    expect(fromRichText(items)).toEqual({ ok: false, code: 'invalid_rich_text' });
    expect(fromRichText(items, { lenient: true })).toEqual({
      ok: true,
      inline: [
        { type: 'link', href: 'https://ornek.test/p', content: [{ type: 'text', text: 'https://ornek.test/p', styles: {} }] },
        { type: 'text', text: '@Today', styles: {} },
        { type: 'text', text: ':logo:', styles: {} },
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
      [{ text: { content: 'a', link: { url: 'https://ornek.test' } }, $hidden: 0 }],
      [{ text: { content: 'a' }, $hidden: -1 }],
      [{}],
    ]) {
      expect(fromRichText(bad), JSON.stringify(bad)).toEqual({ ok: false, code: 'invalid_rich_text' });
    }
  });
});

describe('hidden references survive a read and a write (P7-R52)', () => {
  const mention = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
  const link = (href: string, ...texts: string[]): InlineContent => ({ type: 'link', href, content: texts.map((t) => run(t) as never) });
  const STORED: InlineContent[] = [
    run('Önce '),
    mention(HIDDEN_PAGE, 'Gizli plan'),
    run(', sonra '),
    link(`/p/${HIDDEN_PAGE}`, 'gizli ', 'bağ'),
    run(' ve '),
    mention(ROWS.other, 'Diğer'),
  ];
  const M = { visible: CTX.visible, origin: ORIGIN };
  /** A read written back through fromRichText, as an agent echoes it. */
  const echo = (edit: (items: Record<string, unknown>[]) => unknown[] = (x) => x) => {
    const read = JSON.parse(JSON.stringify(toRichText(STORED, CTX))) as Record<string, unknown>[];
    const r = fromRichText(edit(read));
    if (!r.ok) throw new Error(JSON.stringify(r));
    return mergeHiddenRefs(STORED, r.inline, M);
  };

  it('a round trip keeps the hidden mention and the hidden link', () => {
    const read = toRichText(STORED, CTX);
    expect(JSON.stringify(read)).not.toContain(HIDDEN_PAGE);
    expect(read.filter((o) => o.$hidden !== undefined).map((o) => [o.$hidden, o.plain_text])).toEqual([[0, 'Erişilemeyen sayfa'], [1, 'gizli '], [1, 'bağ']]);
    expect(echo()).toEqual({ ok: true, inline: STORED });
  });

  it('a hidden link whose text is its own address or id reads as the inaccessible-page label and round-trips (P7-R65)', () => {
    const stored: InlineContent[] = [run('A '), link(`${ORIGIN}/p/${HIDDEN_PAGE}`, `${ORIGIN}/p/${HIDDEN_PAGE}`), run(' B '), link(`/p/${HIDDEN_PAGE}`, `kimlik ${HIDDEN_PAGE.replace(/-/g, '')}`)];
    const read = JSON.parse(JSON.stringify(toRichText(stored, CTX))) as Record<string, unknown>[];
    expect(JSON.stringify(read)).not.toContain(HIDDEN_PAGE);
    expect(JSON.stringify(read)).not.toContain(HIDDEN_PAGE.replace(/-/g, ''));
    expect(read.filter((o) => o.$hidden !== undefined).map((o) => o.plain_text)).toEqual(['Erişilemeyen sayfa', 'Erişilemeyen sayfa']);
    const r = fromRichText(read);
    expect(r.ok && mergeHiddenRefs(stored, r.inline, M)).toEqual({ ok: true, inline: stored });
  });

  it('editing the visible text around a placeholder is allowed', () => {
    const out = echo((items) => [{ text: { content: 'Başta ' } }, ...items.slice(1, 5), { text: { content: ' — ve son' } }]);
    expect(out).toEqual({ ok: true, inline: [run('Başta '), STORED[1], STORED[2], STORED[3], run(' — ve son')] });
  });

  it('deleting a placeholder is refused', () => {
    expect(echo((items) => items.filter((o) => o.$hidden !== 0))).toEqual({ ok: false, code: 'hidden_reference_changed' });
    expect(echo((items) => items.filter((o) => o.$hidden !== 1))).toEqual({ ok: false, code: 'hidden_reference_changed' });
  });

  it('moving, editing or forging a placeholder is refused', () => {
    const changed = { ok: false, code: 'hidden_reference_changed' };
    // Moved: the link's placeholder before the mention's.
    expect(echo((items) => [items[2], items[3], items[1], ...items.slice(4)])).toEqual(changed);
    // Edited: the link's text, the mention's label.
    expect(echo((items) => items.map((o) => (o.$hidden === 1 && o.plain_text === 'bağ' ? { ...o, text: { content: 'başka', link: null } } : o)))).toEqual(changed);
    expect(echo((items) => items.map((o) => (o.$hidden === 0 ? { ...o, text: { content: 'Başka sayfa', link: null } } : o)))).toEqual(changed);
    // Forged: a placeholder over a value that holds no hidden reference.
    const r = fromRichText([{ text: { content: 'Erişilemeyen sayfa' }, $hidden: 0 }]);
    expect(r.ok && mergeHiddenRefs([run('düz')], r.inline, M)).toEqual(changed);
  });

  it('a new mention of, or link to, a page the writer cannot see is refused (as Notion refuses it)', () => {
    const changed = { ok: false, code: 'hidden_reference_changed' };
    const write = (items: unknown[], stored: unknown = null) => {
      const r = fromRichText(items);
      if (!r.ok) throw new Error(JSON.stringify(r));
      return mergeHiddenRefs(stored, r.inline, M);
    };
    expect(write([{ mention: { page: { id: HIDDEN_PAGE } }, plain_text: 'Sahte başlık' }])).toEqual(changed);
    expect(write([{ text: { content: 'bağ', link: { url: `/p/${HIDDEN_PAGE}` } } }])).toEqual(changed);
    expect(write([{ text: { content: 'bağ', link: { url: `${ORIGIN}/p/${HIDDEN_PAGE}#x` } } }])).toEqual(changed);
    // Next to the stored one's placeholder too: the placeholder brings back only what was stored.
    expect(echo((items) => [...items, { mention: { page: { id: HIDDEN_PAGE } } }])).toEqual(changed);
    // A page the writer sees, and a /p/ address on another site, are fine.
    expect(write([{ mention: { page: { id: ROWS.other } } }])).toMatchObject({ ok: true });
    expect(write([{ text: { content: 'dış', link: { url: `https://github.com/p/${HIDDEN_PAGE}` } } }])).toMatchObject({ ok: true });
  });

  it('only the marked form is a placeholder: the label as text is text', () => {
    const label = fromRichText([{ text: { content: 'Erişilemeyen sayfa' } }]);
    expect(label).toEqual({ ok: true, inline: [run('Erişilemeyen sayfa')] });
    // A marker dropped (a client rebuilt the object from plain_text): the hidden mention is gone, so refused.
    expect(label.ok && mergeHiddenRefs([mention(HIDDEN_PAGE, 'Gizli')], label.inline, M)).toEqual({ ok: false, code: 'hidden_reference_changed' });
    expect(label.ok && mergeHiddenRefs(null, label.inline, M)).toEqual({ ok: true, inline: [run('Erişilemeyen sayfa')] });
    // Literal label text before a hidden mention does not take its place: an unchanged echo goes through.
    const stored = [run('Erişilemeyen sayfa'), run(' x '), mention(HIDDEN_PAGE, 'Gizli')];
    const r = fromRichText(JSON.parse(JSON.stringify(toRichText(stored, CTX))));
    expect(r.ok && mergeHiddenRefs(stored, r.inline, M)).toEqual({ ok: true, inline: stored });
  });
});

describe('every spelling of an address of this workspace is one page (read and write agree)', () => {
  const M = { visible: CTX.visible, origin: ORIGIN };
  const SPELLINGS = [
    `/p/${HIDDEN_PAGE}`,
    `//ernation.example/p/${HIDDEN_PAGE}`,
    `p/${HIDDEN_PAGE}`,
    `/x/../p/${HIDDEN_PAGE}`,
    `/./p/${HIDDEN_PAGE}`,
    `\\p\\${HIDDEN_PAGE}`,
    `   /p/${HIDDEN_PAGE}`,
    `http://ernation.example/p/${HIDDEN_PAGE}`,
    `https://ERNATION.example:443/p/${HIDDEN_PAGE.toUpperCase()}/`,
    `/%70/${HIDDEN_PAGE}#b`,
    // From a page (/p/<current>): a bare id and ../p/ name the page too.
    HIDDEN_PAGE,
    `../p/${HIDDEN_PAGE}`,
    // Undashed ids (the router and parseRef take them) and DNS's trailing root dot.
    `/p/${HIDDEN_PAGE.replace(/-/g, '')}`,
    `https://ernation.example./p/${HIDDEN_PAGE}`,
    // A file of the page, and the page peeked as a row over a visible database.
    `/api/files/${HIDDEN_PAGE}/f0000000-0000-4000-8000-000000000001`,
    `${ORIGIN}/api/files/${HIDDEN_PAGE.replace(/-/g, '')}/f0000000000040008000000000000001`,
    `/p/${ROWS.other}?v=1&peek=${HIDDEN_PAGE}`,
    `?peek=${HIDDEN_PAGE.replace(/-/g, '').toUpperCase()}`,
  ];

  for (const href of SPELLINGS) {
    it(`${JSON.stringify(href)}: read with no id and no href, written refused`, () => {
      const read = toRichText([{ type: 'link', href, content: [run('bağ') as never] }], CTX);
      expect(read).toEqual([{ type: 'text', text: { content: 'bağ', link: null }, annotations: plain, plain_text: 'bağ', href: null, $hidden: 0 }]);
      const r = fromRichText([{ text: { content: 'bağ', link: { url: href } } }]);
      expect(r.ok && mergeHiddenRefs(null, r.inline, M)).toEqual({ ok: false, code: 'hidden_reference_changed' });
    });
  }

  it('visible files and peeked rows read as their canonical addresses', () => {
    const out = toRichText(
      [
        { type: 'link', href: `/p/${ROWS.other.replace(/-/g, '')}?peek=${ROWS.third}`, content: [run('a') as never] },
        { type: 'link', href: `https://ernation.example./api/files/${ROWS.self}/f0000000000040008000000000000001`, content: [run('b') as never] },
      ],
      CTX,
    );
    expect(out.map((o) => o.href)).toEqual([`${ORIGIN}/p/${ROWS.other}?peek=${ROWS.third}`, `${ORIGIN}/api/files/${ROWS.self}/f0000000-0000-4000-8000-000000000001`]);
    expect(out.map((o) => o.$hidden)).toEqual([undefined, undefined]);
  });

  it('a visible page in any spelling reads as its canonical address; another site is an outside link', () => {
    const out = toRichText(
      [
        { type: 'link', href: `//ernation.example/x/../p/${ROWS.other}?a=1#b`, content: [run('a') as never] },
        { type: 'link', href: `https://ernation.example.evil.test/p/${HIDDEN_PAGE}`, content: [run('b') as never] },
      ],
      CTX,
    );
    expect(out.map((o) => o.href)).toEqual([`${ORIGIN}/p/${ROWS.other}?a=1#b`, `https://ernation.example.evil.test/p/${HIDDEN_PAGE}`]);
  });

  it('an empty or unusable origin fails closed', () => {
    const r = fromRichText([{ text: { content: 'düz' } }]);
    for (const origin of ['', 'ernation.example', 'javascript:x']) expect(r.ok && mergeHiddenRefs(null, r.inline, { visible: CTX.visible, origin })).toEqual({ ok: false, code: 'hidden_reference_changed' });
  });
});
