import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_SPECS,
  blocksToMarkdown,
  blocksToPmDoc,
  blocksToText,
  markdownToBlocks,
  parseBlocks,
  structureProblem,
  pmDocToBlocks,
  stripRefTitles,
  type Block,
  type BlockType,
  type InlineContent,
} from '../src/blocks';
import { ALL_BLOCKS, seq, stripIds } from './fixtures/all-blocks';

const txt = (text: string, styles: Record<string, unknown> = {}) => ({ type: 'text' as const, text, styles });

/** An expected block with the spec defaults filled in (ids are stripped before comparing). */
function b(type: BlockType, content?: InlineContent[] | string, props: Block['props'] = {}, children: Block[] = []): Block {
  const block: Block = { id: '', type, props: { ...BLOCK_SPECS[type].props, ...props }, children };
  if (BLOCK_SPECS[type].content === 'inline') block.content = typeof content === 'string' ? (content ? [txt(content)] : []) : (content ?? []);
  return block;
}

describe('ErNation markdown', () => {
  it('the fixture is in the form BlockNote reads back', () => {
    // A page reference goes in and comes out by id only (P5b-R45).
    expect(pmDocToBlocks(blocksToPmDoc(ALL_BLOCKS))).toEqual(stripRefTitles(ALL_BLOCKS));
  });

  it('every block, style and inline type survives markdown out and back', () => {
    const md = blocksToMarkdown(ALL_BLOCKS);
    expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(ALL_BLOCKS));
  });

  it('U+0000 is written as &#0; and read back; markdown and plain text never carry a raw NUL', () => {
    const blocks: Block[] = [
      b('paragraph', [txt('önce\u0000sonra'), txt(' kalın\u0000', { bold: true })]),
      b('heading', 'Başlık\u0000', { level: 2 }),
      b('paragraph', [{ type: 'link', href: 'https://example.test/a\u0000b', content: [txt('bağ\u0000')] }]),
      b('paragraph', [{ type: 'mention', props: { kind: 'user', id: 'u1', date: '', label: 'Ad\u0000Soyad' }, content: undefined }]),
      b('image', undefined, { url: 'https://example.test/g.png', caption: 'alt\u0000yazı' }),
    ];
    const md = blocksToMarkdown(blocks);
    expect(md).not.toContain('\u0000');
    expect(md).toContain('önce&#0;sonra');
    expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(blocks));
    expect(blocksToText(blocks)).not.toContain('\u0000');
    // Code has no escapes in markdown: a NUL there becomes U+FFFD, never a raw NUL.
    const code = blocksToMarkdown([b('codeBlock', 'x\u0000y'), b('equation', undefined, { latex: 'a\u0000b' }), b('paragraph', [txt('k\u0000d', { code: true })])]);
    expect(code).not.toContain('\u0000');
    expect(code).toContain('x\uFFFDy');
  });

  it('GFM written by an AI parses to the expected blocks', () => {
    const md = [
      '# Proje Planı',
      '',
      'Giriş paragrafı **kalın** ve [bağ](https://example.test/a).',
      '',
      '- Birinci',
      '  - İki boşluk iç',
      '    - Daha iç',
      '* Yıldız madde',
      '+ Artı madde',
      '',
      '1. Bir',
      '    1. Dört boşluk iç',
      '2. İki',
      '',
      '- [ ] Yapılacak',
      '- [x] Yapıldı',
      '',
      '| Ad | Puan |',
      '|----|-----:|',
      '| Ali | 5 |',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      '> Alıntı satırı',
      '',
      'Sonu ~tek~ ve _eğik_ snake_case_ad.',
      '',
      '![a](https://x.test/i.png)',
      '',
    ].join('\n');
    const cell = (text: string, textAlignment = 'left') => ({
      type: 'tableCell' as const,
      props: { backgroundColor: 'default', textColor: 'default', textAlignment, colspan: 1, rowspan: 1 },
      content: [txt(text)],
    });
    const expected: Block[] = [
      b('heading', 'Proje Planı', { level: 1 }),
      b('paragraph', [txt('Giriş paragrafı '), txt('kalın', { bold: true }), txt(' ve '), { type: 'link', href: 'https://example.test/a', content: [txt('bağ')] }, txt('.')]),
      b('bulletListItem', 'Birinci', {}, [b('bulletListItem', 'İki boşluk iç', {}, [b('bulletListItem', 'Daha iç')])]),
      b('bulletListItem', 'Yıldız madde'),
      b('bulletListItem', 'Artı madde'),
      b('numberedListItem', 'Bir', {}, [b('numberedListItem', 'Dört boşluk iç')]),
      b('numberedListItem', 'İki'),
      b('checkListItem', 'Yapılacak', { checked: false }),
      b('checkListItem', 'Yapıldı', { checked: true }),
      {
        ...b('table'),
        content: {
          type: 'tableContent',
          columnWidths: [null, null],
          headerRows: 1,
          rows: [{ cells: [cell('Ad'), cell('Puan', 'right')] }, { cells: [cell('Ali'), cell('5', 'right')] }],
        },
      },
      b('codeBlock', 'const x = 1;', { language: 'js' }),
      b('quote', 'Alıntı satırı'),
      b('paragraph', [txt('Sonu '), txt('tek', { strike: true }), txt(' ve '), txt('eğik', { italic: true }), txt(' snake_case_ad.')]),
      b('image', undefined, { url: 'https://x.test/i.png', alt: 'a' }),
    ];
    expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(expected));
  });

  it('a database block round-trips as <database id="…"/>, a linked one with link="…"', () => {
    const blocks: Block[] = [b('database', undefined, { databaseId: 'd-1' }), b('database', undefined, { databaseId: 'd-2', linkId: 'l-9' })];
    const md = blocksToMarkdown(blocks);
    expect(md).toBe('<database id="d-1"/>\n<database id="d-2" link="l-9"/>');
    expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(blocks));
    // A database block has no text of its own (search, history diff).
    expect(blocksToText(blocks)).toBe('');
  });

  it("a button's text is its name; its template is not text", () => {
    const template = [b('paragraph', 'Gizli şablon metni')];
    const blocks = [b('button', undefined, { name: 'Toplantı notu', blocks: JSON.stringify(template) })];
    expect(blocksToText(blocks)).toBe('Toplantı notu');
  });

  describe('button fence', () => {
    const tpl = (list: Block[]) => JSON.stringify(list);
    const button = (list: Block[], props: Block['props'] = {}): Block => b('button', undefined, { name: 'Toplantı notu', icon: '📝', position: 'below', blocks: tpl(list), ...props });

    it('a button round-trips with name, icon, position and a template holding a heading, a to-do and a code fence', () => {
      const template = [b('heading', 'Gündem', { level: 2 }), b('checkListItem', 'Karar', { checked: false }), b('codeBlock', 'let a = 1;', { language: 'js' })];
      const blocks = [button(template, { position: 'above', name: 'Not "x" & y' })];
      const md = blocksToMarkdown(blocks);
      expect(md).toBe(['````ernation-button name="Not &quot;x&quot; &amp; y" icon="📝" position="above"', '## Gündem', '- [ ] Karar', '```js', 'let a = 1;', '```', '````'].join('\n'));
      expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(blocks));
    });

    it('the documented example reads as a button', () => {
      const md = ['```ernation-button name="Toplantı notu" icon="📝" position="below"', '## Gündem', '- [ ] Karar', '```'].join('\n');
      const [btn] = markdownToBlocks(md, seq);
      expect(btn).toMatchObject({ type: 'button', props: { name: 'Toplantı notu', icon: '📝', position: 'below' } });
      expect(JSON.parse(btn!.props.blocks as string).map((x: Block) => x.type)).toEqual(['heading', 'checkListItem']);
      expect(blocksToMarkdown([btn!])).toBe(md);
    });

    it('the fence grows past a backtick run in the template', () => {
      const template = [b('codeBlock', '````\nx\n````', { language: 'md' })];
      const md = blocksToMarkdown([button(template)]);
      expect(md.split('\n')[0]).toMatch(/^`{6}ernation-button /);
      expect(md.endsWith('\n' + '`'.repeat(6))).toBe(true);
      expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds([button(template)]));
    });

    it('an empty template and a button among other blocks round-trip', () => {
      const blocks = [b('paragraph', 'önce'), button([], { name: '', icon: '' }), b('paragraph', 'sonra')];
      const md = blocksToMarkdown(blocks);
      expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(blocks));
    });

    it('a code block in language ernation-button stays a code block', () => {
      for (const block of [b('codeBlock', 'x', { language: 'ernation-button' }), b('codeBlock', 'x', { language: 'ernation-button', wrap: true }), b('codeBlock', 'x', { language: 'ernation-button', caption: 'c' })]) {
        const md = blocksToMarkdown([block]);
        expect(md).toContain('caption=');
        expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds([block]));
      }
    });

    it('a nested ernation-button fence → invalid_content', () => {
      const md = ['`````ernation-button name="A" icon="" position="below"', '````ernation-button name="B" icon="" position="below"', '- [ ] x', '````', '`````'].join('\n');
      const blocks = markdownToBlocks(md, seq);
      expect(blocks).toHaveLength(1);
      expect(structureProblem(blocks)).toMatch(/button/);
    });

    it('a button holding a sub-page tag is refused too', () => {
      const md = ['```ernation-button name="A" icon="" position="below"', '<page id="p-1">Alt</page>', '```'].join('\n');
      expect(structureProblem(markdownToBlocks(md, seq))).toMatch(/subpage/);
    });
  });

  it('columns, toggles, underline and colors are written as tags, not flattened', () => {
    const md = blocksToMarkdown(ALL_BLOCKS);
    for (const s of ['<columns>', '<details>', '<u>', 'color="red_background"']) expect(md).toContain(s);
  });

  it('blocksToText joins block text with newlines, table cells with tabs, and uses mention labels', () => {
    const blocks: Block[] = [
      b('heading', 'Başlık'),
      b('paragraph', [
        txt('Merhaba ', { bold: true }),
        { type: 'mention', props: { kind: 'user', id: 'u1', date: '', label: 'Ayşe' }, content: undefined },
        txt(' ve '),
        { type: 'link', href: 'https://example.test', content: [txt('bağ')] },
      ], {}, [b('bulletListItem', 'İç madde')]),
      b('paragraph', ''),
      {
        ...b('table'),
        content: {
          type: 'tableContent',
          columnWidths: [null, null],
          rows: [
            { cells: [{ type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [txt('a')] },
              { type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [txt('b')] }] },
            { cells: [{ type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [txt('c')] },
              { type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [txt('d')] }] },
          ],
        },
      },
      b('divider'),
      b('codeBlock', 'kod satırı'),
      b('pageLink', undefined, { pageId: 'p1', label: 'Bağlı sayfa' }),
    ];
    expect(blocksToText(blocks)).toBe('Başlık\nMerhaba Ayşe ve bağ\nİç madde\na\tb\nc\td\nkod satırı\nBağlı sayfa');
  });

  it('parseBlocks fills defaults, drops unknown props, refuses unknown types', () => {
    const parsed = parseBlocks([
      { id: 'x', type: 'heading', props: { level: 2, bogus: 'y' }, content: [{ type: 'text', text: 'Hi', styles: { bold: true } }] },
      { id: 'y', type: 'divider' },
      {
        id: 'z',
        type: 'columnList',
        children: [
          { id: 'c', type: 'column', props: {}, children: [{ id: 'p', type: 'paragraph' }] },
          { id: 'c2', type: 'column', props: { width: 2 }, children: [{ id: 'p2', type: 'paragraph' }] },
        ],
      },
    ]);
    expect(parsed).toEqual([
      {
        id: 'x',
        type: 'heading',
        props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', level: 2, isToggleable: false },
        content: [{ type: 'text', text: 'Hi', styles: { bold: true } }],
        children: [],
      },
      { id: 'y', type: 'divider', props: {}, children: [] },
      {
        id: 'z',
        type: 'columnList',
        props: {},
        children: [
          { id: 'c', type: 'column', props: { width: 1 }, children: [{ id: 'p', type: 'paragraph', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' }, content: [], children: [] }] },
          { id: 'c2', type: 'column', props: { width: 2 }, children: [{ id: 'p2', type: 'paragraph', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' }, content: [], children: [] }] },
        ],
      },
    ]);
    expect(parseBlocks([{ id: 'x', type: 'marquee' }])).toBeNull();
    expect(parseBlocks([{ id: 'x', type: 'paragraph', content: 'not an array' }])).toBeNull();
    expect(parseBlocks([{ id: 'x', type: 'heading', props: { level: 'two' } }])).toBeNull();
    expect(parseBlocks({ blocks: [] })).toBeNull();
    expect(parseBlocks([{ id: 'x', type: 'paragraph', content: [{ type: 'blink', text: 'x' }] }])).toBeNull();
  });
});

// Task 10 re-review N1: blocks written one after another must read back as the same blocks — a
// boundary between two blocks may never be lost (two GFM tables merged into one before).
describe('every pair of adjacent blocks keeps its boundary', () => {
  const pipes: Block[] = [
    b('paragraph', 'a | b'),
    b('heading', 'x | y', { level: 2 }),
    { ...b('bulletListItem', 'madde | sütun'), props: { ...BLOCK_SPECS.bulletListItem.props } },
  ];
  const samples = [...ALL_BLOCKS, ...pipes];
  // The same numbered item twice: the second's `start` equals the first's, which the writer can only
  // say as the next number; that is numbering, not a lost boundary.
  const renumbered = (x: Block, y: Block) => x === y && x.type === 'numberedListItem';

  it(`all ${samples.length}² pairs round-trip`, () => {
    const lost: string[] = [];
    for (const x of samples) {
      for (const y of samples) {
        if (renumbered(x, y)) continue;
        const pair = [x, y];
        const back = markdownToBlocks(blocksToMarkdown(pair), seq);
        if (!isDeepStrictEqual(stripIds(back), stripIds(pair))) lost.push(`${x.id || x.type} → ${y.id || y.type}`);
      }
    }
    expect(lost).toEqual([]);
  });

  it('two tables in a row stay two, also when the file separates them only by a blank line', () => {
    const md = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| c | d | e |\n| --- | --- | --- |\n| 3 | 4 | 5 |\n\nSonra | çizgi';
    const blocks = markdownToBlocks(md, seq);
    expect(blocks.map((x) => x.type)).toEqual(['table', 'table', 'paragraph']);
    expect(stripIds(markdownToBlocks(blocksToMarkdown(blocks), seq))).toEqual(stripIds(blocks));
  });
});
