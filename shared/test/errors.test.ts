import { describe, expect, it } from 'vitest';
import { ERRORS, errorMessage, GOOGLE_REFUSALS, type ErrorCode } from '../src/errors';

// Task 15: the error table the Worker answers with and the web app translates.

describe('the error table', () => {
  it('has snake_case codes with a unique, non-empty Turkish message each', () => {
    const codes = Object.keys(ERRORS);
    expect(codes.length).toBeGreaterThan(50);
    for (const code of codes) {
      expect(code).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/);
      expect(ERRORS[code as ErrorCode].trim(), code).not.toBe('');
    }
    expect(new Set(Object.values(ERRORS)).size, 'two codes with the same text').toBe(codes.length);
  });

  it('fills {placeholders} from params', () => {
    expect(errorMessage('title_too_long', { max: 2000 })).toBe('Başlık en fazla 2000 karakter olabilir.');
    expect(errorMessage('page_not_found')).toBe('Sayfa bulunamadı.');
  });

  it('lists the Google sign-in refusals the login page translates', () => {
    expect(GOOGLE_REFUSALS).toContain('davet-yok');
    expect(GOOGLE_REFUSALS).toContain('google-hata');
  });

  it('has only codes the Worker answers with (passed to fail, errorBody, refuse or an ErrorCode parameter)', () => {
    // Read as text: the Worker's call sites, not any occurrence of the string. `refuse` is the page
    // room's restore refusal (worker/src/rooms/page-room.ts); the restore route answers its code with `fail`.
    const sources = import.meta.glob<string>('../../worker/src/**/*.ts', { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    const used = new Set<string>();
    const call = /\b(?:fail\(\s*\d+\s*,|errorBody\(|refuse\(|optional\([^,()]+,[^,()]+,)\s*([^)]*)/g;
    for (const text of Object.values(sources)) {
      for (const m of text.matchAll(call)) for (const c of m[1]!.matchAll(/'([a-z][a-z0-9_]*)'/g)) used.add(c[1]!);
    }
    expect(Object.keys(ERRORS).filter((code) => !used.has(code))).toEqual([]);
  });
});
