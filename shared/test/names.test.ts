import { describe, expect, it } from 'vitest';
import { safeFileName, safeName } from '../src/io';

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
});
