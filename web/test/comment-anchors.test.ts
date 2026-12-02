// @vitest-environment node
// Where a comment on a block goes (Plan 6 Task 4, F42): from the editor's own schema, so a block
// type added later anchors by its spec, not by a list. Task 11's button anchors as a block; the
// blocks of a button's template are not blocks of the page (they live in the button's `blocks`
// prop and its nested editor), so they take no comment at all.
import { describe, expect, it } from 'vitest';
import { bodyCommentTarget, commentAnchorFor, reactToText } from '../src/comments/anchors';
import { vi } from 'vitest';
import { editorSchema } from '../src/editor/schema';

const specs = editorSchema.blockSchema as unknown as Record<string, { content: string }>;
const text = (t: string) => [{ type: 'text', text: t, styles: {} }];

describe('comment anchors (F42)', () => {
  it('image, database, subpage, pageLink, toc and breadcrumb anchor as block; paragraph and table as text', () => {
    for (const type of ['image', 'database', 'subpage', 'pageLink', 'toc', 'breadcrumb']) expect(commentAnchorFor(type, specs), type).toBe('block');
    for (const type of ['paragraph', 'table']) expect(commentAnchorFor(type, specs), type).toBe('text');
  });

  it('button anchors as block', () => {
    expect(specs.button).toBeDefined();
    expect(commentAnchorFor('button', specs)).toBe('block');
  });

  it('follows the schema: every block without inline content anchors as block, every text block as text', () => {
    for (const type of ['file', 'video', 'audio', 'pdf', 'bookmark', 'equation', 'mermaid', 'divider']) {
      expect(specs[type], type).toBeDefined();
      expect(commentAnchorFor(type, specs), type).toBe('block');
    }
    for (const type of ['heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem', 'quote', 'callout']) {
      expect(commentAnchorFor(type, specs), type).toBe('text');
    }
    // The code block's content is plain text, not inline content: the block menu comments on the block.
    expect(commentAnchorFor('codeBlock', specs)).toBe('block');
    // Every declared type answers one of the two.
    for (const type of Object.keys(specs)) expect(['text', 'block']).toContain(commentAnchorFor(type, specs));
  });

  it('a block inside a button template takes no comment; the button itself takes a block comment', () => {
    const template = [{ id: 'tpl-heading', type: 'heading', props: { level: 2 }, content: text('Gündem'), children: [] }];
    const doc = [
      { id: 'p1', type: 'paragraph', content: text('Toplantı notları'), children: [] },
      { id: 'btn', type: 'button', props: { name: 'Toplantı notu', blocks: JSON.stringify(template) }, children: [] },
    ];
    expect(bodyCommentTarget(doc, specs, 'tpl-heading')).toBeNull();
    expect(bodyCommentTarget(doc, specs, 'btn')).toBe('block');
    expect(bodyCommentTarget(doc, specs, 'p1')).toBe('text');
  });

  it('a nested block is found; an empty text block and a table take a block comment; a missing block none', () => {
    const doc = [
      { id: 'list', type: 'bulletListItem', content: text('Madde'), children: [{ id: 'child', type: 'paragraph', content: text('Alt satır'), children: [] }] },
      { id: 'empty', type: 'paragraph', content: [], children: [] },
      { id: 'table', type: 'table', content: { type: 'tableContent', rows: [] }, children: [] },
    ];
    expect(bodyCommentTarget(doc, specs, 'child')).toBe('text');
    expect(bodyCommentTarget(doc, specs, 'empty')).toBe('block');
    // The room places text comments only in a block's own inline content, not in table cells.
    expect(bodyCommentTarget(doc, specs, 'table')).toBe('block');
    expect(bodyCommentTarget(doc, specs, 'gone')).toBeNull();
  });

  it('"Tepki ekle" on exactly the text of a reaction joins it, and takes the reader\'s own same reaction back (N6)', async () => {
    const me = 'b1d7c3a2-4f56-4e78-9a01-23456789abcd';
    const thread = { id: 't1', resolved: false, metadata: { anchor: 'text', reaction_only: true }, comments: [{ id: 'c1', reactions: [{ emoji: '👍', userIds: [me] }] }] };
    const mine = (emoji: string) => thread.comments[0]!.reactions.some((r) => r.emoji === emoji && r.userIds.includes(me));
    const store = {
      auth: { canAddReaction: (_c: never, e?: string) => !mine(e!), canDeleteReaction: (_c: never, e?: string) => mine(e!) },
      getThreads: () => new Map([['t1', thread]]),
      createThread: vi.fn(),
      addThreadToDocument: vi.fn(),
      addReaction: vi.fn(async () => undefined),
      deleteReaction: vi.fn(async () => undefined),
    };
    const editor = { getExtension: () => ({ store: { state: { threadPositions: new Map([['t1', { from: 3, to: 9 }]]) } }, threadStore: store }) } as never;
    await reactToText(editor, { anchor: 9, head: 3 }, '👍');
    expect(store.deleteReaction).toHaveBeenCalledWith({ threadId: 't1', commentId: 'c1', emoji: '👍' });
    await reactToText(editor, { anchor: 3, head: 9 }, '🎉');
    expect(store.addReaction).toHaveBeenCalledWith({ threadId: 't1', commentId: 'c1', emoji: '🎉' });
    expect(store.createThread).not.toHaveBeenCalled();
    // Other text: a new reaction thread.
    store.createThread.mockResolvedValue({ id: 't2' } as never);
    await reactToText(editor, { anchor: 3, head: 5 }, '👍');
    expect(store.createThread).toHaveBeenCalledTimes(1);
  });
});
