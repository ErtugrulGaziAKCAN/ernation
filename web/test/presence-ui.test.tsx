// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Presence in the topbar and the editor (Plan 3 Task 11, fix round 1): the people behind "+N" are
// a button and a list (keyboard and screen readers reach them); a click on someone whose cursor is
// not on screen says so; and the block avatars cost nothing while nobody else's cursor is in the page.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts: string[] = [];
vi.mock('../src/ui/toast', () => ({ toast: (text: string) => void toasts.push(text), Toasts: () => null }));

const { pagePresence, Presence, publishPresence, useRoomPresence } = await import('../src/editor/Presence');
const { messages } = await import('../src/i18n');

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  // jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  host = document.createElement('div');
  document.body.replaceChildren(host);
  root = createRoot(host);
  toasts.length = 0;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

const person = (uid: string, name: string) => ({ uid, name, editing: false, until: null });

describe('topbar "+N"', () => {
  it('is a button that lists the other people, each of them reachable', async () => {
    const reveal = vi.fn();
    const people = ['Ayşe', 'Can', 'Deniz', 'Ece', 'Fırat', 'Gül', 'Hakan'].map((n, i) => person(`u${i}`, n));
    publishPresence('p1', { people, reveal });
    await act(async () => root!.render(<Presence pageId="p1" />));
    const m = messages();
    const more = host.querySelector<HTMLButtonElement>('button.presence-more')!;
    expect(more).not.toBeNull();
    expect(more.textContent).toBe('+2');
    expect(more.getAttribute('aria-label')).toBe(m.presence.moreLabel(2));
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await act(async () => more.click());
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const list = document.querySelector('[data-testid="presence-more-list"]')!;
    const items = [...list.querySelectorAll('button')];
    expect(items.map((b) => b.getAttribute('aria-label'))).toEqual([m.presence.viewing('Gül'), m.presence.viewing('Hakan')]);
    expect(items.map((b) => b.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Gül'), expect.stringContaining('Hakan')]));
    await act(async () => items[1]!.click());
    expect(reveal).toHaveBeenCalledWith('u6');
    publishPresence('p1', null);
  });
});

/** A room stand-in: the awareness states and the Y.Doc events the hook listens to. */
function fakeRoom(states: Map<number, unknown>) {
  const noop = () => {};
  return {
    doc: { on: noop, off: noop },
    provider: { awareness: { clientID: 1, getStates: () => states, on: noop, off: noop, setLocalStateField: noop } },
  } as unknown as Parameters<typeof useRoomPresence>[0]['room'];
}

function Harness(props: { room: ReturnType<typeof fakeRoom>; body: HTMLElement; frame: HTMLElement; flash: (id: string) => void; out: { marks: unknown[] } }) {
  props.out.marks = useRoomPresence({ pageId: 'p2', room: props.room, selfUid: 'ben', body: props.body, frame: props.frame, flash: props.flash });
  return null;
}

describe('useRoomPresence', () => {
  it('a click on someone with no cursor on screen says so; one with a cursor flashes their block', async () => {
    const body = document.createElement('div');
    body.innerHTML = '<div class="bn-block" data-id="b1"><div class="bn-block-content"><p>Satır</p></div></div>';
    const frame = document.createElement('div');
    document.body.append(frame, body);
    const flash = vi.fn();
    const states = new Map<number, unknown>([[2, { user: { uid: 'u2', name: 'Ayşe' } }]]);
    const out = { marks: [] as unknown[] };
    await act(async () => root!.render(<Harness room={fakeRoom(states)} body={body} frame={frame} flash={flash} out={out} />));
    // What the topbar's avatar runs.
    const shown = pagePresence('p2');
    shown!.reveal('u2');
    expect(flash).not.toHaveBeenCalled();
    expect(toasts).toEqual([messages().presence.noCursor('Ayşe')]);
    // With their cursor in block b1, the click flashes b1.
    const cursor = document.createElement('span');
    cursor.className = 'bn-collaboration-cursor__base';
    cursor.dataset.uid = 'u2';
    body.querySelector('p')!.append(cursor);
    shown!.reveal('u2');
    expect(flash).toHaveBeenCalledWith('b1');
  });

  it('reads no layout while no one else’s cursor is in the page', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const reads = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const body = document.createElement('div');
    body.innerHTML = '<div class="bn-block" data-id="b1"><div class="bn-block-content"><p>Satır</p></div></div>';
    const frame = document.createElement('div');
    document.body.append(frame, body);
    const states = new Map<number, unknown>([[2, { user: { uid: 'u2', name: 'Ayşe' } }]]);
    const out = { marks: [] as unknown[] };
    await act(async () => root!.render(<Harness room={fakeRoom(states)} body={body} frame={frame} flash={() => {}} out={out} />));
    // This person types alone (Ayşe is in the room, her cursor is not in the page).
    for (let i = 0; i < 5; i++) {
      await act(async () => void body.querySelector('p')!.append(' yazı'));
      await act(async () => void vi.advanceTimersByTime(20));
    }
    expect(reads).not.toHaveBeenCalled();
    expect(out.marks).toEqual([]);
    // Her cursor arrives: one layout read per frame places her avatar.
    const cursor = document.createElement('span');
    cursor.className = 'bn-collaboration-cursor__base';
    cursor.dataset.uid = 'u2';
    await act(async () => void body.querySelector('p')!.append(cursor));
    await act(async () => void vi.advanceTimersByTime(20));
    expect(reads).toHaveBeenCalled();
    expect(out.marks).toHaveLength(1);
    vi.useRealTimers();
  });
});
