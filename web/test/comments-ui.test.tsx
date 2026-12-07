// @vitest-environment jsdom
import './jsdom-editor-env';
import { act, createElement, Fragment, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The comments UI outside the text (Plan 6 Task 5, review round 2) with BlockNote's hooks stood in
// for by a small store: the panel on a keystroke (finding 2), the composers before the room has
// synced (finding 7), a property whose type changes (finding 8).

type Thread = { id: string; type: 'thread'; createdAt: Date; updatedAt: Date; resolved: boolean; metadata: Record<string, unknown>; comments: { id: string; userId: string; metadata: { author: { id: string; name: string } } }[] };
const fake = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    threads: new Map<string, unknown>(),
    threadPositions: new Map<string, { from: number; to: number }>(),
    selectedThreadId: undefined as string | undefined,
    canCreate: true,
  };
  return {
    state,
    listeners,
    emit: () => listeners.forEach((l) => l()),
    renders: { thread: 0 },
  };
});

vi.mock('@blocknote/core/comments', async (original) => ({ ...(await original<object>()), CommentEditorSubmitExtension: () => ({}) }));
vi.mock('@blocknote/react', async (original) => {
  const React = await import('react');
  const subscribe = (l: () => void) => (fake.listeners.add(l), () => void fake.listeners.delete(l));
  const ext = {
    store: { get state() { return fake.state; } },
    threadStore: { auth: { canCreateThread: () => fake.state.canCreate }, getThreads: () => fake.state.threads, subscribe, createThread: async () => ({ id: 'new' }) },
    selectThread: (id: string | undefined) => {
      fake.state.selectedThreadId = id;
      fake.emit();
    },
    submitOnEnter: true,
  };
  return {
    ...(await original<object>()),
    useExtension: () => ext,
    useThreads: () => React.useSyncExternalStore(subscribe, () => fake.state.threads),
    useExtensionState: (_e: unknown, o: { selector: (s: typeof fake.state) => unknown }) => React.useSyncExternalStore(subscribe, () => o.selector(fake.state)),
    useDictionary: () => ({ placeholders: {} }),
    useCreateBlockNote: () => ({ isEmpty: true }),
    FloatingComposer: () => React.createElement('div', { className: 'composer' }),
  };
});
vi.mock('../src/comments/CommentThread', async () => {
  const React = await import('react');
  return {
    CommentThread: (p: { thread: { id: string } }) => {
      fake.renders.thread++;
      return React.createElement('div', { 'data-testid': 'comment-thread', 'data-thread-id': p.thread.id });
    },
  };
});
vi.mock('../src/comments/BlockComments', () => ({
  InEditorUi: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  blockLabel: (_m: unknown, type: string) => type,
  blockContentOf: () => null,
}));

const { CommentsPanel } = await import('../src/comments/CommentsPanel');
const { PageDiscussion } = await import('../src/comments/PageDiscussion');
const { PropertyComments } = await import('../src/comments/PropertyComments');
const { commentPage, setCommentable, setComposing, setPropertySlot } = await import('../src/comments/comment-state');
const { PropertyCommentSlot } = await import('../src/database/RowProperties');

const at = new Date(1);
const thread = (id: string, metadata: Record<string, unknown>): Thread => ({
  id, type: 'thread', createdAt: at, updatedAt: at, resolved: false, metadata,
  comments: [{ id: `${id}-c`, userId: 'u-1', metadata: { author: { id: 'u-1', name: 'Sahip' } } }],
});

let frames: FrameRequestCallback[] = [];
const flushFrames = () =>
  act(() => {
    const now = frames;
    frames = [];
    now.forEach((f) => f(0));
  });
beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (frames.push(f), frames.length));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  fake.renders.thread = 0;
  fake.state.selectedThreadId = undefined;
  fake.state.canCreate = true;
});
afterEach(() => vi.unstubAllGlobals());

describe('the comments panel on a keystroke (finding 2)', () => {
  it('walks no document and redraws no thread card when the text changes', () => {
    const body = document.createElement('div');
    body.innerHTML = '<div class="bn-block" data-id="b-1"><div class="bn-block-content" data-content-type="image"></div></div>';
    const host = document.createElement('div');
    document.body.append(body, host);
    const walk = vi.fn();
    const changes = new Set<() => void>();
    const editor = {
      prosemirrorView: { state: { doc: { descendants: walk } }, posAtDOM: () => 40, domAtPos: () => ({ node: body }) },
      onChange: (cb: () => void) => (changes.add(cb), () => void changes.delete(cb)),
    };
    fake.state.threads = new Map<string, unknown>([
      ['t-text', thread('t-text', { anchor: 'text', quote: 'ilk' })],
      ['t-block', thread('t-block', { anchor: 'block', block: 'b-1' })],
      ['t-page', thread('t-page', { anchor: 'page' })],
    ]);
    fake.state.threadPositions = new Map([['t-text', { from: 3, to: 6 }]]);
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(CommentsPanel, { pageId: 'p-1', editor: editor as never, body, host, onClose: () => undefined })));
    flushFrames();
    expect(host.querySelectorAll('[data-testid="comments-panel-thread"]')).toHaveLength(3);
    const drawn = fake.renders.thread;
    walk.mockClear();
    // Ten keystrokes: the editor changes, and the text thread's position moves (a new map each time, as BlockNote's).
    for (let i = 0; i < 10; i++) {
      act(() => {
        changes.forEach((c) => c());
        fake.state.threadPositions = new Map([['t-text', { from: 4 + i, to: 7 + i }]]);
        fake.emit();
      });
      flushFrames();
    }
    expect(walk).not.toHaveBeenCalled();
    expect(fake.renders.thread).toBe(drawn);
    act(() => root.unmount());
    body.remove();
    host.remove();
  });
});

describe('the composers before the room has synced (finding 7)', () => {
  it('the page discussion offers its composer only once the reader may comment there', () => {
    fake.state.threads = new Map();
    const slot = document.createElement('div');
    document.body.append(slot);
    setCommentable('p-2', false); // the editor's right, not yet synced
    setComposing('p-2', true);
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(PageDiscussion, { pageId: 'p-2', slot, hidden: false })));
    expect(slot.querySelector('[data-testid="page-discussion-composer"]')).toBeNull();
    act(() => setCommentable('p-2', true));
    expect(slot.querySelector('[data-testid="page-discussion-composer"]')).not.toBeNull();
    act(() => root.unmount());
    slot.remove();
    setComposing('p-2', false);
    setCommentable('p-2', false);
  });

  it('a property offers its comment button only once the reader may comment there', () => {
    fake.state.threads = new Map();
    const el = document.createElement('span');
    document.body.append(el);
    setPropertySlot('p-3', 'durum', { el, hasValue: true });
    setCommentable('p-3', false);
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(PropertyComments, { pageId: 'p-3' })));
    expect(el.querySelector('[data-testid="property-comment-button"]')).toBeNull();
    act(() => setCommentable('p-3', true));
    expect(el.querySelector('[data-testid="property-comment-button"]')).not.toBeNull();
    act(() => root.unmount());
    el.remove();
    setPropertySlot('p-3', 'durum', null);
  });
});

describe('a property whose type changes (finding 8)', () => {
  it('drops its comment place when it stops taking comments', () => {
    const row = { id: 'r-1', title: 'Görev', values: { durum: 'acik' }, level: 'edit' } as never;
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(PropertyCommentSlot, { pageId: 'p-4', prop: { id: 'durum', name: 'Durum', type: 'select', config: { options: [] } } as never, row })));
    expect(commentPage('p-4').properties.has('durum')).toBe(true);
    act(() => root.render(createElement(PropertyCommentSlot, { pageId: 'p-4', prop: { id: 'durum', name: 'Durum', type: 'formula', config: { expression: '1' } } as never, row })));
    expect(commentPage('p-4').properties.has('durum')).toBe(false);
    act(() => root.unmount());
  });
});

describe('the comments panel on a phone', () => {
  it('on a phone the panel is a modal dialog and focus returns to the opener on close', async () => {
    const { stubMedia } = await import('./media-stub');
    const restore = stubMedia({ phone: true });
    fake.state.threads = new Map<string, unknown>([['t-page', thread('t-page', { anchor: 'page' })]]);
    fake.state.threadPositions = new Map();
    const opener = document.createElement('button');
    opener.textContent = 'Yorumlar';
    const host = document.createElement('div');
    document.body.append(opener, host);
    opener.focus();
    const editor = { prosemirrorView: null, onChange: () => () => undefined };
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(CommentsPanel, { pageId: 'p-5', editor: editor as never, body: null, host, onClose: () => undefined })));
    const panel = host.querySelector<HTMLElement>('[data-testid="comments-panel"]')!;
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-modal')).toBe('true');
    expect(panel.hasAttribute('data-layer')).toBe(true);
    expect(document.activeElement).toBe(panel);
    // Tab from the last control wraps to the first, and Shift+Tab from the first to the last.
    const controls = [...panel.querySelectorAll<HTMLElement>('button, select')];
    controls[controls.length - 1]!.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls[0]);
    act(() => root.unmount());
    expect(document.activeElement).toBe(opener);
    restore();
    opener.remove();
    host.remove();
  });

  it('at desktop width the panel is not a modal', async () => {
    const { stubMedia } = await import('./media-stub');
    const restore = stubMedia({ phone: false });
    fake.state.threads = new Map();
    const host = document.createElement('div');
    document.body.append(host);
    const editor = { prosemirrorView: null, onChange: () => () => undefined };
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(CommentsPanel, { pageId: 'p-6', editor: editor as never, body: null, host, onClose: () => undefined })));
    const panel = host.querySelector<HTMLElement>('[data-testid="comments-panel"]')!;
    expect(panel.hasAttribute('data-layer')).toBe(false);
    expect(panel.getAttribute('role')).toBeNull();
    act(() => root.unmount());
    restore();
    host.remove();
  });
});

void useSyncExternalStore;
