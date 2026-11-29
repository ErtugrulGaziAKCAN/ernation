// BlockNote markdown round-trip spike. Prints counts/construct names only (repo is public).
// Per-file diffs go to out/ (git-ignored). Usage: node roundtrip.mjs <dir-with-md-files>
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { getDocument } from "@blocknote/server-util/dom";
import { BlockNoteSchema } from "@blocknote/core";
import { withMultiColumn } from "@blocknote/xl-multi-column";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node roundtrip.mjs <dir>");
mkdirSync("out", { recursive: true });

const features = {
  tables: (s) => (s.match(/^\s*\|.*\|\s*$/gm) || []).filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l)).length,
  tableSeparators: (s) => (s.match(/^\s*\|[\s:|-]+\|\s*$/gm) || []).length,
  listItemsDepth0: (s) => (s.match(/^([-*+]|\d+\.) /gm) || []).length,
  listItemsNested: (s) => (s.match(/^( {2,}|\t+)([-*+]|\d+\.) /gm) || []).length,
  links: (s) => (s.match(/\[[^\]]*\]\([^)]*\)/g) || []).length,
  emoji: (s) => (s.match(/\p{Extended_Pictographic}/gu) || []).length,
  quotes: (s) => (s.match(/^\s*> /gm) || []).length,
  checkboxes: (s) => (s.match(/^\s*[-*] \[[ xX]\]/gm) || []).length,
  codeFences: (s) => (s.match(/^\s*```/gm) || []).length,
  headings: (s) => (s.match(/^#{1,6} /gm) || []).length,
  bold: (s) => (s.match(/\*\*[^*]+\*\*/g) || []).length,
  rawHtml: (s) => (s.match(/<\/?[a-zA-Z][^>]*>/g) || []).length,
  hr: (s) => (s.match(/^\s*(---|\*\*\*|___)\s*$/gm) || []).length,
  images: (s) => (s.match(/!\[[^\]]*\]\([^)]*\)/g) || []).length,
};

const doc = getDocument();
const editor = ServerBlockNoteEditor.create({}, doc);
const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
console.log(`api: tryParseMarkdownToBlocks, blocksToMarkdownLossy (server-util)`);
let n = 0;
for (const f of files) {
  n++;
  const src = readFileSync(join(dir, f), "utf8");
  const blocks = await editor.tryParseMarkdownToBlocks(src);
  const out = await editor.blocksToMarkdownLossy(blocks);
  writeFileSync(`out/page${n}.in.md`, src);
  writeFileSync(`out/page${n}.out.md`, out);
  const d = spawnSync("diff", ["-u", `out/page${n}.in.md`, `out/page${n}.out.md`], { encoding: "utf8" }).stdout;
  writeFileSync(`out/page${n}.diff`, d);
  const dl = d.split("\n");
  const removed = dl.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
  const added = dl.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
  const delta = {};
  for (const [k, fn] of Object.entries(features)) {
    const a = fn(src), b = fn(out);
    if (a || b) delta[k] = a === b ? `${a} kept` : `${a} -> ${b}`;
  }
  console.log(`page ${n}: lines ${src.split("\n").length} -> ${out.split("\n").length}; diff -${removed}/+${added}; blocks ${blocks.length}`);
  console.log("  " + JSON.stringify(delta));
}

// Multi-column on a synthetic sample (no team text).
const mc = ServerBlockNoteEditor.create({ schema: withMultiColumn(BlockNoteSchema.create()) }, doc);
const sample = [
  { type: "columnList", children: [
    { type: "column", props: { width: 1 }, children: [{ type: "paragraph", content: "left cell" }] },
    { type: "column", props: { width: 1 }, children: [{ type: "paragraph", content: "right cell" }] },
  ] },
];
const mdCols = await mc.blocksToMarkdownLossy(sample);
console.log("columns markdown export:", JSON.stringify(mdCols));
const back = await mc.tryParseMarkdownToBlocks(mdCols);
console.log("columns re-import block types:", back.map((b) => b.type).join(","));

// Synthetic constructs the protocol pages do not contain (our own text).
const synth = {
  "nested bullets depth 4": "- a\n  - b\n    - c\n      - d\n",
  "nested ordered in bullet": "- a\n  1. b\n  2. c\n",
  "task list": "- [ ] todo\n- [x] done\n",
  "quote with ordered list": "> 1. one\n> 2. two\n",
  "toggle (html details)": "<details><summary>s</summary>\n\nbody\n\n</details>\n",
  "underline/highlight html": "<u>u</u> and <mark>m</mark>\n",
};
for (const [name, md] of Object.entries(synth)) {
  const o = await editor.blocksToMarkdownLossy(await editor.tryParseMarkdownToBlocks(md));
  console.log(`synthetic ${name}: ${o === md ? "identical" : "changed"} ${o === md ? "" : JSON.stringify(o)}`);
}
