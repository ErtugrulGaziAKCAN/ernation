// Untrusted markdown and JSON (AIs, imports) reach the page room: every output must be a valid
// BlockNote document, bounded in depth, and cheap to compute.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  blocksToMarkdown,
  markdownToBlocks,
  MAX_DEPTH,
  parseBlocks,
  readBlocks,
  writeBlocks,
  type Block,
  type InlineContent,
  type TableContent,
} from '../src/blocks';
import { HOSTILE_MARKDOWN } from './fixtures/hostile';
import { seq, stripIds } from './fixtures/all-blocks';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' };
const txt = (text: string) => ({ type: 'text' as const, text, styles: {} });
const para = (text: string, children: Block[] = [], id = ''): Block => ({
  id,
  type: 'paragraph',
  props: { ...COLORS },
  content: text ? [txt(text)] : [],
  children,
});
const column = (children: Block[], width = 1): Block => ({ id: '', type: 'column', props: { width }, children });
const columns = (...cols: Block[]): Block => ({ id: '', type: 'columnList', props: {}, children: cols });
const cell = (content: InlineContent[], props: Record<string, unknown> = {}) => ({
  type: 'tableCell' as const,
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1, ...props },
  content,
});

function depth(blocks: Block[]): number {
  let max = 0;
  const stack: [Block[], number][] = [[blocks, 1]];
  while (stack.length) {
    const [list, d] = stack.pop()!;
    for (const b of list) {
      max = Math.max(max, d);
      stack.push([b.children, d + 1]);
    }
  }
  return max;
}

function count(blocks: Block[]): number {
  let n = 0;
  const stack = [blocks];
  while (stack.length) for (const b of stack.pop()!) (n++, stack.push(b.children));
  return n;
}

function chain(levels: number): Block[] {
  let b: Block = para('dip');
  for (let i = 1; i < levels; i++) b = para(`düzey ${i}`, [b]);
  return [b];
}

const md = (blocks: Block[]) => stripIds(markdownToBlocks(blocksToMarkdown(blocks), seq));

describe('hostile markdown structure', () => {
  it('a column outside a column list becomes its children', () => {
    expect(stripIds(markdownToBlocks('<column width="1">\n\tİç\n</column>\nSonra', seq))).toEqual(stripIds([para('İç'), para('Sonra')]));
    expect(stripIds(markdownToBlocks('- Madde\n\t<column>\n\t\tİç\n\t</column>', seq))).toEqual(
      stripIds([{ ...para(''), type: 'bulletListItem', content: [txt('Madde')], children: [para('İç')] }]),
    );
  });

  it('a column list inside a column is flattened into that column', () => {
    const input = [
      '<columns>',
      '\t<column>',
      '\t\t<columns>',
      '\t\t\t<column>',
      '\t\t\t\ta',
      '\t\t\t</column>',
      '\t\t\t<column>',
      '\t\t\t\tb',
      '\t\t\t</column>',
      '\t\t</columns>',
      '\t</column>',
      '\t<column>',
      '\t\tc',
      '\t</column>',
      '</columns>',
    ].join('\n');
    expect(stripIds(markdownToBlocks(input, seq))).toEqual(stripIds([columns(column([para('a'), para('b')]), column([para('c')]))]));
  });

  it('a column list with fewer than two columns becomes its columns\' children', () => {
    expect(stripIds(markdownToBlocks('<columns>\n\t<column>\n\t\tTek\n\t</column>\n</columns>', seq))).toEqual(stripIds([para('Tek')]));
    expect(stripIds(markdownToBlocks('<columns>\n</columns>\nSon', seq))).toEqual(stripIds([para('Son')]));
  });

  it('a table with no rows becomes a paragraph and empty rows are dropped', () => {
    expect(stripIds(markdownToBlocks('<table header-rows="0" header-cols="0">\n</table>', seq))).toEqual(stripIds([para('')]));
    const out = markdownToBlocks('<table header-rows="0" header-cols="0">\n\t<tr></tr>\n\t<tr><td>a</td></tr>\n</table>', seq);
    expect((out[0]!.content as TableContent).rows).toEqual([{ cells: [cell([txt('a')])] }]);
  });

  it('every structure the reader returns is accepted by parseBlocks', () => {
    for (const input of HOSTILE_MARKDOWN) {
      const out = markdownToBlocks(input, seq);
      expect(parseBlocks(out), input.slice(0, 60)).not.toBeNull();
      expect(depth(out)).toBeLessThanOrEqual(MAX_DEPTH);
    }
  });

  it('unclosed details or columns at the end degrade to text from their opening line', () => {
    expect(stripIds(markdownToBlocks('<details><summary>Başlık</summary>\n\tiç\nsonra', seq))).toEqual(
      stripIds([para('<details><summary>Başlık</summary>', [para('iç')]), para('sonra')]),
    );
    expect(stripIds(markdownToBlocks('<columns>\n\t<column>\n\t\ta', seq))).toEqual(stripIds([para('<columns>', [para('<column>', [para('a')])])]));
    expect(stripIds(markdownToBlocks('<table header-rows="0">\n\t<tr><td>a</td></tr>\nsonra', seq))).toEqual(
      stripIds([para('<table header-rows="0">', [para('<tr><td>a</td></tr>')]), para('sonra')]),
    );
  });
});

describe('nesting depth', () => {
  it('nesting deeper than MAX_DEPTH is flattened to the cap', () => {
    const deepList = Array.from({ length: 400 }, (_, i) => '\t'.repeat(i) + `- ${i}`).join('\n');
    const out = markdownToBlocks(deepList, seq);
    expect(depth(out)).toBe(MAX_DEPTH);
    expect(count(out)).toBe(400);
    const details = '<details><summary>x</summary>\n'.repeat(5000) + '</details>\n'.repeat(5000);
    expect(depth(markdownToBlocks(details, seq))).toBeLessThanOrEqual(MAX_DEPTH);
    const cols = '<columns>\n\t<column>\n'.repeat(3000) + '\t</column>\n</columns>\n'.repeat(3000);
    expect(depth(markdownToBlocks(cols, seq))).toBeLessThanOrEqual(MAX_DEPTH);
  });

  it('parseBlocks refuses blocks nested deeper than MAX_DEPTH', () => {
    expect(parseBlocks(chain(MAX_DEPTH))).not.toBeNull();
    expect(parseBlocks(chain(MAX_DEPTH + 1))).toBeNull();
    expect(parseBlocks(chain(20_000))).toBeNull();
  });

  it('writeBlocks refuses deep blocks before touching the document', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('Kalsın', [], 'k')], 'replace');
    let updates = 0;
    doc.on('update', () => updates++);
    expect(() => writeBlocks(doc, chain(400), 'replace')).toThrow();
    expect(() => writeBlocks(doc, chain(MAX_DEPTH + 1), 'append')).toThrow();
    expect(updates).toBe(0);
    expect(readBlocks(doc)).toEqual([para('Kalsın', [], 'k')]);
  });
});

describe('parseBlocks structure', () => {
  const p = { id: 'p', type: 'paragraph' };
  const col = (id: string, children: unknown[] = [p]) => ({ id, type: 'column', children });
  it('refuses invalid layouts and empty tables', () => {
    expect(parseBlocks([{ id: 'l', type: 'columnList', children: [col('a'), col('b')] }])).not.toBeNull();
    expect(parseBlocks([col('a')])).toBeNull();
    expect(parseBlocks([{ ...p, children: [col('a')] }])).toBeNull();
    expect(parseBlocks([{ id: 'l', type: 'columnList', children: [col('a')] }])).toBeNull();
    expect(parseBlocks([{ id: 'l', type: 'columnList', children: [col('a'), p] }])).toBeNull();
    expect(parseBlocks([{ id: 'l', type: 'columnList', children: [col('a'), col('b', [])] }])).toBeNull();
    const nested = { id: 'n', type: 'columnList', children: [col('x'), col('y')] };
    expect(parseBlocks([{ id: 'l', type: 'columnList', children: [col('a', [nested]), col('b')] }])).toBeNull();
    const table = (rows: unknown[]) => [{ id: 't', type: 'table', content: { type: 'tableContent', columnWidths: [], rows } }];
    expect(parseBlocks(table([]))).toBeNull();
    expect(parseBlocks(table([{ cells: [] }]))).toBeNull();
    expect(parseBlocks(table([{ cells: [cell([])] }]))).not.toBeNull();
  });

  it('gives empty, missing and duplicate ids new random ids', () => {
    const out = parseBlocks([{ id: 'a', type: 'paragraph' }, { id: 'a', type: 'paragraph', children: [{ id: '', type: 'paragraph' }] }, { type: 'paragraph' }])!;
    const ids = [out[0]!.id, out[1]!.id, out[1]!.children[0]!.id, out[2]!.id];
    expect(ids[0]).toBe('a');
    expect(new Set(ids).size).toBe(4);
    for (const id of ids.slice(1)) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(parseBlocks([{ id: 7, type: 'paragraph' }])).toBeNull();
  });
});

describe('table spans', () => {
  const tableMd = (td: string) => `<table header-rows="0" header-cols="0">\n\t<tr>${td}<td>b</td></tr>\n\t<tr><td>c</td><td>d</td></tr>\n</table>`;
  const spans = (out: Block[]) => (out[0]!.content as TableContent).rows[0]!.cells[0]!.props;

  it('the reader keeps whole spans from 1 and clamps them to the table', () => {
    expect(spans(markdownToBlocks(tableMd('<td colspan="0.5" rowspan="-3">a</td>'), seq))).toMatchObject({ colspan: 1, rowspan: 1 });
    expect(spans(markdownToBlocks(tableMd('<td colspan="5000" rowspan="1000000000">a</td>'), seq))).toMatchObject({ colspan: 2, rowspan: 2 });
  });

  it('parseBlocks refuses broken spans and clamps big ones', () => {
    const table = (props: Record<string, unknown>) => [
      { id: 't', type: 'table', content: { type: 'tableContent', columnWidths: [null, null], rows: [{ cells: [cell([], props), cell([])] }, { cells: [cell([]), cell([])] }] } },
    ];
    expect(parseBlocks(table({ colspan: 0.5 }))).toBeNull();
    expect(parseBlocks(table({ colspan: 0 }))).toBeNull();
    expect(parseBlocks(table({ rowspan: -1 }))).toBeNull();
    const big = parseBlocks(table({ colspan: 1e9, rowspan: 1e9 }))!;
    expect((big[0]!.content as TableContent).rows[0]!.cells[0]!.props).toMatchObject({ colspan: 2, rowspan: 2 });
  });
});

describe('linear time on hostile input', () => {
  const time = (fn: () => void) => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  const N = 200_000;
  const inputs: [string, string][] = [
    ['brackets', '['.repeat(N)],
    ['link openers', '[a]('.repeat(N / 4)],
    ['dollars', '$a '.repeat(N / 3)],
    ['backticks', '`a'.repeat(N / 2)],
    ['unclosed td', '<table header-rows="0" header-cols="0">\n\t<tr>' + '<td>'.repeat(N / 4) + '</tr>\n</table>'],
    ['unclosed quotes', '<td a="'.repeat(N / 7)],
    ['unclosed mentions', '<mention-user id="x">'.repeat(N / 21)],
    ['ampersands', '&amp'.repeat(N / 4)],
    ['trailing attrs', 'a' + ' {color="red"}'.repeat(N / 14)],
    ['spaces', '# a' + ' '.repeat(N) + 'b'],
    ['stars', '*a '.repeat(N / 3)],
  ];
  for (const [name, input] of inputs) {
    it(`parses 200k characters of ${name} in under 500 ms`, () => {
      expect(time(() => markdownToBlocks(input, seq))).toBeLessThan(500);
    });
  }

  it('writes 40k links and 200k escaped characters in under 200 ms', () => {
    const links: InlineContent[] = [];
    for (let i = 0; i < 40_000; i++) links.push(txt('!'), { type: 'link', href: `https://x.test/${i}`, content: [txt('b')] });
    expect(time(() => blocksToMarkdown([{ ...para(''), content: links }]))).toBeLessThan(200);
    expect(time(() => blocksToMarkdown([para('&amp;'.repeat(N / 5) + ' '.repeat(N))]))).toBeLessThan(200);
  });
});

describe('writer output reads back', () => {
  it('a caption with a backtick, code holding closing tags, a multi-line equation and labels', () => {
    const blocks: Block[] = [
      { id: '', type: 'codeBlock', props: { language: 'js', wrap: false, caption: 'a `b` c' }, content: [txt('x')], children: [] },
      { id: '', type: 'codeBlock', props: { language: 'my `lang` "x"', wrap: true, caption: '' }, content: [txt('y')], children: [] },
      para('Sonraki paragraf'),
      {
        id: '',
        type: 'table',
        props: { textColor: 'red' },
        content: {
          type: 'tableContent',
          columnWidths: [null, null],
          rows: [{ cells: [cell([{ type: 'text', text: 'x</td>y', styles: { code: true } }]), cell([txt('z')])] }],
        },
        children: [],
      },
      { id: '', type: 'toggleListItem', props: { ...COLORS }, content: [{ type: 'text', text: '</summary>', styles: { code: true } }, txt(' son')], children: [] },
      {
        ...para(''),
        content: [
          { type: 'inlineEquation', props: { latex: 'a \\\\\nb &amp; &#10; c' }, content: undefined },
          txt(' ve '),
          { type: 'mention', props: { kind: 'page', id: 'p', date: '', label: 'iki\nsatır' }, content: undefined },
        ],
      },
      { id: '', type: 'pageLink', props: { pageId: 'p', label: 'bir\nsatır' }, children: [] },
      { id: '', type: 'heading', props: { ...COLORS, level: 2, isToggleable: false }, content: [txt('Son ##')], children: [] },
    ];
    expect(md(blocks)).toEqual(stripIds(blocks));
  });

  it('a paragraph that looks like a table delimiter row stays a paragraph', () => {
    for (const second of ['|---|---|', ':--|--:', '| :-: | --- |']) {
      const blocks = [para('a | b'), para(second)];
      expect(md(blocks)).toEqual(stripIds(blocks));
    }
  });

  it('a carriage return in text is written as a line break', () => {
    expect(md([para('a\r\nb\rc')])).toEqual(stripIds([para('a\nb\nc')]));
    const code: Block = { id: '', type: 'codeBlock', props: { language: 'text', wrap: false, caption: '' }, content: [txt('x\r\ny')], children: [] };
    expect(md([code])).toEqual(stripIds([{ ...code, content: [txt('x\ny')] }]));
  });
});
