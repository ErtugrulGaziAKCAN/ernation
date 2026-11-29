import { describe, expect, it } from 'vitest';
import { normalizeForSearch } from '../src/search';

describe('normalizeForSearch', () => {
  it('folds the four Turkish i variants to one form', () => {
    for (const s of ['Kırmızı', 'kirmizi', 'KIRMIZI', 'KİRMİZİ']) expect(normalizeForSearch(s)).toBe('kirmizi');
  });
  it('folds Turkish letters and keeps emoji', () => {
    expect(normalizeForSearch('İş Ağacı 🧪')).toBe('is agaci 🧪');
    expect(normalizeForSearch('ÇĞÖŞÜ çğöşü')).toBe('cgosu cgosu');
  });
  it('strips combining marks given apart from their letter', () => {
    expect(normalizeForSearch('Bis\u0327ey')).toBe('bisey');
    expect(normalizeForSearch('cafe\u0301')).toBe('cafe');
  });
  it('leaves an empty string and plain ASCII alone', () => {
    expect(normalizeForSearch('')).toBe('');
    expect(normalizeForSearch('hello world')).toBe('hello world');
  });
});
