import { describe, expect, it } from 'vitest';
import { blockRefs, type Block, type InlineContent } from '../src/blocks';

// Body references (Plan 6 Task 6): what makes a backlink and what notifies a mention.

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const P4 = '44444444-4444-4444-8444-444444444444';
const P5 = '55555555-5555-4555-8555-555555555555';
const SELF = '66666666-6666-4666-8666-666666666666';
const IMG = '77777777-7777-4777-8777-777777777777';
const SUB = '88888888-8888-4888-8888-888888888888';
const DB = '99999999-9999-4999-8999-999999999999';
const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const text = (t: string): InlineContent => ({ type: 'text', text: t, styles: {} });
const pageMention = (id: string, label = 'Gizli başlık'): InlineContent => ({ type: 'mention', props: { kind: 'page', id, label, date: '' }, content: undefined });
const userMention = (id: string, label = 'Üye'): InlineContent => ({ type: 'mention', props: { kind: 'user', id, label, date: '' }, content: undefined });
const link = (href: string): InlineContent => ({ type: 'link', href, content: [{ type: 'text', text: 'bağlantı', styles: {} }] });
const para = (id: string, content: InlineContent[], children: Block[] = []): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content, children });
const block = (id: string, type: Block['type'], props: Block['props'], children: Block[] = []): Block => ({ id, type, props, children });

describe('blockRefs', () => {
  it('page mentions, page-link blocks and /p/ links count; subpage blocks, database blocks, image sources and self links do not', () => {
    const blocks: Block[] = [
      para('a', [text('bak '), pageMention(P1), link(`https://ernation.example/p/${P2}`)], [
        block('a1', 'pageLink', { pageId: P3, label: 'Projeler' }),
        para('a2', [link(`/p/${P4}?peek=x`), link(`/p/${SELF}`), pageMention(SELF), link('https://başka.example/q/x'), link(`/p/${P1}`)]),
      ]),
      block('s', 'subpage', { pageId: SUB, label: 'Alt' }),
      block('d', 'database', { databaseId: DB, linkId: '' }),
      block('i', 'image', { url: `/p/${IMG}`, name: '', caption: '', link: `/p/${IMG}` }),
      {
        id: 't', type: 'table', props: { textColor: 'default' }, children: [],
        content: { type: 'tableContent', columnWidths: [null], rows: [{ cells: [{ type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [pageMention(P5)] }] }] },
      },
      // A button's template is not on the page until a click inserts it.
      block('b', 'button', { name: 'Ekle', icon: '', position: 'below', blocks: JSON.stringify([para('x', [pageMention(IMG), userMention(U2)])]) }),
    ];
    expect(blockRefs(blocks, SELF).pages).toEqual([P1, P2, P3, P4, P5]);
    expect(blockRefs(blocks, SELF).users).toEqual([]);
  });

  it('user mentions carry their block id and the block\'s search text cut to 200, without page labels', () => {
    const long = 'x'.repeat(250);
    const blocks: Block[] = [
      para('a', [text('Merhaba '), userMention(U1, 'Ayşe'), text(' bak: '), pageMention(P1, 'Gizli proje')], [
        para('a1', [userMention(U2, 'Can'), userMention(U2, 'Can'), text(long)]),
      ]),
      para('b', [userMention(U1, 'Ayşe')]),
    ];
    const { users } = blockRefs(blocks);
    expect(users.map((u) => [u.block, u.user])).toEqual([['a', U1], ['a1', U2], ['b', U1]]);
    expect(users[0]!.text).toBe('Merhaba Ayşe bak: ');
    expect(users[0]!.text).not.toContain('Gizli');
    expect(Array.from(users[1]!.text)).toHaveLength(200);
    expect(users[1]!.text.startsWith('CanCan')).toBe(true);
    expect(users[2]!.text).toBe('Ayşe');
  });

  it('reads malformed bodies without throwing and caps the lists', () => {
    expect(blockRefs([null, { id: 'q' }, { id: 'r', type: 'paragraph', content: [null, { type: 'mention' }] }] as unknown as Block[])).toEqual({ pages: [], users: [] });
    const many = Array.from({ length: 1200 }, (_, i) => block(`p${i}`, 'pageLink', { pageId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, label: '' }));
    expect(blockRefs(many).pages).toHaveLength(1000);
    const people = Array.from({ length: 600 }, (_, i) => para(`u${i}`, [userMention(U1)]));
    expect(blockRefs(people).users).toHaveLength(500);
  });
});
