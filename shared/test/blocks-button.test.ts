import { describe, expect, it } from 'vitest';
import { buttonTemplate, cloneWithNewIds, MAX_BUTTON_BLOCKS_BYTES, parseBlocks, structureProblem, type Block } from '../src/blocks';

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const para = (id: string, text: string, children: Block[] = []): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content: [{ type: 'text', text, styles: {} }], children });
const button = (template: unknown, props: Record<string, string> = {}): Block => ({
  id: 'btn',
  type: 'button',
  props: { name: 'Toplantı notu', icon: '📝', position: 'below', blocks: typeof template === 'string' ? template : JSON.stringify(template), ...props },
  children: [],
});

describe('button template', () => {
  it('cloneWithNewIds gives every block and nested child a new id and keeps content and props', () => {
    const tpl = [para('a', 'Bir', [para('a1', 'İç', [para('a2', 'Daha iç')])]), para('b', 'İki')];
    let n = 0;
    const copy = cloneWithNewIds(tpl, () => `n${++n}`);
    expect(copy.map((b) => b.id)).toEqual(['n1', 'n4']);
    expect(copy[0]!.children[0]!.id).toBe('n2');
    expect(copy[0]!.children[0]!.children[0]!.id).toBe('n3');
    const ids = (list: Block[]): string[] => list.flatMap((b) => [b.id, ...ids(b.children)]);
    const all = ids(copy);
    expect(new Set(all).size).toBe(4);
    expect(all.some((id) => ['a', 'a1', 'a2', 'b'].includes(id))).toBe(false);
    const strip = (list: Block[]): unknown[] => list.map(({ id: _id, children, ...rest }) => ({ ...rest, children: strip(children) }));
    expect(strip(copy)).toEqual(strip(tpl));
    // A deep copy: changing it leaves the template alone.
    (copy[0]!.content as { text: string }[])[0]!.text = 'değişti';
    expect((tpl[0]!.content as { text: string }[])[0]!.text).toBe('Bir');
  });

  it('buttonTemplate of a bad value is []', () => {
    expect(buttonTemplate(button('{bozuk'))).toEqual([]);
    expect(buttonTemplate(button('{"a":1}'))).toEqual([]);
    expect(buttonTemplate(button([{ id: 'x', type: 'nope', props: {}, children: [] }]))).toEqual([]);
    expect(buttonTemplate({ props: {} })).toEqual([]);
    expect(buttonTemplate(button([para('a', 'Bir')]))).toEqual([para('a', 'Bir')]);
    // A template a client wrote into Yjs with a sub-page, database, column or button gives [] (F13).
    const sub: Block = { id: 's', type: 'subpage', props: { pageId: 'p-1', label: 'Alt' }, children: [] };
    expect(buttonTemplate(button([para('a', 'x', [sub])]))).toEqual([]);
    expect(buttonTemplate(button([button([])]))).toEqual([]);
  });

  it('a button inside a template → invalid_content', () => {
    expect(structureProblem([button([button([])])])).toMatch(/button/);
    expect(structureProblem([button([para('a', 'x', [button([])])])])).toMatch(/button/);
  });

  it('a template with a subpage block → invalid_content', () => {
    const sub: Block = { id: 's', type: 'subpage', props: { pageId: 'p-1', label: 'Alt' }, children: [] };
    expect(structureProblem([button([sub])])).toMatch(/subpage/);
    expect(structureProblem([button([para('a', 'x', [sub])])])).toMatch(/subpage/);
  });

  it('a database block or a column inside a template → invalid_content', () => {
    const db: Block = { id: 'd', type: 'database', props: { databaseId: 'd-1', linkId: 'l-1' }, children: [] };
    expect(structureProblem([button([db])])).toMatch(/database/);
    const col = (id: string): Block => ({ id, type: 'column', props: { width: 1 }, children: [para(`${id}p`, 'x')] });
    const cols: Block = { id: 'cl', type: 'columnList', props: {}, children: [col('c1'), col('c2')] };
    expect(structureProblem([button([cols])])).toMatch(/columnList/);
    expect(structureProblem([button([para('a', 'x')])])).toBeNull();
  });

  it('a template over 262,144 bytes → invalid_content', () => {
    const big = (n: number) => [para('a', 'ş'.repeat(n))];
    // 'ş' is two bytes in UTF-8: the byte count, not the character count, is the limit.
    const over = JSON.stringify(big(131_000));
    expect(new TextEncoder().encode(over).length).toBeGreaterThan(MAX_BUTTON_BLOCKS_BYTES);
    expect(over.length).toBeLessThan(MAX_BUTTON_BLOCKS_BYTES);
    expect(structureProblem([button(over)])).toMatch(/bytes/);
    expect(structureProblem([button(JSON.stringify(big(1000)))])).toBeNull();
    expect(buttonTemplate(button(over))).toEqual([]);
  });

  it('a template, not valid blocks, is refused; a copy of it must fit under the button’s depth', () => {
    expect(structureProblem([button('{bozuk')])).toMatch(/not valid/);
    let deep: Block = para('leaf', 'x');
    for (let i = 0; i < 62; i++) deep = para(`n${i}`, 'x', [deep]);
    expect(structureProblem([button([deep])])).toBeNull(); // 63 levels at the top
    let level: Block = button([deep]);
    for (let i = 0; i < 5; i++) level = para(`w${i}`, 'x', [level]);
    expect(structureProblem([level])).toMatch(/deeper than \d+ levels/);
    // The message names the limit that applied.
    expect(structureProblem([button([deep])], 10)).toMatch(/deeper than 10/);
  });

  it('a button position other than below or above, and a name over 200 characters → invalid_content', () => {
    expect(structureProblem([button([], { position: 'left' })])).toMatch(/position/);
    expect(structureProblem([button([], { position: 'above', name: 'a'.repeat(200) })])).toBeNull();
    expect(structureProblem([button([], { name: 'a'.repeat(201) })])).toMatch(/name/);
  });

  it('parseBlocks keeps a button and fills its defaults', () => {
    const out = parseBlocks([{ type: 'button', props: { name: 'A' } }]);
    expect(out?.[0]?.props).toEqual({ name: 'A', icon: '', position: 'below', blocks: '[]' });
  });
});
