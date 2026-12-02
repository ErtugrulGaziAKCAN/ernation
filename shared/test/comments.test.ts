import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  commentMarkKey, COMMENT_MARK_ATTRS, isReactionEmoji, MAX_COMMENT_BODY_BYTES, MAX_COMMENT_CHARS, THREADS_MAP,
  threadToY, validateCommentBody, yToThread, type ThreadData,
} from '../src/comments';

const USER = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const OTHER = '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b';
const PAGE = '9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61';

const para = (...content: unknown[]) => ({ type: 'paragraph', content });
const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const userMention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'user', id, label, date: '' } });

describe('validateCommentBody', () => {
  it('validateCommentBody keeps a user mention and returns its id', () => {
    const r = validateCommentBody([para(text('Merhaba '), userMention(USER, 'Ayşe'), text(', bakar mısın?'))], { allowEmpty: false });
    expect(r).toMatchObject({ ok: true, mentions: [USER], text: 'Merhaba Ayşe, bakar mısın?' });
    if (!r.ok) throw new Error('refused');
    expect(r.blocks).toHaveLength(1);
    expect((r.blocks[0]!.content as { type: string }[])[1]).toMatchObject({ type: 'mention', props: { kind: 'user', id: USER } });
    // The same person twice is one mention; lists, links, styles, images and files are allowed.
    const many = validateCommentBody([
      { type: 'bulletListItem', content: [userMention(USER, 'Ayşe'), { type: 'link', href: 'https://ornek.test', content: [{ type: 'text', text: 'bağ', styles: { bold: true } }] }] },
      { type: 'numberedListItem', content: [userMention(USER, 'Ayşe'), userMention(OTHER, 'Can')] },
      { type: 'image', props: { url: `/api/files/${PAGE}/${USER}`, name: 'resim.png' } },
      { type: 'file', props: { url: 'https://ornek.test/belge.pdf', name: 'belge.pdf' } },
    ], { allowEmpty: false });
    expect(many).toMatchObject({ ok: true, mentions: [USER, OTHER] });
  });

  it('a heading block → invalid_comment; 10,001 characters → comment_too_large {max: 10000}; 16 KB + 1 of JSON → comment_too_large', () => {
    expect(validateCommentBody([{ type: 'heading', content: [text('Başlık')] }], { allowEmpty: false })).toEqual({ ok: false, code: 'invalid_comment' });
    expect(validateCommentBody([para({ type: 'inlineEquation', props: { latex: 'x' } })], { allowEmpty: false })).toEqual({ ok: false, code: 'invalid_comment' });
    expect(validateCommentBody({ not: 'blocks' }, { allowEmpty: false })).toEqual({ ok: false, code: 'invalid_comment' });
    expect(validateCommentBody([{ type: 'image', props: { url: 'javascript:alert(1)' } }], { allowEmpty: false })).toEqual({ ok: false, code: 'invalid_comment' });
    expect(MAX_COMMENT_CHARS).toBe(10_000);
    expect(validateCommentBody([para(text('a'.repeat(10_000)))], { allowEmpty: false }).ok).toBe(true);
    expect(validateCommentBody([para(text('a'.repeat(10_001)))], { allowEmpty: false })).toEqual({ ok: false, code: 'comment_too_large', params: { max: 10_000 } });
    // A body whose JSON is exactly the cap passes; one byte more is refused before it is read.
    const sized = (bytes: number) => {
      const base = [{ type: 'paragraph', content: [{ type: 'text', text: '', styles: {} }] }];
      const pad = bytes - new TextEncoder().encode(JSON.stringify(base)).byteLength;
      return [{ type: 'paragraph', content: [{ type: 'text', text: '', styles: {}, x: 'b'.repeat(pad - ',"x":""'.length) }] }];
    };
    expect(MAX_COMMENT_BODY_BYTES).toBe(16_384);
    expect(new TextEncoder().encode(JSON.stringify(sized(16_384))).byteLength).toBe(16_384);
    expect(validateCommentBody(sized(16_384), { allowEmpty: true }).ok).toBe(true);
    expect(validateCommentBody(sized(16_385), { allowEmpty: true })).toMatchObject({ ok: false, code: 'comment_too_large' });
    // Small as sent, large as stored: bare paragraphs gain ids, default props and children.
    const bare = Array.from({ length: 600 }, () => ({ type: 'paragraph' }));
    expect(new TextEncoder().encode(JSON.stringify(bare)).byteLength).toBeLessThan(16_384);
    expect(validateCommentBody(bare, { allowEmpty: true })).toMatchObject({ ok: false, code: 'comment_too_large' });
  });

  it('an empty body passes only with allowEmpty', () => {
    for (const empty of [[], [para()], [para(text(''))], [para(text('   '))]]) {
      expect(validateCommentBody(empty, { allowEmpty: false })).toEqual({ ok: false, code: 'invalid_comment' });
      expect(validateCommentBody(empty, { allowEmpty: true })).toMatchObject({ ok: true, text: expect.any(String), mentions: [] });
    }
    // An image alone is not empty.
    expect(validateCommentBody([{ type: 'image', props: { url: 'https://ornek.test/a.png' } }], { allowEmpty: false }).ok).toBe(true);
  });

  it('the returned text leaves out a page mention\'s label', () => {
    const r = validateCommentBody([para(text('Bkz. '), { type: 'mention', props: { kind: 'page', id: PAGE, label: 'Gizli plan', date: '' } }, text(' sayfası'))], { allowEmpty: false });
    expect(r).toMatchObject({ ok: true, text: 'Bkz.  sayfası', mentions: [] });
  });
});

describe('reactions', () => {
  it('a reaction emoji is one grapheme of at most 16 UTF-16 units', () => {
    for (const ok of ['👍', '❤️', '👩🏽‍💻', '🇹🇷']) expect(isReactionEmoji(ok)).toBe(true);
    for (const bad of ['', '👍👍', 'ab', 'a', ' ', '👍 ', 42, null]) expect(isReactionEmoji(bad)).toBe(false);
  });
});

describe('threads in Yjs', () => {
  it('threadToY then yToThread round-trips a thread with 2 comments and 2 reactions', () => {
    const t0 = new Date(1_765_000_000_000);
    const t1 = new Date(1_765_000_060_000);
    const thread: ThreadData = {
      type: 'thread',
      id: 'a2c4e6f8-1111-4222-8333-944455566677',
      createdAt: t0,
      updatedAt: t1,
      resolved: true,
      resolvedUpdatedAt: t1,
      resolvedBy: OTHER,
      metadata: { anchor: 'text', quote: 'seçilen metin' },
      comments: [
        {
          type: 'comment', id: 'c1', userId: USER, createdAt: t0, updatedAt: t0,
          reactions: [{ emoji: '👍', createdAt: t0, userIds: [USER, OTHER] }, { emoji: '🎉', createdAt: t1, userIds: [OTHER] }],
          metadata: { author: { id: USER, name: 'Ayşe' } }, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'İlk', styles: {} }] }],
        },
        {
          type: 'comment', id: 'c2', userId: OTHER, createdAt: t1, updatedAt: t1, deletedAt: t1, body: undefined,
          reactions: [], metadata: { author: { id: OTHER, name: 'Can' } },
        },
      ],
    };
    const doc = new Y.Doc();
    doc.getMap(THREADS_MAP).set(thread.id, threadToY(thread));
    const back = yToThread(doc.getMap<Y.Map<unknown>>(THREADS_MAP).get(thread.id)!);
    expect(back).toEqual(thread);
    // Times are stored as ms numbers; reactions by user under `${userId}-${emoji}`.
    const y = doc.getMap<Y.Map<unknown>>(THREADS_MAP).get(thread.id)!;
    expect(y.get('createdAt')).toBe(t0.getTime());
    const first = (y.get('comments') as Y.Array<Y.Map<unknown>>).get(0);
    expect([...(first.get('reactionsByUser') as Y.Map<unknown>).keys()].sort()).toEqual([`${OTHER}-👍`, `${OTHER}-🎉`, `${USER}-👍`].sort());
  });

  it('commentMarkKey is the comment mark\'s hashed name', () => {
    expect(COMMENT_MARK_ATTRS('t1')).toEqual({ orphan: false, threadId: 't1' });
    expect(commentMarkKey('t1')).toMatch(/^comment--[a-zA-Z0-9+/=]{8}$/);
    expect(commentMarkKey('t1')).not.toBe(commentMarkKey('t2'));
  });
});
