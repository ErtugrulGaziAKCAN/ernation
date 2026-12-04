import { describe, expect, it } from 'vitest';
import { bodyColumns, bodyFits, copyFits, MAX_CONTENT_JSON_BYTES, rowFits, type Block } from '../src';

// P8-R89: one rule for whether a page body fits one D1 row, shared by the room's copy, the import's
// writer (the Workspace DO) and the migrate CLI's cut.

const para = (text: string, i = 0): Block =>
  ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text, styles: {} }], children: [] }) as Block;

describe('body fit', () => {
  it('rowFits counts the columns together, in UTF-8 bytes once they could pass the limit', () => {
    expect(rowFits(['a'.repeat(100)])).toBe(true);
    expect(rowFits(['a'.repeat(MAX_CONTENT_JSON_BYTES), 'b'])).toBe(false);
    // 700k three-byte characters: 700k UTF-16 units, 2.1 MB of UTF-8.
    expect(rowFits(['€'.repeat(400_000), '€'.repeat(300_000)])).toBe(false);
    expect(rowFits(['ç'.repeat(400_000), 'ğ'.repeat(300_000)])).toBe(true); // two bytes each: 1.4 MB
  });

  it('bodyColumns gives the four columns of a body that fits, empty ones for no body, and null for one that does not', () => {
    expect(bodyColumns(null)).toEqual({ cj: null, cm: null, ct: null, sb: null });
    expect(bodyColumns([])).toEqual({ cj: null, cm: null, ct: null, sb: null });
    const cols = bodyColumns([para('Merhaba')])!;
    expect(cols.cj).toBe(JSON.stringify([para('Merhaba')]));
    expect(cols.ct).toContain('Merhaba');
    expect(cols.sb).toBe(cols.sb!.toLowerCase());
    const big = Array.from({ length: 40 }, (_, i) => para('x'.repeat(50_000), i));
    expect(bodyColumns(big)).toBeNull();
    expect(copyFits(big)).toBe(false);
  });

  it('bodyFits is bodyColumns that fits, with room kept free when asked', () => {
    const blocks = Array.from({ length: 11 }, (_, i) => para('x'.repeat(50_000), i));
    expect(bodyFits(blocks)).toBe(copyFits(blocks));
    expect(bodyFits(blocks)).toBe(bodyColumns(blocks) !== null);
    expect(bodyFits([para('x')], MAX_CONTENT_JSON_BYTES)).toBe(false);
  });
});
