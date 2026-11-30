import { describe, expect, it } from 'vitest';
import {
  BLOCK_SPECS,
  blocksToMarkdown,
  blocksToPmDoc,
  blocksToText,
  markdownToBlocks,
  parseBlocks,
  pmDocToBlocks,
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
    expect(pmDocToBlocks(blocksToPmDoc(ALL_BLOCKS))).toEqual(ALL_BLOCKS);
  });

  it('every block, style and inline type survives markdown out and back', () => {
    const md = blocksToMarkdown(ALL_BLOCKS);
    expect(stripIds(markdownToBlocks(md, seq))).toEqual(stripIds(ALL_BLOCKS));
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
