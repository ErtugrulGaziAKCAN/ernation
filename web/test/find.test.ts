// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { findRanges } from '../src/editor/find';

// Find in page (Plan 3 Task 11): the matches of a query in the page's text, as DOM ranges over
// its text nodes. Matching ignores case the language's way (Turkish İ/i, I/ı), runs across inline
// marks (a word split by bold or a link is one match) and never across blocks. The DOM is only
// read: the ranges are highlighted with the CSS Custom Highlight API, never wrapped in elements.

function dom(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.replaceChildren(root);
  return root;
}

describe('findRanges', () => {
  it('finds "İstanbul" for "istanbul" in Turkish and across inline marks', () => {
    const root = dom('<p>Yarın <strong>İst</strong><em>anbul</em> toplantısı.</p><p>Sonra İSTANBUL, sonra Ankara.</p>');
    const before = root.innerHTML;
    const ranges = findRanges(root, 'istanbul', 'tr');
    expect(ranges.map((r) => r.toString())).toEqual(['İstanbul', 'İSTANBUL']);
    // The first match starts in the bold text and ends in the italic one.
    expect(ranges[0]!.startContainer.parentElement!.tagName).toBe('STRONG');
    expect(ranges[0]!.endContainer.parentElement!.tagName).toBe('EM');
    expect(root.innerHTML).toBe(before);
  });

  it('folds case the Turkish way only in Turkish', () => {
    const root = dom('<p>Işık ve ISI, ılık ve İzmir.</p>');
    // Turkish: "ı" is the small "I", "i" the small "İ".
    expect(findRanges(root, 'ısı', 'tr').map((r) => r.toString())).toEqual(['ISI']);
    expect(findRanges(root, 'izmir', 'tr').map((r) => r.toString())).toEqual(['İzmir']);
    // English: "I" folds to "i"; the offsets stay right although "İ" folds to two characters there.
    expect(findRanges(root, 'isi', 'en').map((r) => r.toString())).toEqual(['ISI']);
    expect(findRanges(root, 'zmir', 'en').map((r) => r.toString())).toEqual(['zmir']);
  });

  it('does not match across blocks and skips other people’s cursor labels', () => {
    const root = dom(
      '<div><p>elma</p><p>armut</p></div>' +
        '<p>Bir <span class="bn-collaboration-cursor__base"><span class="bn-collaboration-cursor__caret"><span class="bn-collaboration-cursor__label">elma Kişi</span></span></span>elma daha</p>',
    );
    expect(findRanges(root, 'elmaarmut', 'tr')).toEqual([]);
    expect(findRanges(root, 'elma', 'tr').map((r) => r.toString())).toEqual(['elma', 'elma']);
  });

  it('finds every match in order, overlapping ones not twice', () => {
    const root = dom('<p>aaaa</p>');
    expect(findRanges(root, 'aa', 'en').map((r) => [r.startOffset, r.endOffset])).toEqual([
      [0, 2],
      [2, 4],
    ]);
  });

  it('returns [] for an empty query', () => {
    const root = dom('<p>Bir şey</p>');
    expect(findRanges(root, '', 'tr')).toEqual([]);
    expect(findRanges(root, '   ', 'tr')).toEqual([]);
  });
});
