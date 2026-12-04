// @vitest-environment jsdom
// The editor's comment thread store (Plan 6 Task 4): reads from the room's `threads` map, every
// write through the thread routes (Task 3) with ids made here; a refusal is a toast and a
// rejection, so BlockNote's composer keeps its text. The routes are stood in for (`ThreadsApi`).
import { threadToY, THREADS_MAP, type ThreadData } from '@ernation/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';
import { ApiError, type ThreadsApi, type ThreadWire } from '../src/api';
import { commentAuth, ErnThreadStore, makeResolveUsers, pageCommentRole } from '../src/comments/thread-store';
import { messages } from '../src/i18n';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/toast', () => ({ toast }));
const said = vi.hoisted(() => [] as string[]);
vi.mock('../src/comments/feedback', () => ({ announce: (t: string) => void said.push(t), confirmDelete: async () => true }));

const PAGE = '0b7e8f4a-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
const ANA = 'b1d7c3a2-4f56-4e78-9a01-23456789abcd';
const CAN = 'c2e8d4b3-5a67-4f89-8b12-3456789abcde';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const body = (t: string) => [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];

/** A thread as the routes answer it (ISO times). */
function wire(id: string, comments: { id: string; userId: string; name: string; text: string }[]): ThreadWire {
  const at = '2026-12-02T10:00:00.000Z';
  return {
    type: 'thread',
    id,
    createdAt: at,
    updatedAt: at,
    resolved: false,
    metadata: { anchor: 'page' },
    comments: comments.map((c) => ({ type: 'comment', id: c.id, userId: c.userId, createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: c.userId, name: c.name } }, body: body(c.text) })),
  };
}

type Fake = { [K in keyof ThreadsApi]: ReturnType<typeof vi.fn> };
function fakeApi(): Fake {
  const names = ['create', 'addToDocument', 'add', 'edit', 'deleteComment', 'deleteThread', 'resolve', 'unresolve', 'react', 'unreact', 'get'];
  return Object.fromEntries(names.map((n) => [n, vi.fn()])) as Fake;
}
/** The stand-in as the store takes it. */
const routes = (f: Fake) => f as unknown as ThreadsApi;

/** A thread of Ana's in the room's map: her comment, and Can's reply. */
function seeded(): { doc: Y.Doc; threads: Y.Map<unknown>; thread: ThreadData } {
  const doc = new Y.Doc();
  const threads = doc.getMap(THREADS_MAP);
  const at = new Date('2026-12-02T10:00:00Z');
  const comment = (id: string, userId: string, name: string, text: string) => ({ type: 'comment' as const, id, userId, createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: userId, name } }, body: body(text) });
  const thread: ThreadData = {
    type: 'thread',
    id: crypto.randomUUID(),
    createdAt: at,
    updatedAt: at,
    resolved: false,
    metadata: { anchor: 'page' },
    comments: [comment(crypto.randomUUID(), ANA, 'Ana Yılmaz', 'İlk yorum'), comment(crypto.randomUUID(), CAN, 'Can Demir', 'Yanıt')],
  };
  threads.set(thread.id, threadToY(thread));
  return { doc, threads, thread };
}

beforeEach(() => {
  toast.mockReset();
  said.length = 0;
});

describe('ErnThreadStore', () => {
  it("createThread posts the metadata and both ids, and resolves with the server's thread", async () => {
    const request = fakeApi();
    request.create.mockImplementation(async (_page: string, input: { id: string; initialComment: { id: string } }) =>
      wire(input.id, [{ id: input.initialComment.id, userId: ANA, name: 'Ana Yılmaz', text: 'Merhaba' }]),
    );
    const store = new ErnThreadStore(PAGE, new Y.Doc().getMap(THREADS_MAP), commentAuth(ANA, 'comment'), routes(request));
    const thread = await store.createThread({ initialComment: { body: body('Merhaba') }, metadata: { anchor: 'block', block: 'blok-1' } });
    expect(request.create).toHaveBeenCalledTimes(1);
    const [page, input] = request.create.mock.calls[0]!;
    expect(page).toBe(PAGE);
    expect(input).toMatchObject({ metadata: { anchor: 'block', block: 'blok-1' }, initialComment: { body: body('Merhaba') } });
    expect(input.id).toMatch(UUID);
    expect(input.initialComment.id).toMatch(UUID);
    expect(input.id).not.toBe(input.initialComment.id);
    // The server's thread, its times as Dates.
    expect(thread.id).toBe(input.id);
    expect(thread.comments[0]!.id).toBe(input.initialComment.id);
    expect(thread.createdAt).toBeInstanceOf(Date);
    expect(thread.comments[0]!.metadata).toEqual({ author: { id: ANA, name: 'Ana Yılmaz' } });
    // BlockNote's composer gives no metadata: a text thread, placed next by addThreadToDocument.
    await store.createThread({ initialComment: { body: body('Seçili metin') } });
    expect(request.create.mock.calls[1]![1].metadata).toEqual({ anchor: 'text', quote: '' });
    // A text reaction: the creator's reaction goes with it.
    await store.createThread({ initialComment: { body: [] }, metadata: { anchor: 'text', quote: '', reaction_only: true }, reaction: '👍' });
    expect(request.create.mock.calls[2]![1]).toMatchObject({ reaction: '👍', metadata: { reaction_only: true } });
  });

  it('a refused request shows a toast and rejects', async () => {
    const request = fakeApi();
    request.add.mockRejectedValue(new ApiError(409, 'Bir yorum dizisinde en çok 200 yorum olabilir.', 'thread_full', { max: 200 }));
    const { threads, thread } = seeded();
    const store = new ErnThreadStore(PAGE, threads, commentAuth(CAN, 'comment'), routes(request));
    await expect(store.addComment({ threadId: thread.id, comment: { body: body('Bir yanıt daha') } })).rejects.toBeInstanceOf(ApiError);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]![0]).toContain('200');
    // Nothing was written to the map by the store: the room is its only writer.
    expect((threads.get(thread.id) as Y.Map<unknown>).get('comments')).toBeInstanceOf(Y.Array);
    expect(((threads.get(thread.id) as Y.Map<unknown>).get('comments') as Y.Array<unknown>).length).toBe(2);
  });

  it('addThreadToDocument sends the selection as relative-position JSON', async () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment('document-store');
    const paragraph = new Y.XmlElement('paragraph');
    const text = new Y.XmlText('Merhaba dünya');
    paragraph.insert(0, [text]);
    fragment.insert(0, [paragraph]);
    // A stubbed binding: the paragraph's ProseMirror node is its 13 characters plus its two edges.
    const binding = { type: fragment, mapping: new Map<unknown, { nodeSize: number }>([[paragraph, { nodeSize: 15 }]]) };
    const editor = { prosemirrorState: { [(ySyncPluginKey as unknown as { key: string }).key]: { binding } } };
    const request = fakeApi();
    request.addToDocument.mockResolvedValue(wire('t', []));
    const store = new ErnThreadStore(PAGE, doc.getMap(THREADS_MAP), commentAuth(ANA, 'comment'), routes(request));
    const threadId = crypto.randomUUID();
    // "Merhaba" selected backwards: anchor after it, head before it.
    await store.addThreadToDocument({ threadId, selection: { anchor: 8, head: 1 }, editor });
    const [page, id, selection] = request.addToDocument.mock.calls[0]!;
    expect([page, id]).toEqual([PAGE, threadId]);
    expect(selection.prosemirror).toEqual({ anchor: 8, head: 1 });
    // Plain JSON (what the room reads with Y.createRelativePositionFromJSON), at the right characters.
    expect(JSON.parse(JSON.stringify(selection.yjs))).toEqual(selection.yjs);
    const abs = (json: unknown) => Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc)!;
    expect(abs(selection.yjs.anchor).type).toBe(text);
    expect(abs(selection.yjs.anchor).index).toBe(7);
    expect(abs(selection.yjs.head).index).toBe(0);
    // Typing before the selection moves the absolute index, not the relative position.
    text.insert(0, '» ');
    expect(abs(selection.yjs.head).index).toBe(2);
  });

  it("a commenter's auth cannot delete a thread; an editor's can", () => {
    const { thread } = seeded();
    const commenter = commentAuth(CAN, 'comment');
    const editor = commentAuth(CAN, 'edit_content');
    expect(commenter.canDeleteThread(thread)).toBe(false);
    expect(editor.canDeleteThread(thread)).toBe(true);
    expect(commenter.canAddComment(thread) && commenter.canResolveThread(thread) && commenter.canAddReaction(thread.comments[0]!, '👍')).toBe(true);
    // Only the author edits; the author or an editor deletes.
    expect(commenter.canUpdateComment(thread.comments[1]!)).toBe(true);
    expect(commenter.canUpdateComment(thread.comments[0]!)).toBe(false);
    expect(commenter.canDeleteComment(thread.comments[0]!)).toBe(false);
    expect(editor.canDeleteComment(thread.comments[0]!)).toBe(true);
    // A viewer may do nothing; on a template page comments need `edit` (P6-R68).
    const viewer = commentAuth(CAN, 'view');
    expect([viewer.canCreateThread(), viewer.canAddComment(thread), viewer.canAddReaction(thread.comments[0]!), viewer.canResolveThread(thread)]).toEqual([false, false, false, false]);
    expect(commentAuth(CAN, 'edit_content', true).canCreateThread()).toBe(false);
    expect(commentAuth(CAN, 'edit', true).canDeleteThread(thread)).toBe(true);
  });

  it('resolveUsers names an author from comment metadata without calling api.users()', async () => {
    const { threads } = seeded();
    const store = new ErnThreadStore(PAGE, threads, commentAuth(ANA, 'view'), routes(fakeApi()));
    const people = vi.fn(async () => [{ id: 'd4f9e5c4-6b78-4a90-9c23-456789abcdef', name: 'Deniz Kaya', email: 'deniz@ernation.test', role: 'member' as const }]);
    const resolve = makeResolveUsers(() => store.getThreads(), people);
    expect(await resolve([ANA, CAN])).toEqual([
      { id: ANA, username: 'Ana Yılmaz', avatarUrl: '' },
      { id: CAN, username: 'Can Demir', avatarUrl: '' },
    ]);
    expect(people).not.toHaveBeenCalled();
    // Someone with no comment here (a resolver): the people list, once.
    expect((await resolve(['d4f9e5c4-6b78-4a90-9c23-456789abcdef']))[0]!.username).toBe('Deniz Kaya');
    expect(people).toHaveBeenCalledTimes(1);
  });

  it('deleting a comment asks first; the first comment of a thread with replies goes softly and shows "Bu yorum silindi"', async () => {
    const { threads, thread } = seeded();
    const request = fakeApi();
    request.deleteComment.mockResolvedValue(wire(thread.id, []));
    let answer = false;
    const asked: string[] = [];
    const store = new ErnThreadStore(PAGE, threads, commentAuth(ANA, 'edit_content'), routes(request), { confirm: async (q) => (asked.push(q), answer) });
    await store.deleteComment({ threadId: thread.id, commentId: thread.comments[0]!.id });
    expect(asked).toEqual([messages().comments.deleteConfirm]);
    expect(request.deleteComment).not.toHaveBeenCalled();
    answer = true;
    await store.deleteComment({ threadId: thread.id, commentId: thread.comments[0]!.id });
    expect(request.deleteComment).toHaveBeenLastCalledWith(PAGE, thread.id, thread.comments[0]!.id, true);
    await store.deleteComment({ threadId: thread.id, commentId: thread.comments[1]!.id });
    expect(request.deleteComment).toHaveBeenLastCalledWith(PAGE, thread.id, thread.comments[1]!.id, false);
    // The room's soft delete, read back: the comment draws "Bu yorum silindi" and takes no action.
    const first = ((threads.get(thread.id) as Y.Map<unknown>).get('comments') as Y.Array<Y.Map<unknown>>).get(0);
    first.set('deletedAt', Date.now());
    first.set('body', undefined);
    const read = store.getThread(thread.id).comments[0]!;
    expect(JSON.stringify(read.body)).toContain(messages().comments.deleted);
    const auth = commentAuth(ANA, 'edit_content');
    expect([auth.canUpdateComment(read), auth.canDeleteComment(read), auth.canAddReaction(read)]).toEqual([false, false, false]);
  });

  it('a page under a template takes comments only with edit, like the template itself (P6-R68); a trashed page or a database none', () => {
    const page = { kind: 'page', trashed_at: null };
    expect(pageCommentRole({ ...page, level: 'comment' })).toBe('comment');
    expect(pageCommentRole({ ...page, level: 'edit_content' })).toBe('editor');
    for (const flag of [{ template: true }, { under_template: true }]) {
      expect(pageCommentRole({ ...page, ...flag, level: 'comment' })).toBe('view');
      expect(pageCommentRole({ ...page, ...flag, level: 'edit_content' })).toBe('view');
      expect(pageCommentRole({ ...page, ...flag, level: 'edit' })).toBe('editor');
    }
    expect(pageCommentRole({ ...page, level: 'full', trashed_at: 1 })).toBe('view');
    expect(pageCommentRole({ kind: 'database', trashed_at: null, level: 'full' })).toBe('view');
    expect(pageCommentRole({ ...page, level: 'full' }, true)).toBe('view');
  });

  it('"Diziyi sil" asks first; a delete that went through says where focus goes', async () => {
    const { threads, thread } = seeded();
    const request = fakeApi();
    request.deleteThread.mockResolvedValue(wire(thread.id, []));
    const answers = [false, true];
    const deleted: unknown[] = [];
    const store = new ErnThreadStore(PAGE, threads, commentAuth(ANA, 'edit_content'), routes(request), {
      confirm: async () => answers.shift()!,
      onDeleted: (...args) => void deleted.push(args),
    });
    await store.deleteThread({ threadId: thread.id });
    expect(request.deleteThread).not.toHaveBeenCalled();
    await store.deleteThread({ threadId: thread.id });
    expect(request.deleteThread).toHaveBeenCalledWith(PAGE, thread.id);
    expect(deleted).toEqual([[thread.id, null, { anchor: 'page' }]]);
  });

  it('a text comment is announced once placed; refused placement is announced instead, and an editor\'s thread goes even before the room\'s broadcast (N2, N3)', async () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment('document-store');
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Merhaba dünya')]);
    fragment.insert(0, [paragraph]);
    const editor = { prosemirrorState: { [(ySyncPluginKey as unknown as { key: string }).key]: { binding: { type: fragment, mapping: new Map([[paragraph, { nodeSize: 15 }]]) } } } };
    const request = fakeApi();
    request.create.mockImplementation(async (_p: string, input: { id: string; initialComment: { id: string } }) => wire(input.id, [{ id: input.initialComment.id, userId: ANA, name: 'Ana', text: 'Not' }]));
    request.addToDocument.mockResolvedValueOnce(wire('t', [])).mockRejectedValueOnce(new ApiError(400, 'x', 'comment_range_invalid'));
    request.deleteThread.mockResolvedValue(wire('t', []));
    // The map never shows the threads here: the room's broadcast has not come.
    const store = new ErnThreadStore(PAGE, doc.getMap(THREADS_MAP), commentAuth(ANA, 'edit_content'), routes(request));
    const placed = await store.createThread({ initialComment: { body: body('Not') } });
    expect(said).toEqual([]);
    await store.addThreadToDocument({ threadId: placed.id, selection: { anchor: 1, head: 8 }, editor });
    expect(said).toEqual([messages().comments.posted]);
    const refused = await store.createThread({ initialComment: { body: body('Not') } });
    await expect(store.addThreadToDocument({ threadId: refused.id, selection: { anchor: 1, head: 8 }, editor })).rejects.toBeInstanceOf(ApiError);
    expect(request.deleteThread).toHaveBeenCalledWith(PAGE, refused.id);
    expect(said).toEqual([messages().comments.posted, messages().comments.notPlaced]);
    // A block comment is announced at once; a commenter's unplaced thread stays (only editors delete threads).
    await store.createThread({ initialComment: { body: body('Blok') }, metadata: { anchor: 'block', block: 'b1' } });
    expect(said.at(-1)).toBe(messages().comments.posted);
    const commenter = new ErnThreadStore(PAGE, doc.getMap(THREADS_MAP), commentAuth(CAN, 'comment'), routes(request));
    request.addToDocument.mockRejectedValueOnce(new ApiError(400, 'x', 'comment_range_invalid'));
    const own = await commenter.createThread({ initialComment: { body: body('Not') } });
    await expect(commenter.addThreadToDocument({ threadId: own.id, selection: { anchor: 1, head: 8 }, editor })).rejects.toBeInstanceOf(ApiError);
    expect(request.deleteThread).not.toHaveBeenCalledWith(PAGE, own.id);
  });
});
