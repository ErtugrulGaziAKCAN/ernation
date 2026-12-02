import { describe, expect, it } from 'vitest';
import { normalizeForSearch } from '../src/search';
import { parseSearchQuery, SEARCH_SORTS } from '../src/search-query';

describe('parseSearchQuery', () => {
  it('folds Turkish letters into prefix terms', () => {
    expect(parseSearchQuery('İş Ağacı')).toEqual({ ok: true, terms: ['is', 'agaci'], phrases: [] });
  });

  it('reads quoted text as an exact phrase and the rest as terms', () => {
    expect(parseSearchQuery('"proje planı" toplantı')).toEqual({ ok: true, terms: ['toplanti'], phrases: ['proje plani'] });
  });

  it('needs 3 letters for a lone word and 2 per word with several', () => {
    expect(parseSearchQuery('ab')).toEqual({ ok: false, code: 'search_too_short' });
    expect(parseSearchQuery('ab cd')).toEqual({ ok: true, terms: ['ab', 'cd'], phrases: [] });
    expect(parseSearchQuery('abc')).toEqual({ ok: true, terms: ['abc'], phrases: [] });
    // One-letter words are dropped, so they never make a query long enough.
    for (const q of ['a', 'a b c', '🧪', '', '   ', '""', '"ab"']) expect(parseSearchQuery(q), q).toEqual({ ok: false, code: 'search_too_short' });
    expect(parseSearchQuery('a abc')).toEqual({ ok: true, terms: ['abc'], phrases: [] });
  });

  it('lets a lone word with a CJK character have 2 characters', () => {
    expect(parseSearchQuery('東京')).toEqual({ ok: true, terms: ['東京'], phrases: [] });
    // Folding decomposes Hangul (NFKD), as it does the stored copies; the length counts syllables.
    expect(parseSearchQuery('서울')).toEqual({ ok: true, terms: [normalizeForSearch('서울')], phrases: [] });
    expect(parseSearchQuery('서')).toEqual({ ok: false, code: 'search_too_short' });
    expect(parseSearchQuery('カナ')).toEqual({ ok: true, terms: ['カナ'], phrases: [] });
    expect(parseSearchQuery('東')).toEqual({ ok: false, code: 'search_too_short' });
  });

  it('keeps at most 8 terms and phrases', () => {
    const r = parseSearchQuery('bir iki üç dört beş altı yedi sekiz dokuz on');
    expect(r).toEqual({ ok: true, terms: ['bir', 'iki', 'uc', 'dort', 'bes', 'alti', 'yedi', 'sekiz'], phrases: [] });
    const mixed = parseSearchQuery('"aa bb" cc dd ee ff gg hh ii jj');
    expect(mixed.ok && mixed.terms.length + mixed.phrases.length).toBe(8);
  });

  it('splits words on punctuation and treats an unclosed quote as plain words', () => {
    expect(parseSearchQuery('e-posta: ali@örnek')).toEqual({ ok: true, terms: ['posta', 'ali', 'ornek'], phrases: [] });
    expect(parseSearchQuery('"yarım tırnak')).toEqual({ ok: true, terms: ['yarim', 'tirnak'], phrases: [] });
    // Repeated words count once.
    expect(parseSearchQuery('rapor rapor')).toEqual({ ok: true, terms: ['rapor'], phrases: [] });
  });

  it('lists the sorts', () => {
    expect(SEARCH_SORTS).toEqual(['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc']);
  });
});
