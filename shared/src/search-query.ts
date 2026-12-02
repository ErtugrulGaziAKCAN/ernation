// Workspace search (Plan 6 Task 1, spec §12, parity §2.18): the query rule both sides apply, and
// the shapes of POST /api/search. The Worker turns the parsed query into FTS5 expressions over
// the folded copies (`search_title`, `search_body`, `search_props`); the web app checks the rule
// before it sends anything.
import { normalizeForSearch } from './search';

export const SEARCH_SORTS = ['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Terms and phrases a query keeps. */
export const MAX_SEARCH_TERMS = 8;
/** Characters of `q`. */
export const MAX_SEARCH_CHARS = 200;

export type SearchInput = {
  /** ≤ 200 characters. */
  q: string;
  title_only?: boolean;
  /** ≤ 10 user ids. */
  created_by?: string[];
  /** ≤ 10 teamspace ids. */
  teamspaces?: string[];
  /** ≤ 5 page ids: those pages and everything under them. */
  in?: string[];
  date?: { field: 'edited' | 'created'; from?: number; to?: number };
  sort?: SearchSort;
  /** 1..50, default 20. */
  limit?: number;
  cursor?: string;
  /** Only pages of these kinds (Plan 7 Task 6: /v1/search's object filter); absent or all three: every kind. */
  kinds?: SearchKind[];
};

/** The kinds of page a search can be narrowed to (`SearchInput.kinds`). */
export const SEARCH_KINDS = ['page', 'database', 'row'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export type SearchHit = {
  id: string;
  title: string;
  icon: string | null;
  kind: 'page' | 'database' | 'row';
  /** Null unless the reader's rank on the parent page or database is ≥ view (F3). */
  parent: { id: string; title: string; kind: string } | null;
  space_kind: 'teamspace' | 'private';
  /** Null for a space the reader may not know (someone's private section, a teamspace not listed for them), as the tree masks it. */
  space_id: string | null;
  hit: 'title' | 'body' | 'props';
  /** Body hits only: plain text around the first word found (F1: no page-reference labels). */
  snippet: string | null;
  created_at: number;
  created_by: string;
  edited_at: number;
};

export type SearchResult = { results: SearchHit[]; next_cursor: string | null; truncated: boolean };

export type ParsedSearch = { ok: true; terms: string[]; phrases: string[] } | { ok: false; code: 'search_too_short' };

/** Hiragana, katakana, CJK ideographs (with extension A) and Hangul syllables (O). */
const CJK = /[぀-ヿ㐀-鿿가-힯]/u;
const SEPARATOR = /[^\p{L}\p{N}\p{M}]+/u;

/** The folded words of `text`, each with its length in characters and whether it has a CJK character. */
function words(text: string): { word: string; letters: number; cjk: boolean }[] {
  return normalizeForSearch(text)
    .split(SEPARATOR)
    .filter((w) => w.length > 0)
    .map((word) => {
      // Folding decomposes (NFKD): a Hangul syllable or a voiced kana becomes several code points,
      // so length and script are read from the recomposed word.
      const shown = word.normalize('NFC');
      return { word, letters: Array.from(shown.replace(/\p{M}/gu, '')).length, cjk: CJK.test(shown) };
    });
}

/**
 * The rule of spec §12: text inside `"…"` is a phrase (an exact match, no prefix), other words are
 * prefix terms; everything is folded (`normalizeForSearch`). Words under 2 characters are dropped.
 * A lone word needs 3 characters, or 2 when it has a CJK character (P6-R5). At most 8 terms and
 * phrases are kept, in the order typed. A query that keeps nothing, or a lone word too short,
 * is `search_too_short`: a 1–2 letter prefix would match most of the workspace.
 */
export function parseSearchQuery(q: string): ParsedSearch {
  const items: { kind: 'term' | 'phrase'; text: string; letters: number; cjk: boolean }[] = [];
  const seen = new Set<string>();
  const add = (kind: 'term' | 'phrase', text: string, letters: number, cjk: boolean) => {
    const key = `${kind}:${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ kind, text, letters, cjk });
  };
  const plain = (text: string) => {
    for (const w of words(text)) if (w.letters >= 2) add('term', w.word, w.letters, w.cjk);
  };
  // Closed pairs of quotes are phrases, in the order typed; an unclosed quote is a separator.
  let last = 0;
  for (const m of q.matchAll(/"([^"]*)"/g)) {
    plain(q.slice(last, m.index));
    last = m.index + m[0].length;
    const ws = words(m[1]!);
    // A phrase keeps its one-letter words (they hold its word order) but needs a real word.
    if (ws.some((w) => w.letters >= 2)) add('phrase', ws.map((w) => w.word).join(' '), ws.reduce((n, w) => n + w.letters, 0), ws.some((w) => w.cjk));
  }
  plain(q.slice(last));
  const kept = items.slice(0, MAX_SEARCH_TERMS);
  if (kept.length === 0) return { ok: false, code: 'search_too_short' };
  if (kept.length === 1) {
    const only = kept[0]!;
    if (only.letters < (only.cjk ? 2 : 3)) return { ok: false, code: 'search_too_short' };
  }
  return { ok: true, terms: kept.filter((i) => i.kind === 'term').map((i) => i.text), phrases: kept.filter((i) => i.kind === 'phrase').map((i) => i.text) };
}
