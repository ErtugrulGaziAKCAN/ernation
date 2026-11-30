import { blocksToMarkdown, markdownToBlocks } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { codePoints, cutPart, FETCH_LOOKAHEAD, firstCutAfter } from '../src/content/paging';

// fetch's parts (Ruling R9): cut only between top-level blocks, so each part reads as whole
// blocks and the parts concatenate to the body. Offsets are code points (SQLite substr).

const id = () => crypto.randomUUID();
const canonical = (md: string) => blocksToMarkdown(markdownToBlocks(md, id));
const topLevel = (md: string) => markdownToBlocks(md, id).length;

/** A body mixing every construct whose lines are not indented or that closes at column 0. */
function mixed(n: number): string {
  const units: string[] = [];
  for (let i = 0; i < n; i++) {
    units.push(
      `Paragraf ${i} 🧪 ünlü`,
      '```',
      `kod ${i}`,
      '- liste değil',
      '# başlık değil',
      '```',
      `<details><summary>Açılır ${i}</summary>`,
      `\tİç satır ${i}`,
      '</details>',
      '| a | b |',
      '| --- | --- |',
      `| ${i} | 😀 |`,
      '$$',
      `x^${i}`,
      '$$',
      '<columns>',
      '\t<column width="1">',
      `\t\tSol ${i}`,
      '\t</column>',
      '\t<column width="1">',
      `\t\tSağ ${i}`,
      '\t</column>',
      '</columns>',
      `- madde ${i}`,
      `\t- alt madde ${i}`,
    );
  }
  return canonical(units.join('\n'));
}

/** All parts of `md` with a cap, as fetch makes them from D1 windows. */
function parts(md: string, cap: number): string[] {
  const cps = Array.from(md);
  const out: string[] = [];
  let offset = 0;
  while (offset < cps.length) {
    const window = cps.slice(offset, offset + cap + FETCH_LOOKAHEAD).join('');
    const atEnd = offset + cap + FETCH_LOOKAHEAD >= cps.length;
    const part = cutPart(window, cap, atEnd) ?? firstCutAfter(cps.slice(offset).join(''), cap);
    out.push(part);
    offset += codePoints(part);
  }
  return out;
}

describe('fetch parts', () => {
  it('cut only between top-level blocks: the parts concatenate to the body and hold the same blocks', () => {
    const md = mixed(40);
    for (const cap of [200, 333, 1000, 5000]) {
      const ps = parts(md, cap);
      expect(ps.length, String(cap)).toBeGreaterThan(1);
      expect(ps.join(''), String(cap)).toBe(md);
      // A cut inside a fence, a table, a toggle or columns would split it into other blocks.
      expect(ps.reduce((n, p) => n + topLevel(p), 0), String(cap)).toBe(topLevel(md));
      for (const p of ps.slice(0, -1)) {
        expect(codePoints(p), String(cap)).toBeLessThanOrEqual(cap);
        expect(p.endsWith('\n')).toBe(true);
      }
    }
  });

  it('a body within the cap is one part', () => {
    const md = mixed(2);
    expect(parts(md, md.length + 10)).toEqual([md]);
  });

  it('a block longer than the cap is returned whole, up to the next block', () => {
    const md = canonical(['```', ...Array.from({ length: 50 }, (_, i) => `satır ${i}`), '```', 'Sonra'].join('\n'));
    const ps = parts(md, 100);
    expect(ps).toHaveLength(2);
    expect(ps[1]).toBe('Sonra');
    expect(ps.join('')).toBe(md);
  });

  it('code points: emoji count once, as SQLite counts them', () => {
    expect(codePoints('a😀b')).toBe(3);
    expect(codePoints('ab')).toBe(2);
  });
});
