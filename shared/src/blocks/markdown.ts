// ErNation markdown: a lossless text form of Block[] for AIs (MCP fetch/update) and export.
// Plain CommonMark/GFM is read too; what markdown has no syntax for is written as tags.
//
// Blocks, one per line; children are indented one tab per level:
//   paragraph `text` (empty: `<empty-block/>`) · heading `#`…`######` · `- x` · `1. x` (the first
//   item's number is its start) · `- [ ] x` / `- [x] x` · `> x` · `---` · fenced code (info:
//   `lang`, ` wrap`, ` caption="…"`) · ```` ```mermaid ```` · `$$` latex `$$` · GFM tables, or
//   `<table header-rows header-cols widths color>` with `<tr><td colspan rowspan color bg align>` rows
//   · toggles `<details><summary>x</summary>` … `</details>` (toggle heading: `<details level="2">`)
//   · `<columns>` › `<column width="1">` › blocks · `<callout icon color>text</callout>`
//   · `<image src name caption width align alt link color preview/>` (also video, audio, file, pdf)
//   · `<bookmark url title description image icon/>` · `<table_of_contents/>` · `<breadcrumb/>`
//   · `<page-link id="…">label</page-link>` · `<page id="…">label</page>`
//   · ```` ```ernation-button name icon position ```` (a button; the body is the markdown of the blocks it inserts).
// A text block's non-default colors and alignment trail the line: ` {color="red"}`,
// ` {color="red_background"}`, ` {align="center"}`. Attribute values are double-quoted with
// `&quot;` and `&amp;`. Markdown-special characters in text are backslash-escaped; spaces at the
// edge of a line are written as `&#32;`.
// Inline syntax: see markdown-inline.ts.
export { blocksToMarkdown } from './markdown-write';
export { markdownToBlocks } from './markdown-read';
