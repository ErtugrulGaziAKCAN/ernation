// @vitest-environment node
// The DOM-free logic of the editor's blocks (web/src/editor/blocks/logic.ts).
import { describe, expect, it } from 'vitest';
import { ALL_BLOCKS } from '../../shared/test/fixtures/all-blocks';
import { fitToPage, isNewTabClick, knownLanguage, listMarker, pageRef, searchLanguages, tocEntries, toAlpha, toRoman } from '../src/editor/blocks/logic';

describe('numbered list markers', () => {
  it('follow the nesting depth: decimal, then lower-alpha, then lower-roman, repeating', () => {
    expect([0, 1, 2, 3, 4, 5].map((depth) => listMarker(1, depth))).toEqual(['1', 'a', 'i', '1', 'a', 'i']);
    expect([listMarker(4, 0), listMarker(4, 1), listMarker(4, 2)]).toEqual(['4', 'd', 'iv']);
  });

  it('count letters and roman numerals like CSS', () => {
    expect([1, 2, 26, 27, 52, 53, 702, 703].map(toAlpha)).toEqual(['a', 'b', 'z', 'aa', 'az', 'ba', 'zz', 'aaa']);
    expect([1, 3, 4, 9, 14, 40, 90, 400, 1994, 3999].map(toRoman)).toEqual(['i', 'iii', 'iv', 'ix', 'xiv', 'xl', 'xc', 'cd', 'mcmxciv', 'mmmcmxcix']);
    expect(toRoman(4000)).toBe('4000');
  });
});

describe('table of contents', () => {
  it('lists H1–H3 of the document in reading order, with their level and plain text', () => {
    expect(tocEntries(ALL_BLOCKS)).toEqual([
      { id: 'h1', level: 1, text: 'Çalışma Notları' },
      { id: 'h2', level: 2, text: 'İkinci başlık' },
      { id: 'h3', level: 3, text: 'Açılır başlık' },
    ]);
  });

  it('finds headings inside columns and toggles, and reads mentions by their label', () => {
    const t = (text: string) => ({ type: 'text', text, styles: {} });
    const heading = (id: string, level: number, content: unknown[]) => ({ id, type: 'heading', props: { level }, content, children: [] });
    const blocks = [
      { id: 'cl', type: 'columnList', props: {}, children: [{ id: 'c', type: 'column', props: {}, children: [heading('a', 2, [t('Sol '), { type: 'mention', props: { kind: 'user', label: 'Ayşe' } }])] }] },
      { id: 'tg', type: 'toggleListItem', props: {}, content: [t('Aç')], children: [heading('b', 3, [t('İç')])] },
      heading('c', 4, [t('Dördüncü düzey yok')]),
    ];
    expect(tocEntries(blocks)).toEqual([
      { id: 'a', level: 2, text: 'Sol Ayşe' },
      { id: 'b', level: 3, text: 'İç' },
    ]);
  });
});

describe('code block languages', () => {
  it('search matches name, key or alias, Turkish letters folded', () => {
    expect(searchLanguages('typescr').map((l) => l.key)).toContain('typescript');
    expect(searchLanguages('JS').map((l) => l.key)).toContain('javascript');
    expect(searchLanguages('PYTHON').map((l) => l.key)).toEqual(['python']);
    expect(searchLanguages('düz')).toEqual([]);
    expect(searchLanguages('').length).toBeGreaterThan(30);
  });

  it('a name starting with the query comes first', () => {
    expect(searchLanguages('ja')[0]?.key).toBe('java');
  });

  it('an unknown fence language draws as its known name or plain text', () => {
    expect([knownLanguage('javascript'), knownLanguage('js'), knownLanguage('TS'), knownLanguage('brainfuck'), knownLanguage('')]).toEqual([
      'javascript', 'javascript', 'typescript', 'text', 'text',
    ]);
  });
});

describe('page references', () => {
  const pages = new Map([['p1', { id: 'p1', title: 'Yol haritası', icon: '🗺️' }]]);

  it('show the page from the tree, "not available" when the tree lacks it, the label while loading', () => {
    expect(pageRef(pages, 'p1', 'eski ad')).toEqual({ kind: 'page', page: { id: 'p1', title: 'Yol haritası', icon: '🗺️' } });
    expect(pageRef(pages, 'gone', 'Silinen')).toEqual({ kind: 'missing' });
    expect(pageRef(pages, '', '')).toEqual({ kind: 'missing' });
    expect(pageRef(null, 'p1', 'eski ad')).toEqual({ kind: 'loading', label: 'eski ad' });
  });

  it('⌘/Ctrl-click and the middle button open a new tab', () => {
    expect(isNewTabClick({ metaKey: true, ctrlKey: false, button: 0 })).toBe(true);
    expect(isNewTabClick({ metaKey: false, ctrlKey: true, button: 0 })).toBe(true);
    expect(isNewTabClick({ metaKey: false, ctrlKey: false, button: 1 })).toBe(true);
    expect(isNewTabClick({ metaKey: false, ctrlKey: false, button: 0 })).toBe(false);
  });
});

describe('simple tables', () => {
  it('fit to page width sets every column width to automatic and keeps the rest', () => {
    const content = { type: 'tableContent', columnWidths: [120, null, 80], headerRows: 1, rows: [] };
    expect(fitToPage(content)).toEqual({ type: 'tableContent', columnWidths: [null, null, null], headerRows: 1, rows: [] });
  });
});
