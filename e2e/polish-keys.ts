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

/**
 * Characters typed with AltGr, or, with `alone`, with Option (Alt) as a Mac sends them. AltGr reaches
 * the browser the way the platform's keyboard layer delivers it, and Chromium inserts text only for
 * that shape: Windows reports AltGr as Ctrl+Alt (Blink treats Ctrl+Alt as AltGr there only); Linux
 * (X11, Wayland) reports it as its own key (AltGraph, ISO_Level3_Shift) and the character's key
 * comes with no Ctrl or Alt; a Mac has no AltGr and types these with Option. A synthetic Ctrl+Alt
 * on Linux is a shortcut chord to Chromium, never text, which no real Linux keyboard sends.
 */
export async function altGr(page: Page, keys: { char: string; code: string; base: string; vk: number; alone?: boolean }[]) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'keyDown' | 'keyUp', modifiers: number, k: { char: string; code: string; base: string; vk: number }) =>
    cdp.send('Input.dispatchKeyEvent', {
      type, modifiers, key: k.char, code: k.code, windowsVirtualKeyCode: k.vk, ...(type === 'keyDown' ? { text: k.char, unmodifiedText: k.base } : {}),
    });
  const altGraph = { char: 'AltGraph', code: 'AltRight', base: '', vk: 225 };
  for (const k of keys) {
    if (k.alone || process.platform === 'darwin') {
      // Option (Alt).
      await send('keyDown', 1, k);
      await send('keyUp', 1, k);
    } else if (process.platform === 'win32') {
      // AltGr as Ctrl+Alt.
      await send('keyDown', 3, k);
      await send('keyUp', 3, k);
    } else {
      // Linux: the AltGraph key held, the character with no Ctrl or Alt.
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: altGraph.char, code: altGraph.code, windowsVirtualKeyCode: altGraph.vk });
      await send('keyDown', 0, k);
      await send('keyUp', 0, k);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: altGraph.char, code: altGraph.code, windowsVirtualKeyCode: altGraph.vk });
    }
  }
  await cdp.detach();
}

/** "@" (AltGr+Q), "#" (AltGr+3) on Turkish-Q (Option+Q, Option+3 on a Mac), and "{" with Option alone as a Mac sends it. */
export const TURKISH_Q_ALTGR = [
  { char: '@', code: 'KeyQ', base: 'q', vk: 81 },
  { char: '#', code: 'Digit3', base: '3', vk: 51 },
  { char: '{', code: 'Digit7', base: '7', vk: 55, alone: true },
];
