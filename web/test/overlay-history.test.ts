// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubMedia } from './media-stub';

// Phone overlays and the browser's Back (mobile plan, Task 4.5): an open drawer or sheet owns one history
// entry; Back closes the top overlay, any other close removes the entry again, and desktop adds none.

const { navigate, back, canGoBack } = await import('../src/router');
const { overlayDepth, registerOverlay } = await import('../src/ui/overlay-history');

const settle = () => new Promise((r) => setTimeout(r, 40));
let restore: ReturnType<typeof stubMedia>;

beforeEach(async () => {
  restore = stubMedia({ phone: true });
  history.replaceState({ ernDepth: 0 }, '', '/p/page-a');
  await settle();
});
afterEach(async () => {
  restore();
  await settle();
});

describe('overlay history', () => {
  it('pushes one entry per open overlay on a phone, with the same address and the same ernDepth', async () => {
    const before = history.length;
    const off = registerOverlay(() => {});
    await settle();
    expect(history.length).toBe(before + 1);
    expect(overlayDepth()).toBe(1);
    expect(location.pathname).toBe('/p/page-a');
    expect((history.state as { ernDepth: number }).ernDepth).toBe(0);
    expect(canGoBack()).toBe(false);
    off();
    await settle();
  });

  it('adds no history entry at desktop width', async () => {
    restore.set({ phone: false });
    const before = history.length;
    const off = registerOverlay(() => {});
    await settle();
    expect(history.length).toBe(before);
    expect(overlayDepth()).toBe(0);
    off();
  });

  it('Back closes the top overlay and leaves the address and the page alone', async () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    registerOverlay(closeA);
    registerOverlay(closeB);
    await settle();
    expect(overlayDepth()).toBe(2);
    history.back();
    await settle();
    expect(closeB).toHaveBeenCalledTimes(1);
    expect(closeA).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/p/page-a');
    history.back();
    await settle();
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(overlayDepth()).toBe(0);
  });

  it('closing any other way removes the entry: one Back then leaves the page, no stale entry', async () => {
    navigate('/p/page-b');
    const off = registerOverlay(() => {});
    await settle();
    expect(overlayDepth()).toBe(1);
    off(); // ×, Escape, the scrim, a swipe, an action
    await settle();
    expect(overlayDepth()).toBe(0);
    expect(location.pathname).toBe('/p/page-b');
    back();
    await settle();
    expect(location.pathname).toBe('/p/page-a');
  });

  it('a sheet that closes in the same tick another opens costs no history change', async () => {
    const off = registerOverlay(() => {});
    await settle();
    const length = history.length;
    off();
    const off2 = registerOverlay(() => {});
    await settle();
    expect(history.length).toBe(length);
    expect(overlayDepth()).toBe(1);
    off2();
    await settle();
    expect(overlayDepth()).toBe(0);
  });

  it('a navigation made while an overlay is open replaces its entry, so Back from the new page returns to the old one', async () => {
    const close = vi.fn();
    const off = registerOverlay(close);
    await settle();
    const length = history.length;
    navigate('/p/page-b'); // the drawer's page pick
    expect(history.length).toBe(length);
    expect(overlayDepth()).toBe(0);
    expect((history.state as { ernDepth: number }).ernDepth).toBe(1);
    off(); // the drawer closes on the route change
    await settle();
    expect(location.pathname).toBe('/p/page-b');
    back();
    await settle();
    expect(location.pathname).toBe('/p/page-a');
  });

  it('skips a stale overlay entry landed on with nothing open', async () => {
    const offs = [registerOverlay(() => {}), registerOverlay(() => {})];
    await settle();
    navigate('/p/page-b'); // replaces the second entry; the first stays behind it
    for (const off of offs) off();
    await settle();
    expect(location.pathname).toBe('/p/page-b');
    history.back(); // lands on the first overlay entry (nothing open for it) → skipped
    await settle();
    expect(overlayDepth()).toBe(0);
    expect(location.pathname).toBe('/p/page-a');
  });
});
