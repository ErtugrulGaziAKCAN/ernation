import { describe, expect, it } from 'vitest';
import { blocksToMarkdown, blocksToText, markdownToBlocks, MAX_CONTENT_JSON_BYTES, MAX_SEARCH_BODY, type Block } from '../src/blocks';
import { importMarkdownParts, MARKDOWN_IMPORT_MAX_BYTES, splitMarkdown } from '../src/io';
import { stripIds } from './fixtures/all-blocks';
import { normalizeForSearch } from '../src/search';
import { denseMarkdown } from './fixtures/dense-markdown';

// A Markdown file is imported into one page with one content write per part (Task 10): parts of
// at most 200,000 characters (the content route's MAX_MARKDOWN_CHARS), cut only between two
// top-level blocks (cutPart / firstCutAfter, F40), so each part reads as whole blocks.

let n = 0;
const id = () => `b${n++}`;
const topLevel = (md: string) => markdownToBlocks(md, id).length;
const canonical = (md: string) => blocksToMarkdown(markdownToBlocks(md, id));

describe('splitMarkdown', () => {
  it('a 450,000-character file splits into 3 parts at block boundaries; the parts joined equal the input', () => {
    const lines: string[] = [];
    let size = 0;
    for (let i = 0; size < 450_000; i++) {
      const line = i % 10 === 0 ? `## Başlık ${i}` : i % 3 === 0 ? `- madde ${i} ${'ç'.repeat(40)}` : `Paragraf ${i} ${'ş'.repeat(80)}`;
      lines.push(line);
      size += line.length + 1;
    }
    const md = lines.join('\n').slice(0, 450_000).replace(/\n[^\n]*$/, '');
    const parts = splitMarkdown(md, 200_000);
    expect(parts).toHaveLength(3);
    expect(parts.join('')).toBe(md);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(200_000);
    expect(parts.reduce((s, p) => s + topLevel(p), 0)).toBe(topLevel(md));
  });

  it('a GFM table and a code fence are never cut', () => {
    const filler = Array.from({ length: 2_000 }, (_, i) => `Dolgu ${i} ${'x'.repeat(90)}`).join('\n');
    const fence = ['```', ...Array.from({ length: 100 }, (_, i) => `kod satırı ${i} ${'y'.repeat(40)}`), '- liste değil', '```'].join('\n');
    const table = ['| a | b |', '| --- | --- |', ...Array.from({ length: 100 }, (_, i) => `| ${i} | ${'z'.repeat(40)} |`)].join('\n');
    const md = [filler, fence, table, filler].join('\n');
    // Caps that land inside the fence and inside the table.
    const inFence = md.indexOf('kod satırı 50');
    const inTable = md.indexOf('| 50 |');
    for (const cap of [inFence, inTable]) {
      const parts = splitMarkdown(md, cap);
      expect(parts.join('')).toBe(md);
      expect(parts.reduce((s, p) => s + topLevel(p), 0), String(cap)).toBe(topLevel(md));
      expect(parts.map(canonical).join('\n'), String(cap)).toBe(canonical(md));
      // The cut lands before the fence (or the table), never inside it.
      expect(parts.some((p) => p.startsWith('```') || p.startsWith('| a | b |')), String(cap)).toBe(true);
    }
  });

  it('a single block larger than the cap stays whole', () => {
    const big = ['```', ...Array.from({ length: 50 }, (_, i) => `satır ${i}`), '```'].join('\n');
    const md = `Önce\n${big}\nSonra`;
    const parts = splitMarkdown(md, 100);
    expect(parts.join('')).toBe(md);
    expect(parts).toContain(`${big}\n`);
  });

  it('a part never passes the cap in UTF-16 units (emoji count twice, as the server counts length)', () => {
    const md = Array.from({ length: 3_000 }, (_, i) => `😀 ${i}`).join('\n');
    const parts = splitMarkdown(md, 1_000);
    expect(parts.join('')).toBe(md);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1_000);
  });

});

// Imported Markdown is arbitrary (review I1): the server reads 2- and 4-space children, `~~~`
// fences and closers longer than the opener, which splitMarkdown's cut points (made for ErNation's
// own tab-indented, backtick-fenced form) do not know. importMarkdownParts reads the file into
// blocks first and writes them back in that form, so the parts read back as the file's blocks.
describe('importMarkdownParts', () => {
  const uuid = () => crypto.randomUUID();
  /** The file's blocks as the server reads it, and the parts' blocks read one part at a time. */
  const same = (md: string, parts: string[]) =>
    expect(stripIds(parts.flatMap((p) => markdownToBlocks(p, uuid)))).toEqual(stripIds(markdownToBlocks(md, uuid)));

  it('a 230 KB file with 2-space (and 4-space) nested lists keeps every child under its parent', () => {
    const lines: string[] = [];
    let size = 0;
    for (let i = 0; size < 230_000; i++) {
      const unit = [`- point ${i} with a few words of text`, `  - sub point ${i} under it, two spaces in`, `    - deeper ${i}, four spaces in`, `    - deeper still ${i}, four spaces in`];
      lines.push(...unit);
      size += unit.reduce((n, l) => n + l.length + 1, 0);
    }
    const md = lines.join('\n');
    expect(new TextEncoder().encode(md).byteLength).toBeGreaterThan(229_000);
    expect(new TextEncoder().encode(md).byteLength).toBeLessThanOrEqual(MARKDOWN_IMPORT_MAX_BYTES);
    // The plain cut (ErNation's own form assumed) puts a child at the top of a part, making it top-level.
    const plain = splitMarkdown(md, 200_000);
    expect(plain.slice(1).some((p) => p.startsWith(' '))).toBe(true);
    expect(plain.reduce((n, p) => n + markdownToBlocks(p, uuid).length, 0)).not.toBe(markdownToBlocks(md, uuid).length);
    const parts = importMarkdownParts(md, 200_000);
    expect(parts.length).toBe(2);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(200_000);
      expect(p.startsWith('\t')).toBe(false);
    }
    same(md, parts);
  });

  it('a ~~~ fence across the cut point stays one code block', () => {
    const filler = Array.from({ length: 900 }, (_, i) => `Dolgu ${i} ${'x'.repeat(90)}`).join('\n');
    const fence = ['~~~ts', ...Array.from({ length: 300 }, (_, i) => `# not a heading ${i} <mention-page id="x">y</mention-page>`), '~~~'].join('\n');
    const md = [filler, fence, filler].join('\n');
    const cap = md.indexOf('# not a heading 150');
    const parts = importMarkdownParts(md, cap);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(cap);
    same(md, parts);
    expect(parts.flatMap((p) => markdownToBlocks(p, uuid)).filter((b) => b.type === 'codeBlock')).toHaveLength(1);
    expect(parts.flatMap((p) => markdownToBlocks(p, uuid)).filter((b) => b.type === 'heading')).toHaveLength(0);
  });

  it('a fence closed by a longer backtick run with trailing spaces still imports in parts within the cap', () => {
    const filler = Array.from({ length: 900 }, (_, i) => `Dolgu ${i} ${'x'.repeat(90)}`).join('\n');
    const fence = ['```', ...Array.from({ length: 300 }, (_, i) => `kod ${i} ${'y'.repeat(40)}`), '`````   '].join('\n');
    const md = [filler, fence, filler, filler].join('\n');
    const cap = 100_000;
    const parts = importMarkdownParts(md, cap);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(cap);
    same(md, parts);
  });

  it('a javascript: link keeps its text without the link; http, mailto and relative links stay', () => {
    const md = '[tıkla](javascript:alert(1)) [site](https://ornek.test) [posta](mailto:a@ornek.test) [yerel](./not.md)\n![resim](data:image/png;base64,AAAA)';
    const [part] = importMarkdownParts(md, 200_000);
    expect(part).not.toContain('javascript:');
    expect(part).not.toContain('data:');
    expect(part).toContain('tıkla');
    expect(part).toContain('(https://ornek.test)');
    expect(part).toContain('(mailto:a@ornek.test)');
    expect(part).toContain('(./not.md)');
  });
});

describe('importMarkdownParts: adjacent tables and hidden schemes (re-review N1, N2)', () => {
  const uuid = () => crypto.randomUUID();
  const table = (tag: string, rows: number) => [`| ${tag} | b |`, '| --- | --- |', ...Array.from({ length: rows }, (_, i) => `| ${tag}${i} | ${'z'.repeat(40)} |`)].join('\n');

  it('two tables separated by a blank line stay two, in a file that is split and in one that is not', () => {
    const md = [table('a', 50), '', table('c', 50), '', 'Sonra | çizgi'].join('\n');
    const whole = markdownToBlocks(md, uuid);
    expect(whole.map((x) => x.type)).toEqual(['table', 'table', 'paragraph']);
    for (const cap of [200_000, md.indexOf('| c0 |') + 10]) {
      const parts = importMarkdownParts(md, cap);
      expect(parts.length, String(cap)).toBe(cap === 200_000 ? 1 : 2);
      expect(stripIds(parts.flatMap((p) => markdownToBlocks(p, uuid))), String(cap)).toEqual(stripIds(whole));
    }
  });

  it('only http, https, mailto, tel and addresses with no scheme keep their link, read after removing controls and case', () => {
    const link = (href: string, text: string) => ({ type: 'link' as const, href, content: [{ type: 'text' as const, text, styles: {} }] });
    const kept = ['https://ornek.test/a', 'HTTP://ornek.test/b', 'mailto:a@ornek.test', 'tel:+905550000000', './not.md', '../üst/sayfa.md', '#bolum', '?q=1', '//ornek.test/c'];
    const dropped = ['java\tscript:alert(1)', '\u0001javascript:alert(1)', ' JavaScript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,x', 'file:///etc/passwd', 'blob:https://ornek.test/1', 'ornekapp://ac', 'ftp://ornek.test/a', 'C:\\dosya.md'];
    const para = { id: 'p', type: 'paragraph' as const, props: {}, children: [], content: [...kept, ...dropped].flatMap((href, i) => [link(href, `bağ${i}`), { type: 'text' as const, text: ' ', styles: {} }]) };
    const md = `${blocksToMarkdown([para])}\n[varlık](java&#x09;script:alert(1))`;
    const blocks = importMarkdownParts(md, 200_000).flatMap((p) => markdownToBlocks(p, uuid));
    const inline = blocks.flatMap((x) => (Array.isArray(x.content) ? x.content : []));
    expect(inline.filter((i) => i.type === 'link').map((l) => (l as { href: string }).href)).toEqual(kept);
    // A dropped link keeps its text.
    const text = inline.map((i) => (i.type === 'text' ? i.text : i.type === 'link' ? i.content.map((c) => c.text).join('') : '')).join('');
    for (let i = 0; i < kept.length + dropped.length; i++) expect(text).toContain(`bağ${i}`);
    expect(text).toContain('varlık');
  });
});

describe('MARKDOWN_IMPORT_MAX_BYTES', () => {
  it(`MARKDOWN_IMPORT_MAX_BYTES (${MARKDOWN_IMPORT_MAX_BYTES}) is the largest dense file, to 10 KB, whose blocks fit one page`, () => {
    expect(MARKDOWN_IMPORT_MAX_BYTES % 10_240).toBe(0);
    expect(fitsOnePage(MARKDOWN_IMPORT_MAX_BYTES)).toBe(true);
    expect(fitsOnePage(MARKDOWN_IMPORT_MAX_BYTES + 10_240)).toBe(false);
  });
});

/**
 * Whether the dense fixture of `bytes` fits one page as the server stores it: each part becomes
 * blocks appended to the body, and the D1 copy (blocks JSON, markdown, text and search body, as
 * UTF-8) must stay within MAX_CONTENT_JSON_BYTES (worker/src/rooms/flush.ts `copyFits`).
 */
function fitsOnePage(bytes: number): boolean {
  const md = denseMarkdown(bytes);
  const enc = new TextEncoder();
  expect(enc.encode(md).byteLength).toBeLessThanOrEqual(bytes);
  const blocks: Block[] = importMarkdownParts(md, 200_000).flatMap((p) => markdownToBlocks(p, () => crypto.randomUUID()));
  const text = blocksToText(blocks);
  const columns = [JSON.stringify(blocks), blocksToMarkdown(blocks), text, normalizeForSearch(text).slice(0, MAX_SEARCH_BODY)];
  return columns.reduce((n, c) => n + enc.encode(c).byteLength, 0) <= MAX_CONTENT_JSON_BYTES;
}
