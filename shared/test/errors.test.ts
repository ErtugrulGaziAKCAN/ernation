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
    // A schema edit built on an older version (P4-R81).
    expect(errorMessage('schema_conflict')).toBe('Alanlar aynı anda değişti; yeniden deneyin.');
  });

  it('lists the Google sign-in refusals the login page translates', () => {
    expect(GOOGLE_REFUSALS).toContain('davet-yok');
    expect(GOOGLE_REFUSALS).toContain('google-hata');
  });

  it('has only codes the Worker answers with (passed to fail, notionErrorResponse, errorBody, refuse or an ErrorCode parameter, or returned by the database model)', () => {
    // Read as text: the Worker's call sites, not any occurrence of the string. `refuse` is the page
    // room's restore refusal (worker/src/rooms/page-room.ts); the restore route answers its code with `fail`.
    const sources = import.meta.glob<string>('../../worker/src/**/*.ts', { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    const used = new Set<string>();
    // `notionErrorResponse(status, code)` is the /v1 door's answer (worker/src/v1/errors.ts, Plan 7).
    const call = /\b(?:fail\(\s*\d+\s*,|notionErrorResponse\(\s*\d+\s*,|errorBody\(|refuse\(|optional\([^,()]+,[^,()]+,)\s*([^)]*)/g;
    for (const text of Object.values(sources)) {
      for (const m of text.matchAll(call)) for (const c of m[1]!.matchAll(/'([a-z][a-z0-9_]*)'/g)) used.add(c[1]!);
    }
    // The shared database, view and Notion models (shared/src/database, shared/src/views, shared/src/notion) and the body
    // edit planner (shared/src/blocks/markdown-edit.ts, Plan 7 Task 4) return codes that the Worker passes on as a value
    // (`fail(status, r.code)`), so they never appear there as literals: count its refusals.
    const model = import.meta.glob<string>(['../src/database/**/*.ts', '../src/views/**/*.ts', '../src/notion/**/*.ts', '../src/blocks/markdown-edit.ts'], { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(model).length).toBeGreaterThan(3);
    for (const text of Object.values(model)) {
      for (const m of text.matchAll(/\brefuse\(\s*'([a-z][a-z0-9_]*)'|\bcode: '([a-z][a-z0-9_]*)'/g)) used.add((m[1] ?? m[2])!);
    }
    expect(Object.keys(ERRORS).filter((code) => !used.has(code))).toEqual([]);
  });
});
