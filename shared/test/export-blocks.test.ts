import { describe, expect, it } from 'vitest';
import { blocksToMarkdown, type Block, type InlineContent } from '../src/blocks';
import { exportBlocks, type ExportCtx } from '../src/io';

const ORIGIN = 'https://ernation.test';
const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const SUB = '11111111-1111-4111-8111-111111111111';
const OUT = '22222222-2222-4222-8222-222222222222';
const HIDDEN = '33333333-3333-4333-8333-333333333333';
const DB = '44444444-4444-4444-8444-444444444444';
const para = (id: string, content: InlineContent[], children: Block[] = []): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content, children });
const text = (t: string): InlineContent => ({ type: 'text', text: t, styles: {} });
const mention = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
const subpage = (pageId: string, label: string): Block => ({ id: `s-${pageId}`, type: 'subpage', props: { pageId, label }, children: [] });
const pageLink = (pageId: string, label: string): Block => ({ id: `l-${pageId}`, type: 'pageLink', props: { pageId, label }, children: [] });
const database = (databaseId: string, linkId = ''): Block => ({ id: `d-${databaseId}`, type: 'database', props: { databaseId, linkId }, children: [] });
const image = (url: string): Block => ({
  id: 'img',
  type: 'image',
  props: { backgroundColor: 'default', url, name: 'foto.png', caption: '', textAlignment: 'left', showPreview: true, previewWidth: 0, alt: '', link: '' },
  children: [],
});

const ctx = (over: Partial<ExportCtx> = {}): ExportCtx => ({
  origin: ORIGIN,
  visible: (id) => id !== HIDDEN,
  pagePath: (id) => (id === SUB ? 'Alt sayfa/Alt sayfa.md' : null),
  databasePath: (id) => (id === DB ? 'Görevler.csv' : null),
  filePath: (url) => (url === '/api/files/p/f1' ? 'Sayfa/foto.png' : null),
  inaccessible: 'Erişilemeyen sayfa',
  ...over,
});

const linksOf = (blocks: Block[]): { href: string; text: string }[] =>
  blocks.flatMap((b) => [
    ...(Array.isArray(b.content) ? b.content.flatMap((i) => (i.type === 'link' ? [{ href: i.href, text: i.content.map((c) => c.text).join('') }] : [])) : []),
    ...linksOf(b.children),
  ]);

describe('exportBlocks', () => {
  it('a subpage becomes a link to "Alt sayfa/Alt sayfa.md"', () => {
    const out = exportBlocks([subpage(SUB, 'Alt sayfa')], ctx());
    expect(out[0]!.type).toBe('paragraph');
    expect(linksOf(out)).toEqual([{ href: 'Alt%20sayfa/Alt%20sayfa.md', text: 'Alt sayfa' }]);
    expect(blocksToMarkdown(out)).toBe('[Alt sayfa](Alt%20sayfa/Alt%20sayfa.md)');
    // Not in the export: the page's address.
    const outside = exportBlocks([subpage(OUT, 'Dışarıda')], ctx());
    expect(linksOf(outside)).toEqual([{ href: `${ORIGIN}/p/${OUT}`, text: 'Dışarıda' }]);
  });

  it('an image under /api/files/ becomes "Sayfa/foto.png" when files are included, else an absolute URL', () => {
    expect(exportBlocks([image('/api/files/p/f1')], ctx())[0]!.props.url).toBe('Sayfa/foto.png');
    expect(exportBlocks([image('/api/files/p/f2')], ctx())[0]!.props.url).toBe(`${ORIGIN}/api/files/p/f2`);
    // An outside address stays as it is.
    expect(exportBlocks([image('https://example.test/x.png')], ctx())[0]!.props.url).toBe('https://example.test/x.png');
    expect(blocksToMarkdown(exportBlocks([image('/api/files/p/f1')], ctx()))).toContain('src="Sayfa/foto.png"');
  });

  it('a mention of a visible page outside the export becomes <origin>/p/<id>', () => {
    const out = exportBlocks([para('a', [text('Bkz. '), mention(OUT, 'Plan'), text(' ve '), mention(SUB, 'Alt sayfa')])], ctx());
    expect(linksOf(out)).toEqual([
      { href: `${ORIGIN}/p/${OUT}`, text: 'Plan' },
      { href: 'Alt%20sayfa/Alt%20sayfa.md', text: 'Alt sayfa' },
    ]);
    expect(blocksToMarkdown(out)).not.toContain('mention-page');
  });

  it('a mention, a page-link and a subpage the reader cannot see become "Erişilemeyen sayfa" with no link and no label', () => {
    const blocks = [
      para('a', [text('Gizli: '), mention(HIDDEN, 'Maaşlar 2026')], [subpage(HIDDEN, 'Maaşlar 2026')]),
      pageLink(HIDDEN, 'Maaşlar 2026'),
      database(HIDDEN),
      { id: 'btn', type: 'button', props: { name: 'Ekle', icon: '', position: 'below', blocks: JSON.stringify([para('t', [mention(HIDDEN, 'Maaşlar 2026')])]) }, children: [] } as Block,
    ];
    const out = exportBlocks(blocks, ctx());
    const md = blocksToMarkdown(out);
    expect(md).not.toContain('Maaşlar');
    expect(md).not.toContain(HIDDEN);
    expect(linksOf(out)).toEqual([]);
    expect(md.match(/Erişilemeyen sayfa/g)).toHaveLength(5);
  });

  it('a database block becomes a link to DB.csv when included, else <origin>/p/<id>; no <database> tag remains', () => {
    const OTHER = '55555555-5555-4555-8555-555555555555';
    const out = exportBlocks([database(DB), database(OTHER, '66666666-6666-4666-8666-666666666666')], ctx());
    expect(linksOf(out)).toEqual([
      { href: 'Görevler.csv', text: 'Görevler' },
      { href: `${ORIGIN}/p/${OTHER}`, text: `${ORIGIN}/p/${OTHER}` },
    ]);
    expect(blocksToMarkdown(out)).not.toContain('<database');
  });

  it('a button keeps its fence, with its template rewritten like the page', () => {
    const tpl = [para('t', [mention(SUB, 'Alt sayfa')]), image('/api/files/p/f1')];
    const out = exportBlocks([{ id: 'btn', type: 'button', props: { name: 'Ekle', icon: '', position: 'below', blocks: JSON.stringify(tpl) }, children: [] }], ctx());
    const md = blocksToMarkdown(out);
    expect(md).toContain('```ernation-button name="Ekle"');
    expect(md).toContain('[Alt sayfa](Alt%20sayfa/Alt%20sayfa.md)');
    expect(md).toContain('src="Sayfa/foto.png"');
  });
});
