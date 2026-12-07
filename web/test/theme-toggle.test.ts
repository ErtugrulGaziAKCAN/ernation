// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// ⌘⇧L (Plan 3 Task 11): light ↔ dark, shown at once and saved to the account. A save that fails
// puts the theme before it back, but only when no newer ⌘⇧L came since (fix round 1, 16): a slow
// failure must not undo the press after it.

vi.hoisted(() => {
  // jsdom has no matchMedia (theme.ts reads the system's preference through it), and Node's own
  // localStorage stub shadows jsdom's: a Map-backed one stands in.
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k) },
  });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});

const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
vi.mock('../src/api', async (orig) => ({
  ...(await orig<typeof import('../src/api')>()),
  api: { patchUser: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })) },
}));

const { toggleTheme } = await import('../src/shell/actions');
const { setMeHandlers } = await import('../src/me');
const { initTheme, resolvedTheme, setTheme } = await import('../src/theme');

afterEach(() => {
  calls.length = 0;
});

describe('toggleTheme', () => {
  it('a failed save rolls back only when it is still the latest toggle', async () => {
    initTheme();
    setTheme('system');
    let prefs: Record<string, unknown> = {};
    setMeHandlers({ update: (f) => void (f.prefs && (prefs = f.prefs as Record<string, unknown>)), reload: () => {} });
    const user = { id: 'u1', email: 'a@b.test', name: 'A', role: 'member' as const, prefs: {} };

    const first = toggleTheme(user); // light → dark
    expect(resolvedTheme()).toBe('dark');
    const second = toggleTheme({ ...user, prefs: { theme: 'dark' } }); // dark → light
    expect(resolvedTheme()).toBe('light');
    calls[1]!.resolve();
    await second;
    calls[0]!.reject(new Error('Kaydedilemedi.'));
    await first;
    // The second press stands: light, saved as the account's choice.
    expect(resolvedTheme()).toBe('light');
    expect(localStorage.getItem('ern.theme')).toBe('light');
    expect(prefs.theme).toBe('light');
  });

  it('a failed save of the latest toggle puts the theme before it back', async () => {
    setTheme('light');
    const user = { id: 'u1', email: 'a@b.test', name: 'A', role: 'member' as const, prefs: { theme: 'light' as const } };
    const p = toggleTheme(user);
    expect(resolvedTheme()).toBe('dark');
    calls[0]!.reject(new Error('Kaydedilemedi.'));
    await p;
    expect(resolvedTheme()).toBe('light');
    expect(localStorage.getItem('ern.theme')).toBe('light');
  });

  it('choosing dark sets theme-color to the dark --bg', async () => {
    const LIGHT = { bg: '#fafafa' };
    const DARK = { bg: '#123456' };
    document.head.innerHTML = '<meta name="theme-color" content="#ffffff">';
    // jsdom resolves no stylesheet: a fake computed --bg per theme stands in through getComputedStyle.
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation(
      () => ({ getPropertyValue: () => (document.documentElement.dataset.theme === 'dark' ? DARK.bg! : LIGHT.bg!) }) as unknown as CSSStyleDeclaration,
    );
    setTheme('dark');
    expect(document.querySelector('meta[name="theme-color"]')!.getAttribute('content')).toBe(DARK.bg);
    setTheme('light');
    expect(document.querySelector('meta[name="theme-color"]')!.getAttribute('content')).toBe(LIGHT.bg);
    spy.mockRestore();
  });
});
