// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { findRanges, foldText, matchText } from '../src/editor/find';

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

  it('matches under either the Turkish or the English folding (fix round 1, 12)', () => {
    const root = dom('<p>Ayrıntılar INFO kutusunda, İstanbul ve ISTANBUL için.</p>');
    // Turkish folds "INFO" to "ınfo"; the English folding still finds it in the Turkish interface.
    expect(findRanges(root, 'info', 'tr').map((r) => r.toString())).toEqual(['INFO']);
    // English folds "İstanbul" to "i̇stanbul"; the Turkish folding still finds it in the English interface.
    expect(findRanges(root, 'istanbul', 'en').map((r) => r.toString())).toEqual(['İstanbul', 'ISTANBUL']);
    expect(findRanges(root, 'istanbul', 'tr').map((r) => r.toString())).toEqual(['İstanbul', 'ISTANBUL']);
    // Both foldings agree elsewhere: one match each, not two.
    expect(findRanges(root, 'için', 'tr').map((r) => r.toString())).toEqual(['için']);
  });

  it('keeps exact offsets when the folding grows the text (English İ → i + combining dot)', () => {
    // A whole-string fold that grows gets a map back to its source units.
    expect(foldText('İz', 'en-US')).toEqual({ folded: 'i̇z', from: [0, 0, 1] });
    expect(foldText('Iz', 'tr-TR')).toEqual({ folded: 'ız', from: null });
    const text = 'İİ İzmir İİ zmir';
    // Every "zmir" maps back to its own source characters.
    expect(matchText(text, 'zmir', 'en')).toEqual([
      [4, 8],
      [12, 16],
    ]);
    expect(matchText(text, 'izmir', 'tr')).toEqual([[3, 8]]);
  });

  it('folds and matches 400k characters of page text in under 60 ms (about 12 ms here; the old per-character fold took ~400 ms)', () => {
    const line = (k: number) => `Toplantı notları ${k}: İstanbul ofisi, INFO kutusu ve ılık çay; Şubat raporu hazır. `;
    const blocks: string[] = [];
    let size = 0;
    for (let k = 0; size < 400_000; k++) {
      const b = line(k).repeat(2);
      blocks.push(b);
      size += b.length;
    }
    // Warm the engine's case tables first, then time a full search the way the find bar runs it.
    for (const b of blocks.slice(0, 50)) matchText(b, 'not', 'tr');
    // Best of five runs: a shared CI runner can stall one run (75 ms seen), while a
    // regression to the per-character fold is slow on every run.
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      let found = 0;
      for (const b of blocks) found += matchText(b, 'istanbul', 'tr').length;
      best = Math.min(best, performance.now() - t0);
      expect(found).toBe(blocks.length * 2);
    }
    expect(best).toBeLessThan(60);
  });
});
