import { describe, expect, it } from 'vitest';
import { blocksToSearchText, blocksToText, type Block, type InlineContent } from '../src/blocks';

const text = (t: string): InlineContent => ({ type: 'text', text: t, styles: {} });
const mention = (kind: 'user' | 'page' | 'date', label: string, date = ''): InlineContent => ({
  type: 'mention',
  props: { kind, id: kind === 'date' ? '' : crypto.randomUUID(), date, label },
  content: undefined,
});
const block = (type: Block['type'], props: Block['props'] = {}, content?: Block['content'], children: Block[] = []): Block => ({
  id: crypto.randomUUID(),
  type,
  props,
  ...(content ? { content } : {}),
  children,
});

describe('blocksToSearchText', () => {
  it('blocksToSearchText leaves out page mention, pageLink, subpage and database labels', () => {
    const blocks = [
      block('paragraph', {}, [text('Önce '), mention('page', 'Maaş planı'), text(' sonra')]),
      block('pageLink', { pageId: crypto.randomUUID(), label: 'Gizli bağlantı' }),
      block('subpage', { pageId: crypto.randomUUID(), label: 'Gizli alt sayfa' }),
      block('database', { databaseId: crypto.randomUUID(), linkId: '' }),
      block('paragraph', {}, [{ type: 'link', href: 'https://ornek.test', content: [{ type: 'text', text: 'bağlantı metni', styles: {} }] }]),
    ];
    const out = blocksToSearchText(blocks);
    expect(out).toBe('Önce  sonra\nbağlantı metni');
    for (const hidden of ['Maaş planı', 'Gizli bağlantı', 'Gizli alt sayfa']) expect(out).not.toContain(hidden);
    // blocksToText (the history diff's) still shows them.
    expect(blocksToText(blocks)).toContain('Gizli alt sayfa');
  });

  it('blocksToSearchText keeps user mention names and the rest of blocksToText', () => {
    const blocks = [
      block('heading', { level: 1 }, [text('Toplantı '), mention('user', 'Ayşe Yılmaz'), text(' '), mention('date', '', '2026-12-01')]),
      block('table', {}, {
        type: 'tableContent',
        columnWidths: [null, null],
        rows: [{ cells: ['a1', 'b1'].map((t) => ({ type: 'tableCell' as const, props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [text(t)] })) }],
      }),
      block('bookmark', { url: 'https://ornek.test', title: 'Yer imi', description: 'açıklama' }),
      block('image', { caption: 'Resim yazısı', name: 'foto.png' }),
      block('equation', { latex: 'x^2' }),
      block('toggleListItem', {}, [text('Üst')], [block('paragraph', {}, [text('Alt satır')])]),
    ];
    expect(blocksToSearchText(blocks)).toBe(blocksToText(blocks));
    expect(blocksToSearchText(blocks)).toContain('Ayşe Yılmaz');
    expect(blocksToSearchText(blocks)).toContain('2026-12-01');
  });
});
