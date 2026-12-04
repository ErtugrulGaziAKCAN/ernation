// @vitest-environment jsdom
// Pins shared/src/comments/ythreads.ts to BlockNote 0.57.0's own Yjs thread shapes: the page room
// writes threads with threadToY and the editor's thread store (YjsThreadStoreBase) reads them, so
// the keys and value types must be BlockNote's; and the room's comment mark must use the
// formatting key y-prosemirror gives BlockNote's comment mark.
import { CommentMark, DefaultThreadStoreAuth } from '@blocknote/core/comments';
import { YjsThreadStore } from '@blocknote/core/yjs';
import { commentMarkKey, threadToY, THREADS_MAP, yToThread, type ThreadData } from '@ernation/shared';
import { Schema } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import { prosemirrorToYXmlFragment } from 'y-prosemirror';
import * as Y from 'yjs';

const ANA = 'b1d7c3a2-4f56-4e78-9a01-23456789abcd';
const CAN = 'c2e8d4b3-5a67-4f89-8b12-3456789abcde';
const body = (t: string) => [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function store(doc: Y.Doc, userId: string) {
  return new YjsThreadStore(userId, doc.getMap(THREADS_MAP), new DefaultThreadStoreAuth(userId, 'editor'));
}

describe('threads in Yjs: BlockNote 0.57.0 golden shapes', () => {
  it('threadToY writes the same keys and values as BlockNote\'s threadToYMap', async () => {
    const theirs = new Y.Doc();
    const created = (await store(theirs, ANA).createThread({
      initialComment: { body: body('İlk yorum'), metadata: { author: { id: ANA, name: 'Ana' } } },
      metadata: { anchor: 'page' },
    })) as ThreadData;
    const ours = new Y.Doc();
    ours.getMap(THREADS_MAP).set(created.id, threadToY(created));
    const a = theirs.getMap<Y.Map<unknown>>(THREADS_MAP).get(created.id)!;
    const b = ours.getMap<Y.Map<unknown>>(THREADS_MAP).get(created.id)!;
    // toStrictEqual: keys BlockNote sets to undefined (resolvedUpdatedAt, resolvedBy) are set here too.
    expect(b.toJSON()).toStrictEqual(a.toJSON());
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
    const [ca, cb] = [a, b].map((m) => (m.get('comments') as Y.Array<Y.Map<unknown>>).get(0));
    expect([...cb!.keys()].sort()).toEqual([...ca!.keys()].sort());
    expect(cb!.get('reactionsByUser')).toBeInstanceOf(Y.Map);
    expect(typeof cb!.get('createdAt')).toBe('number');
  });

  it('yToThread reads a thread that BlockNote\'s YjsThreadStore created, replied to and reacted to', async () => {
    const doc = new Y.Doc();
    const ana = store(doc, ANA);
    const can = store(doc, CAN);
    const t = (await ana.createThread({ initialComment: { body: body('Bakar mısın?'), metadata: { author: { id: ANA, name: 'Ana' } } }, metadata: { anchor: 'text', quote: 'metin' } })) as ThreadData;
    const reply = (await can.addComment({ threadId: t.id, comment: { body: body('Baktım.'), metadata: { author: { id: CAN, name: 'Can' } } } })) as { id: string };
    await ana.addReaction({ threadId: t.id, commentId: reply.id, emoji: '👍' });
    await can.addReaction({ threadId: t.id, commentId: reply.id, emoji: '👍' });
    await can.addReaction({ threadId: t.id, commentId: t.comments[0]!.id, emoji: '🎉' });
    await can.resolveThread({ threadId: t.id });
    await ana.deleteComment({ threadId: t.id, commentId: t.comments[0]!.id, softDelete: true });
    const mine = yToThread(doc.getMap<Y.Map<unknown>>(THREADS_MAP).get(t.id)!);
    expect(json(mine)).toEqual(json(ana.getThread(t.id)));
    expect(mine.comments.map((c) => c.reactions.map((r) => [r.emoji, r.userIds]))).toEqual([[['🎉', [CAN]]], [['👍', [ANA, CAN]]]]);
    expect(mine.comments[0]!.deletedAt).toBeInstanceOf(Date);
    expect(mine.comments[0]!.body).toBeUndefined();
    expect(mine.resolved).toBe(true);
    expect(mine.resolvedBy).toBe(CAN);
  });

  it('commentMarkKey equals y-prosemirror\'s key for the comment mark', () => {
    // A ProseMirror schema whose mark is BlockNote's CommentMark: its name, attributes (in order) and `excludes`.
    const attrs = (CommentMark.config.addAttributes as () => Record<string, { default: unknown }>).call({});
    const schema = new Schema({
      nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} },
      marks: {
        [CommentMark.name]: {
          attrs: Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, { default: v.default }])),
          excludes: CommentMark.config.excludes as string,
        },
      },
    });
    const threadId = 'd3f9e5c4-6b78-4a90-9c23-456789abcdef';
    // Open, and orphaned (a resolved or deleted thread: the room sets it itself, Plan 6 Task 4 I4).
    for (const orphan of [false, true]) {
      const mark = schema.marks[CommentMark.name]!.create({ orphan, threadId });
      const pm = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('yorumlu metin', [mark])])]);
      const frag = new Y.Doc().getXmlFragment('prosemirror');
      prosemirrorToYXmlFragment(pm, frag);
      const text = (frag.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      const [run] = text.toDelta() as { insert: string; attributes: Record<string, unknown> }[];
      expect(Object.keys(run!.attributes)).toEqual([commentMarkKey(threadId, orphan)]);
      expect(run!.attributes[commentMarkKey(threadId, orphan)]).toEqual({ orphan, threadId });
    }
    expect(commentMarkKey(threadId, true)).not.toBe(commentMarkKey(threadId));
  });
});
