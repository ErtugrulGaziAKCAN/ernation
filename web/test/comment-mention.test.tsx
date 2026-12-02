// @vitest-environment jsdom
// A mention inside a comment, masked for the reader (Plan 6 Task 4): a person this reader cannot
// list shows as "Erişilemeyen kişi", one they can by the stored name; nothing but "@…" before the
// people list or the tree answers, never the stored name or title; a page out of reach goes to
// PageRefLink's "Erişilemeyen sayfa".
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const people = vi.hoisted(() => {
  const p = { resolve: null as null | ((list: { id: string; name: string }[]) => void), list: null as Promise<unknown> | null };
  p.list = new Promise((r) => {
    p.resolve = r as never;
  });
  return p;
});
// One answer for every mention (the real list is cached the same way).
vi.mock('../src/editor/mention-menus', () => ({ peopleList: () => people.list }));
const pageView = vi.hoisted(() => ({ kind: 'loading' as string }));
vi.mock('../src/editor/blocks/page-ref', () => ({
  usePageRef: () => ({ kind: pageView.kind, label: 'Gizli plan' }),
  PageRefLink: (p: { label: string }) => <span data-testid="page-ref">{pageView.kind === 'missing' ? 'Erişilemeyen sayfa' : p.label}</span>,
}));

const { PersonMention, PageMention } = await import('../src/comments/CommentMention');
const { messages } = await import('../src/i18n');

const SEEN = 'b1d7c3a2-4f56-4e78-9a01-23456789abcd';
const HIDDEN = 'c2e8d4b3-5a67-4f89-8b12-3456789abcde';
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.replaceChildren(host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe('comment mentions are masked per reader', () => {
  it('a person: "@…" until the list answers, then the stored name only for someone this reader may list', async () => {
    await act(async () =>
      root.render(
        <>
          <PersonMention id={SEEN} label="Ana Yılmaz" />
          <PersonMention id={HIDDEN} label="Gizli Kişi" />
        </>,
      ),
    );
    expect(host.textContent).toBe('@…@…');
    await act(async () => people.resolve!([{ id: SEEN, name: 'Ana Yılmaz' }]));
    const [seen, hidden] = [...host.querySelectorAll('[data-testid="mention"]')];
    expect(seen!.textContent).toBe('@Ana Yılmaz');
    expect(hidden!.textContent).toBe(`@${messages().comments.hiddenPerson}`);
    expect(host.textContent).not.toContain('Gizli Kişi');
  });

  it('a page: "@…" before the tree, never its stored title; out of reach it is PageRefLink\'s "Erişilemeyen sayfa"', async () => {
    pageView.kind = 'loading';
    await act(async () => root.render(<PageMention id={HIDDEN} label="Gizli plan" />));
    expect(host.textContent).toBe('@…');
    pageView.kind = 'missing';
    await act(async () => root.render(<PageMention id={HIDDEN} label="Gizli plan" />));
    expect(host.textContent).toBe('Erişilemeyen sayfa');
  });
});
