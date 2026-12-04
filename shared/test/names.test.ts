import { describe, expect, it } from 'vitest';
import { nameKey, safeFileName, safeName } from '../src/io';

describe('safeName', () => {
  it('illegal characters, empty titles, duplicates and CON', () => {
    const used = new Set<string>();
    expect(safeName('a/b\\c:d*e?f"g<h>i|j', used, 'Adsız')).toBe('abcdefghij');
    expect(safeName('  ..Rapor\u0007 \u0000.. ', used, 'Adsız')).toBe('Rapor');
    expect(safeName('', used, 'Adsız')).toBe('Adsız');
    expect(safeName('///', used, 'Adsız')).toBe('Adsız 2');
    expect(safeName('rapor', used, 'Adsız')).toBe('rapor 2');
    expect(safeName('RAPOR', used, 'Adsız')).toBe('RAPOR 3');
    expect(safeName('CON', used, 'Adsız')).toBe('CON_');
    expect(safeName('lpt9', used, 'Adsız')).toBe('lpt9_');
    expect(safeName('COM10', used, 'Adsız')).toBe('COM10');
    expect(safeName('İş planı', used, 'Adsız')).toBe('İş planı');
    const long = safeName('ş'.repeat(150), new Set(), 'x');
    expect([...long]).toHaveLength(100);
  });

  it('a file name keeps its extension when it is made unique', () => {
    const used = new Set<string>(['foto']);
    expect(safeFileName('foto.png', used, 'dosya')).toBe('foto.png');
    expect(safeFileName('FOTO.png', used, 'dosya')).toBe('FOTO 2.png');
    expect(safeFileName('aux.txt', used, 'dosya')).toBe('aux_.txt');
    expect(safeFileName('', used, 'dosya')).toBe('dosya');
  });

  it('NFC, CON before an extension or spaces, CONIN$, and the length cap (review M3)', () => {
    const used = new Set<string>();
    expect(safeName('S\u0327irket', used, 'x')).toBe('Şirket');
    expect(safeName('Şirket', used, 'x')).toBe('Şirket 2');
    expect(safeFileName('CON .txt', new Set(), 'x')).toBe('CON_.txt');
    expect(safeName('conin$', new Set(), 'x')).toBe('conin$_');
    expect(safeName('CONOUT$', new Set(), 'x')).toBe('CONOUT$_');
    expect(safeName('a'.repeat(50), new Set(), 'x', 20)).toBe('a'.repeat(20));
    // A long file name is cut before its extension (review O1).
    expect(safeFileName(`${'b'.repeat(150)}.png`, new Set(), 'x', 30)).toBe(`${'b'.repeat(26)}.png`);
  });

  it('names are unique under the Turkish case fold too (ı, I, i, İ): Windows’ NTFS folds ı to I (Plan 9 Task 7 review F14)', () => {
    expect(nameKey('Işık')).toBe(nameKey('ışık'));
    expect(nameKey('İstanbul')).toBe(nameKey('istanbul'));
    expect(nameKey('ISTANBUL')).toBe(nameKey('İstanbul'));
    expect(nameKey('S\u0327irket')).toBe(nameKey('şirket'));
    const used = new Set<string>();
    expect(safeName('Işık', used, 'x')).toBe('Işık');
    expect(safeName('ışık', used, 'x')).toBe('ışık 2');
    expect(safeName('İstanbul', used, 'x')).toBe('İstanbul');
    expect(safeName('istanbul', used, 'x')).toBe('istanbul 2');
    const files = new Set<string>([nameKey('Rapor.md')]);
    expect(safeFileName('RAPOR.MD', files, 'x')).toBe('RAPOR 2.MD');
    expect(safeFileName('rapor.md', files, 'x')).toBe('rapor 3.md');
  });
});
