// MCP `fetch` returns a long page body in parts (Ruling R9: the 10 ms CPU limit is per
// invocation, and a whole 1.7 MB body measured a p90 of 11.6 ms). A part is cut only between
// two top-level blocks of ErNation markdown (shared/src/blocks/markdown-write.ts), so every
// part reads as whole blocks and the parts concatenate to the full markdown.
//
// Offsets count Unicode code points, as SQLite's substr() and length() do on TEXT: D1 sends only
// the window a part needs, never the whole body.

/** At most this many characters of markdown per `fetch` call. */
export const FETCH_PART_CHARS = 400_000;
/** Characters read past the cap, so the line after a cut point can be checked. */
export const FETCH_LOOKAHEAD = 64;

const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/** The UTF-16 index of code point `cp` in `s` (s.length when s is shorter). */
function utf16Index(s: string, cp: number): number {
  if (!HIGH_SURROGATE.test(s)) return Math.min(cp, s.length);
  let i = 0;
  for (let n = 0; n < cp && i < s.length; n++) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length ? 2 : 1;
  }
  return i;
}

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

/**
 * The positions (UTF-16 indexes of a line start) where `text`, which starts at a top-level
 * block, may be cut between two top-level blocks: not before an indented line (a child), a
 * closing tag (`</details>`, `</columns>`, `</table>`), the next row of a GFM table, nor inside a
 * top-level code fence or `$$` equation, whose lines are not indented.
 */
function* cutPoints(text: string): Generator<number> {
  let fence: string | null = null;
  let math = false;
  let i = 0;
  for (;;) {
    const nl = text.indexOf('\n', i);
    if (nl < 0) return;
    const line = text.slice(i, nl);
    if (line[0] !== '\t') {
      if (fence !== null) {
        if (line === fence) fence = null;
      } else if (math) {
        if (line === '$$') math = false;
      } else {
        const open = /^`{3,}/.exec(line);
        if (open) fence = open[0];
        else if (line === '$$') math = true;
      }
    }
    const at = nl + 1;
    i = at;
    if (fence !== null || math || at >= text.length) continue;
    const next = text.charCodeAt(at);
    if (next === 9 /* tab */ || text.startsWith('</', at)) continue;
    if (next === 124 /* | */ && line[0] === '|') continue;
    yield at;
  }
}

/**
 * The part of the body to return from `window`: the markdown from the requested offset, read
 * as at most `cap + FETCH_LOOKAHEAD` code points, `atEnd` when it reaches the end of the body.
 * Null when no cut point lies within the cap (one top-level block longer than the cap): the
 * caller then reads the rest and uses `firstCutAfter`.
 */
export function cutPart(window: string, cap: number, atEnd: boolean): string | null {
  const limit = utf16Index(window, cap);
  if (atEnd && limit >= window.length) return window;
  let last = -1;
  for (const at of cutPoints(window)) {
    if (at > limit) break;
    last = at;
  }
  return last > 0 ? window.slice(0, last) : null;
}

/** The part when one block is longer than the cap: up to the first cut point after it, or all of `rest`. */
export function firstCutAfter(rest: string, cap: number): string {
  const limit = utf16Index(rest, cap);
  for (const at of cutPoints(rest)) if (at > limit) return rest.slice(0, at);
  return rest;
}
