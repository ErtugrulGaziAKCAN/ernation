import type { Page } from '@playwright/test';

// Keyboard input Playwright's `keyboard` cannot send, through the Chrome DevTools Protocol (Plan 6
// Task 13 fix round 1): an IME composition, and characters typed with AltGr (Turkish-Q on Windows
// and Linux: Ctrl+Alt) or Option (a Mac). Both go to whatever has the focus, as a real keyboard's do.

/** An IME composing `reading` (shown underlined) and then committing `text`. */
export async function compose(page: Page, reading: string, text: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: reading, selectionStart: reading.length, selectionEnd: reading.length });
  await cdp.send('Input.insertText', { text });
  await cdp.detach();
}

/** Characters typed with AltGr (Ctrl+Alt with the character's text) or, with `alone`, with Option (Alt) as a Mac sends them. */
export async function altGr(page: Page, keys: { char: string; code: string; base: string; vk: number; alone?: boolean }[]) {
  const cdp = await page.context().newCDPSession(page);
  for (const k of keys) {
    const modifiers = k.alone ? 1 : 3; // Alt, or Alt + Ctrl (AltGr)
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, key: k.char, code: k.code, text: k.char, unmodifiedText: k.base, windowsVirtualKeyCode: k.vk });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: k.char, code: k.code, windowsVirtualKeyCode: k.vk });
  }
  await cdp.detach();
}

/** "@" (AltGr+Q), "#" (AltGr+3) on Turkish-Q, and "{" with Option alone as a Mac sends it. */
export const TURKISH_Q_ALTGR = [
  { char: '@', code: 'KeyQ', base: 'q', vk: 81 },
  { char: '#', code: 'Digit3', base: '3', vk: 51 },
  { char: '{', code: 'Digit7', base: '7', vk: 55, alone: true },
];
