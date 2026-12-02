// MCP `fetch` returns a long page body in parts (Ruling R9: the 10 ms CPU limit is per
// invocation, and a whole 1.7 MB body measured a p90 of 11.6 ms). A part is cut only between
// two top-level blocks of ErNation markdown (shared/src/blocks/markdown-write.ts), so every
// part reads as whole blocks and the parts concatenate to the full markdown.
//
// Offsets count Unicode code points, as SQLite's substr() and length() do on TEXT: D1 sends only
// the window a part needs, never the whole body.

/**
 * At most this many characters of markdown per `fetch` / `GET /v1/pages/:id/markdown` call. A part
 * is masked for its reader (content.ts maskPart, Plan 7 Task 4): 200,000 characters keep a masked
 * read under 8 ms p90 of Worker CPU on a dense body (P7-R62; 400,000 measured 8–12 ms).
 */
export const FETCH_PART_CHARS = 200_000;
/** Characters read past the cap, so the line after a cut point can be checked. */
export const FETCH_LOOKAHEAD = 64;

const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/** The number of code points in `s`. */
export function codePoints(s: string): number {
  if (!HIGH_SURROGATE.test(s)) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!(c >= 0xdc00 && c <= 0xdfff && i > 0 && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff)) n++;
  }
  return n;
}

// cutPart and firstCutAfter live in @ernation/shared (shared/src/blocks/paging.ts, F40): the
// browser's import splits files with the same rules.
export { cutPart, firstCutAfter } from '@ernation/shared';
