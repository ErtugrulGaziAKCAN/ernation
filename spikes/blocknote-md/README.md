# Spike C: BlockNote markdown round-trip

Question: can page content be stored as markdown (BlockNote `blocksToMarkdownLossy` output) without losing structure?

Run: `npm install && node roundtrip.mjs <dir-with-md-files>` (per-file diffs go to `out/`, git-ignored).
Input: 7 Notion-export pages from a private repo. This README records counts and construct names only, never page text.

Versions (exact, all published 2026-10-30, more than 14 days before 2026-11-29): `@blocknote/core`,
`@blocknote/server-util`, `@blocknote/xl-multi-column` 0.57.0 (GPL xl package, allowed by the repo licence);
peers added to run on Node: `yjs` 13.6.33, `y-prosemirror` 1.3.7, `y-protocols` 1.0.6.
API used (names unchanged in 0.57.0): `ServerBlockNoteEditor.create({}, getDocument())` (a DOM is required: `getDocument` from
`@blocknote/server-util/dom`), `tryParseMarkdownToBlocks`, `blocksToMarkdownLossy`.

## Result on the 7 pages (diff lines removed/added; most are cosmetic)

| page | -/+ lines | structure lost |
|---|---|---|
| 1 | 14/12 | header HTML comment dropped; bold around inline code dropped (1) |
| 2 | 66/41 | header comment dropped; quote block holding a numbered list became plain lines, numbering lost (4 quote lines gone) |
| 3 | 16/14 | header comment dropped |
| 4 | 49/33 | header comment dropped |
| 5 | 25/19 | header comment dropped |
| 6 | 49/26 | header comment dropped |
| 7 | 44/33 | header comment dropped |

Kept on all pages: tables (all rows/cells; only column padding normalised), links (counts equal), emoji (counts equal),
headings, top-level lists (counts equal), code fences, bold. Cosmetic only: bullet marker `-` becomes `*`, loose lists become tight,
blank lines removed. The pages contain no nested lists, task lists or real callouts.

## Synthetic checks (own text, no team content)

| construct | result |
|---|---|
| nested bullets depth 4 | kept (marker `*`) |
| bullets with nested numbered list | kept |
| task list | kept (marker `*`) |
| quote containing numbered list | numbering lost |
| toggle (details) | flattened to a bullet |
| underline / highlight | lost |
| multi-column (`@blocknote/xl-multi-column`) | **flattened**: export is plain paragraphs, re-import gives no columns |

## Decision

Store BlockNote JSON as the source of truth (`content_json`); keep markdown only as a derived copy for search/export.
Reasons: columns (used by Notion pages) cannot round-trip through markdown, and toggles, underline and quote-contained lists degrade.
Tables, links, emoji and plain nested lists would have been safe. Spec §4 updated.
