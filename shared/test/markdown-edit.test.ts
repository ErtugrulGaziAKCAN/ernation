import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyBlockEdits, applyEditOps, blocksToMarkdown, editRefIds, FRAGMENT, hasPlaceholder, HIDDEN_REF, maskedMarkdown, markdownToBlocks, planMarkdownEdit, planReplace, readBlocks, refIdsOf,
  stripRefTitles, writeBlocks, type Block, type BlockEditOp, type InlineContent, type RefView,
} from '../src/blocks';
import { commentMarkKey, COMMENT_MARK_ATTRS } from '../src/comments';

// Anchor and match edits of a page body (Plan 7 Task 4, P7-R24/F17) and its hidden references
// (P7-R12/F5, P7-R52): the planner works on the markdown the reader sees, and its ops edit the
// Yjs document in place.

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' };
const t = (text: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text, styles }) as InlineContent;
const block = (id: string, type: string, content: InlineContent[], props: Record<string, unknown> = {}, children: Block[] = []): Block =>
  ({ id, type, props: { ...COLORS, ...props }, content, children }) as Block;
const para = (id: string, ...content: InlineContent[]) => block(id, 'paragraph', content);
const heading = (id: string, text: string, level = 2) => block(id, 'heading', [t(text)], { level, isToggleable: false });
const ids = (blocks: Block[]) => blocks.map((b) => b.id);
let n = 0;
const newId = () => `new-${++n}`;

const ORIGIN = 'https://ernation.test';
const SEEN = '11111111-1111-4111-8111-111111111111';
const HIDDEN = '22222222-2222-4222-8222-222222222222';
const OTHER_HIDDEN = '33333333-3333-4333-8333-333333333333';
const view: RefView = { visible: (id) => id === SEEN, origin: ORIGIN, lang: 'tr' };
const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined }) as InlineContent;

const doc = () => [heading('h1', 'Notlar'), para('p1', t('Birinci paragraf metni')), heading('h2', 'Değişiklik günlüğü'), para('p2', t('İkinci paragraf'))];

function okPlan(r: ReturnType<typeof planMarkdownEdit>) {
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r;
}

describe('insert', () => {
  it('insert after "## Değişiklik günlüğü" goes right after that heading', () => {
    const r = okPlan(planMarkdownEdit(doc(), { mode: 'insert', markdown: '- yeni madde', after: '## Değişiklik günlüğü' }, { newId }));
    expect(r.ops).toEqual([{ op: 'insert', after: 'h2', blocks: [expect.objectContaining({ type: 'bulletListItem' })] }]);
    expect(r.blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'heading', 'bulletListItem', 'paragraph']);
    expect(ids(r.blocks).slice(0, 3)).toEqual(['h1', 'p1', 'h2']);
  });

  it('before an anchor (leading whitespace ignored); none appends; before the first block is first', () => {
    const before = okPlan(planMarkdownEdit(doc(), { mode: 'insert', markdown: 'Araya', before: '   İkinci' }, { newId }));
    expect(before.ops[0]).toMatchObject({ op: 'insert', after: 'h2' });
    const first = okPlan(planMarkdownEdit(doc(), { mode: 'insert', markdown: 'En başa', before: '## Notlar' }, { newId }));
    expect(first.ops[0]).toMatchObject({ op: 'insert', after: null });
    const end = okPlan(planMarkdownEdit(doc(), { mode: 'insert', markdown: 'Sona' }, { newId }));
    expect(end.ops[0]).toMatchObject({ op: 'insert', after: 'p2' });
  });

  it('an anchor found twice → anchor_ambiguous; found nowhere → anchor_not_found', () => {
    expect(planMarkdownEdit(doc(), { mode: 'insert', markdown: 'x', after: '## ' })).toEqual({ ok: false, code: 'anchor_ambiguous', params: { anchor: '## ' } });
    expect(planMarkdownEdit(doc(), { mode: 'insert', markdown: 'x', after: '## Yok' })).toEqual({ ok: false, code: 'anchor_not_found', params: { anchor: '## Yok' } });
  });

  it('a numbered item is anchored by the number the page shows', () => {
    const list = [block('n1', 'numberedListItem', [t('bir')]), block('n2', 'numberedListItem', [t('iki')])];
    expect(okPlan(planMarkdownEdit(list, { mode: 'insert', markdown: 'x', after: '2. iki' })).ops[0]).toMatchObject({ after: 'n2' });
  });
});

describe('update', () => {
  it('update yields one splice inside one paragraph and no op on other blocks', () => {
    const r = okPlan(planMarkdownEdit(doc(), { mode: 'update', updates: [{ old_str: 'paragraf metni', new_str: 'bölüm yazısı' }] }));
    expect(r.ops).toEqual([{ op: 'splice', id: 'p1', from: 8, to: 22, inline: [t('bölüm yazısı')] }]);
    expect(r.warnings).toEqual([]);
    expect(blocksToMarkdown(r.blocks)).toBe('## Notlar\nBirinci bölüm yazısı\n## Değişiklik günlüğü\nİkinci paragraf');
  });

  it('old_str across two blocks → match_spans_blocks', () => {
    expect(planMarkdownEdit(doc(), { mode: 'update', updates: [{ old_str: 'metni\n## Değişiklik', new_str: 'x' }] })).toMatchObject({ ok: false, code: 'match_spans_blocks' });
  });

  it('one of two updates unmatched → a warning, the other applied; none matched → match_not_found', () => {
    const r = okPlan(planMarkdownEdit(doc(), { mode: 'update', updates: [{ old_str: 'yok böyle', new_str: 'x' }, { old_str: 'İkinci', new_str: 'Üçüncü' }] }));
    expect(r.ops).toEqual([{ op: 'splice', id: 'p2', from: 0, to: 6, inline: [t('Üçüncü')] }]);
    expect(r.warnings).toEqual(['Not found: “yok böyle”']);
    expect(planMarkdownEdit(doc(), { mode: 'update', updates: [{ old_str: 'yok', new_str: 'x' }] })).toEqual({ ok: false, code: 'match_not_found' });
  });

  it('the match_spans_blocks check sees what earlier updates of the same call wrote', () => {
    const blocks = [para('a', t('Bir iki')), para('b', t('üç dört'))];
    // After the first update "iki yeni" ends block a: the second spans a and b only then.
    const r = planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: 'yok', new_str: 'x' }, { old_str: 'iki', new_str: 'iki yeni' }, { old_str: 'yeni\nüç', new_str: 'x' }] });
    expect(r).toEqual({ ok: false, code: 'match_spans_blocks', params: { anchor: 'yeni\nüç' } });
  });

  it('a match found twice without replace_all → anchor_ambiguous; replace_all splices every match in a block (right to left)', () => {
    const blocks = [para('p', t('a-b a-b a-b')), para('q', t('a-b'))];
    expect(planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: 'a-b', new_str: 'x' }] })).toMatchObject({ ok: false, code: 'anchor_ambiguous' });
    const r = okPlan(planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: 'a-b', new_str: 'x', replace_all: true }] }));
    expect(r.ops.map((o) => (o.op === 'splice' ? [o.id, o.from, o.to] : null))).toEqual([['p', 8, 11], ['p', 4, 7], ['p', 0, 3], ['q', 0, 3]]);
    expect(blocksToMarkdown(r.blocks)).toBe('x x x\nx');
  });

  it('a match edge inside **bold** widens to the bold run; inside the run the new text stays bold', () => {
    const blocks = [para('p', t('Merhaba '), t('kalın', { bold: true }), t(' dünya'))];
    // "*kalın** dü": both edges fall in markup / text after it → from the run's start.
    const wide = okPlan(planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: '*kalın** dü', new_str: 'ince dü' }] }));
    expect(wide.ops).toEqual([{ op: 'splice', id: 'p', from: 8, to: 16, inline: [t('ince dü')] }]);
    expect(blocksToMarkdown(wide.blocks)).toBe('Merhaba ince dünya');
    const inside = okPlan(planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: 'alı', new_str: 'ALI' }] }));
    expect(inside.ops).toEqual([{ op: 'splice', id: 'p', from: 9, to: 12, inline: [t('ALI', { bold: true })] }]);
    expect(blocksToMarkdown(inside.blocks)).toBe('Merhaba **kALIn** dünya');
  });

  it('escaped characters, links and nested blocks map to their positions', () => {
    const link = { type: 'link', href: 'https://example.test/a', content: [t('bağlantı metni')] } as InlineContent;
    const blocks = [block('l', 'bulletListItem', [t('Fiyat *5* '), link], {}, [para('c', t('alt satır'))])];
    const md = blocksToMarkdown(blocks);
    expect(md).toBe('- Fiyat \\*5\\* [bağlantı metni](https://example.test/a)\n\talt satır');
    const r = okPlan(planMarkdownEdit(blocks, { mode: 'update', updates: [{ old_str: '\\*5\\*', new_str: '6' }, { old_str: 'metni', new_str: 'yazısı' }, { old_str: 'alt', new_str: 'iç' }] }));
    expect(r.ops).toEqual([
      { op: 'splice', id: 'l', from: 6, to: 9, inline: [t('6')] },
      // Inside the link's text: the new text stays in the link.
      { op: 'splice', id: 'l', from: 17, to: 22, inline: [{ type: 'link', href: 'https://example.test/a', content: [t('yazısı')] }] },
      { op: 'splice', id: 'c', from: 0, to: 3, inline: [t('iç')] },
    ]);
    expect(blocksToMarkdown(r.blocks)).toBe('- Fiyat 6 [bağlantı yazısı](https://example.test/a)\n\tiç satır');
  });

  it('a mermaid diagram and a code block in any language are matched and updated like a plain code block (Task 9c round 1)', () => {
    const diagram: Block = { id: 'm', type: 'mermaid', props: { source: 'graph TD\n  A[Hub] --> B[Atlas]\n  B --> C[ErNation]' }, children: [] } as unknown as Block;
    const py: Block = { id: 'k', type: 'codeBlock', props: { language: 'python', wrap: false, caption: '' }, content: [t('x = 1')], children: [] };
    const asCode: Block = { id: 'c', type: 'codeBlock', props: { language: 'mermaid', wrap: false, caption: '' }, content: [t('graph LR\n  X --> Y')], children: [] };
    const body = [para('p', t('Bağımlılıklar')), diagram, py, asCode];
    const r = okPlan(planMarkdownEdit(body, { mode: 'update', updates: [
      { old_str: 'B --> C[ErNation]', new_str: 'B --> C[ErNation]\n  C --> D[Web Atlas]' },
      { old_str: 'x = 1', new_str: 'x = 2' },
      { old_str: 'X --> Y', new_str: 'X --> Z' },
    ] }));
    expect(r.ops).toContainEqual({ op: 'source', id: 'm', source: 'graph TD\n  A[Hub] --> B[Atlas]\n  B --> C[ErNation]\n  C --> D[Web Atlas]' });
    expect(r.warnings).toEqual([]);
    expect(blocksToMarkdown(r.blocks)).toContain('C --> D[Web Atlas]');
    expect(blocksToMarkdown(r.blocks)).toContain('x = 2');
    expect(blocksToMarkdown(r.blocks)).toContain('X --> Z');
    // Ambiguity and replace_all hold inside a diagram too; the Yjs document takes the op.
    const twice: Block = { id: 'm2', type: 'mermaid', props: { source: 'A --> B\nA --> C' }, children: [] } as unknown as Block;
    expect(planMarkdownEdit([twice], { mode: 'update', updates: [{ old_str: 'A -->', new_str: 'Z -->' }] })).toMatchObject({ ok: false, code: 'anchor_ambiguous' });
    const all = okPlan(planMarkdownEdit([twice], { mode: 'update', updates: [{ old_str: 'A -->', new_str: 'Z -->', replace_all: true }] }));
    expect(all.ops).toEqual([{ op: 'source', id: 'm2', source: 'Z --> B\nZ --> C' }]);
    const d = new Y.Doc();
    writeBlocks(d, body, 'replace');
    applyBlockEdits(d, r.ops);
    const back = readBlocks(d);
    expect((back.find((b) => b.id === 'm')!.props as { source: string }).source).toContain('C --> D[Web Atlas]');
  });

  it('review round 2: a diagram match stays inside its own source: one that crosses its fence or into the next block is match_spans_blocks; a diagram in a toggle is found; the splice cap holds', () => {
    const diagram = { id: 'm', type: 'mermaid', props: { source: 'graph TD\n  A --> B' }, children: [] } as unknown as Block;
    const body = [para('p', t('Önce')), diagram, para('q', t('Sonra'))];
    expect(planMarkdownEdit(body, { mode: 'update', updates: [{ old_str: 'A --> B\n```', new_str: 'x' }] })).toMatchObject({ ok: false, code: 'match_spans_blocks' });
    expect(planMarkdownEdit(body, { mode: 'update', updates: [{ old_str: 'A --> B\n```\nSonra', new_str: 'x' }] })).toMatchObject({ ok: false, code: 'match_spans_blocks' });
    expect(planMarkdownEdit(body, { mode: 'update', updates: [{ old_str: '```mermaid\ngraph', new_str: 'x' }] })).toMatchObject({ ok: false, code: 'match_spans_blocks' });
    const nested = block('tg', 'toggleListItem', [t('Aç')], {}, [{ id: 'm2', type: 'mermaid', props: { source: 'graph LR\n  X --> Y' }, children: [] } as unknown as Block]);
    const r = okPlan(planMarkdownEdit([nested], { mode: 'update', updates: [{ old_str: 'X --> Y', new_str: 'X --> Z' }] }));
    expect(r.ops).toEqual([{ op: 'source', id: 'm2', source: 'graph LR\n  X --> Z' }]);
    const many = { id: 'm3', type: 'mermaid', props: { source: Array.from({ length: 1001 }, () => 'A').join('\n') }, children: [] } as unknown as Block;
    expect(planMarkdownEdit([many], { mode: 'update', updates: [{ old_str: 'A', new_str: 'B', replace_all: true }] })).toMatchObject({ ok: false, code: 'too_many_edits' });
  });

  it('a code block is matched and written as plain text', () => {
    const code: Block = { id: 'k', type: 'codeBlock', props: { language: 'ts', wrap: false, caption: '' }, content: [t('let a = *b*;\nreturn a;')], children: [] };
    const r = okPlan(planMarkdownEdit([code], { mode: 'update', updates: [{ old_str: '*b*;\nreturn', new_str: '**c**;\nyield' }] }));
    expect(r.ops).toEqual([{ op: 'splice', id: 'k', from: 8, to: 19, inline: [t('**c**;\nyield')] }]);
  });
});

describe('hidden references', () => {
  const body = () => [
    para('p', t('Bak: '), mention(HIDDEN, 'Gizli plan'), t(' ve '), mention(SEEN, 'Açık')),
    block('s', 'subpage', [], { pageId: HIDDEN, label: 'Gizli alt' }),
    para('q', t('Bağ: '), { type: 'link', href: `/p/${OTHER_HIDDEN}`, content: [t('oraya')] } as InlineContent),
  ];

  it('the reader sees placeholders: no id, no title, no address', () => {
    const md = maskedMarkdown(body(), view);
    expect(md).toBe(
      `Bak: <hidden-page>Erişilemeyen sayfa</hidden-page> ve <mention-page id="${SEEN}">Açık</mention-page>\n<page hidden>Erişilemeyen sayfa</page>\nBağ: <hidden-page>oraya</hidden-page>`,
    );
    expect(md).not.toContain(HIDDEN);
    expect(md).not.toContain('Gizli');
    expect(md).not.toContain(OTHER_HIDDEN);
    expect(refIdsOf(body(), ORIGIN).sort()).toEqual([SEEN, HIDDEN, OTHER_HIDDEN].sort());
  });

  it('matching runs on the masked view: a hidden title or id is never found', () => {
    expect(planMarkdownEdit(body(), { mode: 'update', updates: [{ old_str: 'Gizli plan', new_str: 'x' }] }, { view })).toEqual({ ok: false, code: 'match_not_found' });
    expect(planMarkdownEdit(body(), { mode: 'update', updates: [{ old_str: HIDDEN, new_str: 'x' }] }, { view })).toEqual({ ok: false, code: 'match_not_found' });
    expect(planMarkdownEdit(body(), { mode: 'insert', markdown: 'x', after: '<page id=' }, { view })).toMatchObject({ ok: false, code: 'anchor_not_found' });
  });

  it('a placeholder kept in new_str brings the stored mention back; dropped or forged → content_reference_changed', () => {
    const kept = okPlan(planMarkdownEdit(body(), { mode: 'update', updates: [{ old_str: 'Bak: <hidden-page>Erişilemeyen sayfa</hidden-page> ve', new_str: 'Gör: <hidden-page>Erişilemeyen sayfa</hidden-page> ile' }] }, { view }));
    expect(kept.ops).toEqual([{ op: 'splice', id: 'p', from: 0, to: 9, inline: [t('Gör: '), mention(HIDDEN, 'Gizli plan'), t(' ile')] }]);
    const dropped = planMarkdownEdit(body(), { mode: 'update', updates: [{ old_str: '<hidden-page>Erişilemeyen sayfa</hidden-page>', new_str: 'kimse' }] }, { view });
    expect(dropped).toEqual({ ok: false, code: 'content_reference_changed' });
    const forged = planMarkdownEdit(body(), { mode: 'update', updates: [{ old_str: 've', new_str: 've <hidden-page>Erişilemeyen sayfa</hidden-page>' }] }, { view });
    expect(forged).toEqual({ ok: false, code: 'content_reference_changed' });
  });

  it('a new reference to a page the writer cannot see is refused in any spelling; a visible one passes', () => {
    for (const markdown of [`<mention-page id="${HIDDEN}">x</mention-page>`, `[x](/p/${HIDDEN.replace(/-/g, '')})`, `[x](${ORIGIN}/p/${HIDDEN})`, `<page id="${HIDDEN}">x</page>`, `<database id="${HIDDEN}"/>`, `<image src="/api/files/${HIDDEN}/${SEEN}"/>`]) {
      expect(planMarkdownEdit(body(), { mode: 'insert', markdown }, { view }), markdown).toEqual({ ok: false, code: 'content_reference_changed' });
    }
    expect(okPlan(planMarkdownEdit(body(), { mode: 'insert', markdown: `<mention-page id="${SEEN}">Açık</mention-page>` }, { view, newId })).ops).toHaveLength(1);
    expect(editRefIds({ mode: 'insert', markdown: `[x](/p/${HIDDEN.replace(/-/g, '')})` }, ORIGIN)).toEqual([HIDDEN]);
  });

  it('a body holding a placeholder is refused on replace and insert (hidden_placeholder_in_body, P7-R63); a replace that drops a hidden reference is refused', () => {
    const stored = body();
    const md = maskedMarkdown(stored, view);
    expect(planReplace(stored, md, { view, newId })).toEqual({ ok: false, code: 'hidden_placeholder_in_body' });
    expect(planMarkdownEdit(stored, { mode: 'insert', markdown: '<page hidden>Erişilemeyen sayfa</page>' }, { view, newId })).toEqual({ ok: false, code: 'hidden_placeholder_in_body' });
    expect(planMarkdownEdit(stored, { mode: 'insert', markdown: 'a <hidden-page>x</hidden-page>' }, { view, newId })).toEqual({ ok: false, code: 'hidden_placeholder_in_body' });
    expect(planReplace(stored, 'Hepsi yeni', { view, newId })).toEqual({ ok: false, code: 'content_reference_changed' });
    // A page holding no hidden reference is replaced as before.
    const open = [para('a', t('Açık '), mention(SEEN, 'Açık'))];
    const r = planReplace(open, 'Yeni <mention-page id="' + SEEN + '">Açık</mention-page>', { view, newId });
    expect(r.ok).toBe(true);
    expect(hasPlaceholder(markdownToBlocks('```ernation-button name="b"\n<page-link hidden>x</page-link>\n```', newId))).toBe(true);
    expect(hasPlaceholder(markdownToBlocks('| a |\n| --- |\n| <hidden-page>x</hidden-page> |', newId))).toBe(true);
  });

  it('a hidden link whose text names its target reads as the generic label (P7-R65); kept in place it keeps the link', () => {
    const own = { type: 'link', href: `${ORIGIN}/p/${HIDDEN}`, content: [t(`${ORIGIN}/p/${HIDDEN}`)] } as InlineContent;
    const byId = { type: 'link', href: `/p/${HIDDEN}`, content: [t(`bak ${HIDDEN.replace(/-/g, '')}`)] } as InlineContent;
    const page = [para('p', t('A '), own, t(' B '), byId, t(' C'))];
    const md = maskedMarkdown(page, view);
    expect(md).toBe('A <hidden-page>Erişilemeyen sayfa</hidden-page> B <hidden-page>Erişilemeyen sayfa</hidden-page> C');
    const r = okPlan(planMarkdownEdit(page, { mode: 'update', updates: [{ old_str: 'A <hidden-page>Erişilemeyen sayfa</hidden-page> B', new_str: 'Ö <hidden-page>Erişilemeyen sayfa</hidden-page> B' }] }, { view }));
    expect(r.ops[0]).toMatchObject({ op: 'splice', inline: [t('Ö '), own, t(' B')] });
  });

  it('more than 50 updates, or more than 1,000 replaced ranges, → too_many_edits', () => {
    const updates = Array.from({ length: 51 }, (_, i) => ({ old_str: `x${i}`, new_str: 'y' }));
    expect(planMarkdownEdit(doc(), { mode: 'update', updates })).toEqual({ ok: false, code: 'too_many_edits', params: { max: '50' } });
    const many = Array.from({ length: 1001 }, (_, i) => para(`b${i}`, t('kelime')));
    expect(planMarkdownEdit(many, { mode: 'update', updates: [{ old_str: 'kelime', new_str: 'söz', replace_all: true }] })).toEqual({ ok: false, code: 'too_many_edits', params: { max: '1000' } });
    expect(okPlan(planMarkdownEdit(many.slice(0, 1000), { mode: 'update', updates: [{ old_str: 'kelime', new_str: 'söz', replace_all: true }] })).ops).toHaveLength(1000);
  });

  it('the placeholder syntax reads back as HIDDEN_REF and is never a real id', () => {
    const blocks = markdownToBlocks('<page-link hidden>x</page-link>\n<database hidden/>\n<image hidden/>\na <hidden-page>b</hidden-page>', newId);
    expect(blocks.map((b) => b.props.pageId ?? b.props.databaseId ?? b.props.url ?? (b.content as InlineContent[])[1])).toEqual([HIDDEN_REF, HIDDEN_REF, HIDDEN_REF, mention(HIDDEN_REF, 'b')]);
  });
});

describe('applyBlockEdits on the Yjs document', () => {
  /** Every Y.XmlText of a body's paragraphs, in order. */
  function texts(d: Y.Doc): Y.XmlText[] {
    const out: Y.XmlText[] = [];
    const walk = (el: Y.XmlElement | Y.XmlFragment) => {
      for (const c of el.toArray()) {
        if (c instanceof Y.XmlText) out.push(c);
        else if (c instanceof Y.XmlElement) walk(c);
      }
    };
    walk(d.getXmlFragment(FRAGMENT));
    return out;
  }

  function apply(blocks: Block[], ops: BlockEditOp[]): Y.Doc {
    const d = new Y.Doc();
    writeBlocks(d, blocks, 'replace');
    applyBlockEdits(d, ops, { uid: 'test' });
    expect(readBlocks(d)).toEqual(stripRefTitles(applyEditOps(blocks, ops)));
    return d;
  }

  it('a splice keeps the block id and a comment mark outside the range; one overlapping the range ends at its edge', () => {
    const d = new Y.Doc();
    writeBlocks(d, [para('p', t('Birinci paragraf metni'))], 'replace');
    const [text] = texts(d);
    const outside = commentMarkKey('t-outside');
    const overlap = commentMarkKey('t-overlap');
    text!.format(0, 7, { [outside]: COMMENT_MARK_ATTRS('t-outside') }); // "Birinci"
    text!.format(14, 8, { [overlap]: COMMENT_MARK_ATTRS('t-overlap') }); // "af metni"
    const r = okPlan(planMarkdownEdit(readBlocks(d), { mode: 'update', updates: [{ old_str: 'paragraf', new_str: 'bölüm' }] }));
    applyBlockEdits(d, r.ops);
    expect(readBlocks(d)).toEqual([para('p', t('Birinci bölüm metni'))]);
    expect(texts(d)[0]!.toDelta()).toEqual([
      { insert: 'Birinci', attributes: { [outside]: COMMENT_MARK_ATTRS('t-outside') } },
      { insert: ' bölüm' },
      { insert: ' metni', attributes: { [overlap]: COMMENT_MARK_ATTRS('t-overlap') } },
    ]);
  });

  it('inline nodes: a mention inserted inside a text splits it; one removed joins the texts around it', () => {
    const blocks = [para('p', t('önce '), mention(SEEN, 'Açık'), t(' sonra'))];
    apply(blocks, [{ op: 'splice', id: 'p', from: 5, to: 6, inline: [t('yok')] }]);
    const d = apply(blocks, [{ op: 'splice', id: 'p', from: 2, to: 2, inline: [mention(SEEN, 'Yeni')] }]);
    expect(texts(d).map((x) => x.toString())).toEqual(['ön', 'ce ', ' sonra']);
    const joined = apply(blocks, [{ op: 'splice', id: 'p', from: 5, to: 6, inline: [] }]);
    expect(texts(joined).map((x) => x.toString())).toEqual(['önce  sonra']);
  });

  it('insert ops never touch existing blocks; an unknown block throws before anything is written', () => {
    const blocks = doc();
    const d = apply(blocks, [{ op: 'insert', after: 'h2', blocks: [para('x', t('yeni'))] }, { op: 'insert', after: null, blocks: [para('y', t('ilk'))] }]);
    expect(ids(readBlocks(d))).toEqual(['y', 'h1', 'p1', 'h2', 'x', 'p2']);
    const before = Y.encodeStateAsUpdate(d);
    expect(() => applyBlockEdits(d, [{ op: 'insert', after: 'x', blocks: [para('z', t('z'))] }, { op: 'splice', id: 'nope', from: 0, to: 0, inline: [] }])).toThrow();
    expect(Y.encodeStateAsUpdate(d)).toEqual(before);
  });

  it('bold, links and code blocks round-trip through a splice', () => {
    const link = { type: 'link', href: 'https://example.test', content: [t('bağ', { italic: true })] } as InlineContent;
    apply([para('p', t('a'), t('kalın', { bold: true }), link)], [{ op: 'splice', id: 'p', from: 2, to: 5, inline: [t('X', { bold: true }), t('y')] }]);
    apply([{ id: 'k', type: 'codeBlock', props: { language: 'text', wrap: false, caption: '' }, content: [t('a\nb')], children: [] }], [{ op: 'splice', id: 'k', from: 1, to: 2, inline: [t('\n\n')] }]);
  });
});
