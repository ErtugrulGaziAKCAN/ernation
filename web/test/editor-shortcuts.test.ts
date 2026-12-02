import { describe, expect, it } from 'vitest';
import { ignoresHeldKey, platformOf, shortcutFor, type KeyLike } from '../src/editor/shortcuts';

// The editor's own keyboard shortcuts (parity 2.7, 2.8): block types on ⌘⌥ (mac) or
// Ctrl+Shift (other platforms) + 0–9, and the block and text commands. The mapping is pure;
// the editor runs what it returns.

const key = (k: Partial<KeyLike> & { key: string }): KeyLike => ({ code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...k });
const mac = (k: Partial<KeyLike> & { key: string }) => shortcutFor(key(k), 'mac');
const other = (k: Partial<KeyLike> & { key: string }) => shortcutFor(key(k), 'other');

describe('editor shortcuts', () => {
  it('⌘⌥1 on mac and Ctrl+Shift+1 elsewhere map to heading 1', () => {
    // ⌥ changes the key on a Mac keyboard ("¡"), so the physical key decides.
    expect(mac({ key: '¡', code: 'Digit1', metaKey: true, altKey: true })).toEqual({ kind: 'blockType', block: 'heading1' });
    expect(other({ key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true })).toEqual({ kind: 'blockType', block: 'heading1' });
    const all = ['paragraph', 'heading1', 'heading2', 'heading3', 'todo', 'bullet', 'numbered', 'toggle', 'code', 'page'];
    all.forEach((block, n) => {
      expect(mac({ key: String(n), code: `Digit${n}`, metaKey: true, altKey: true })).toEqual({ kind: 'blockType', block });
      expect(other({ key: String(n), code: `Digit${n}`, ctrlKey: true, shiftKey: true })).toEqual({ kind: 'blockType', block });
    });
    // The other platform's chord does nothing.
    expect(mac({ key: '1', code: 'Digit1', ctrlKey: true, shiftKey: true })).toBeNull();
    expect(other({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true })).toBeNull();
  });

  it('a held ⌘D duplicates once; other held shortcuts repeat (P4-R83 I3)', () => {
    const cmd = mac({ key: 'd', code: 'KeyD', metaKey: true })!;
    expect(ignoresHeldKey(cmd, { repeat: true })).toBe(true);
    expect(ignoresHeldKey(cmd, { repeat: false })).toBe(false);
    expect(ignoresHeldKey(mac({ key: '1', code: 'Digit1', metaKey: true, altKey: true })!, { repeat: true })).toBe(false);
  });

  it('⌘D is duplicate', () => {
    expect(mac({ key: 'd', code: 'KeyD', metaKey: true })).toEqual({ kind: 'duplicate' });
    expect(other({ key: 'd', code: 'KeyD', ctrlKey: true })).toEqual({ kind: 'duplicate' });
    expect(mac({ key: 'd', code: 'KeyD', ctrlKey: true })).toBeNull();
  });

  it('⌘⇧H is reapply-color', () => {
    expect(mac({ key: 'H', code: 'KeyH', metaKey: true, shiftKey: true })).toEqual({ kind: 'reapplyColor' });
    expect(other({ key: 'H', code: 'KeyH', ctrlKey: true, shiftKey: true })).toEqual({ kind: 'reapplyColor' });
  });

  it('plain ⌘1 maps to nothing', () => {
    expect(mac({ key: '1', code: 'Digit1', metaKey: true })).toBeNull();
    expect(other({ key: '1', code: 'Digit1', ctrlKey: true })).toBeNull();
    expect(mac({ key: 'a', code: 'KeyA' })).toBeNull();
  });

  it('block and text commands', () => {
    expect(mac({ key: '/', code: 'Slash', metaKey: true })).toEqual({ kind: 'blockMenu' });
    // A Turkish keyboard types "/" with Shift+7.
    expect(mac({ key: '/', code: 'Digit7', metaKey: true, shiftKey: true })).toEqual({ kind: 'blockMenu' });
    expect(mac({ key: 'Enter', code: 'Enter', metaKey: true })).toEqual({ kind: 'toggleOrCheck' });
    expect(mac({ key: '†', code: 'KeyT', metaKey: true, altKey: true })).toEqual({ kind: 'toggleAll' });
    expect(other({ key: 't', code: 'KeyT', ctrlKey: true, altKey: true })).toEqual({ kind: 'toggleAll' });
    expect(mac({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true })).toEqual({ kind: 'inlineEquation' });
    expect(mac({ key: 'Ï', code: 'KeyL', altKey: true, shiftKey: true })).toEqual({ kind: 'copyBlockLink' });
    expect(other({ key: 'L', code: 'KeyL', altKey: true, shiftKey: true })).toEqual({ kind: 'copyBlockLink' });
    expect(mac({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true })).toEqual({ kind: 'moveTo' });
    expect(mac({ key: 'V', code: 'KeyV', metaKey: true, shiftKey: true })).toEqual({ kind: 'pastePlain' });
    expect(mac({ key: 'r', code: 'KeyR', metaKey: true })).toEqual({ kind: 'fillRight' });
    // Plan 6 Task 4: ⌘⇧M / Ctrl+Shift+M comments on the selected text.
    expect(mac({ key: 'M', code: 'KeyM', metaKey: true, shiftKey: true })).toEqual({ kind: 'comment' });
    expect(other({ key: 'M', code: 'KeyM', ctrlKey: true, shiftKey: true })).toEqual({ kind: 'comment' });
    expect(mac({ key: 'm', code: 'KeyM', metaKey: true })).toBeNull();
    expect(mac({ key: 'Escape', code: 'Escape' })).toEqual({ kind: 'selectBlock' });
    expect(mac({ key: 'Escape', code: 'Escape', shiftKey: true })).toBeNull();
  });

  it('platformOf reads the platform string', () => {
    expect(platformOf('MacIntel')).toBe('mac');
    expect(platformOf('iPhone')).toBe('mac');
    expect(platformOf('Win32')).toBe('other');
    expect(platformOf('Linux x86_64')).toBe('other');
  });
});

describe('link box', () => {
  it('links web, mail and phone addresses; a bare host gets https; other schemes link nothing', async () => {
    const { linkHref } = await import('../src/editor/EditorPopups');
    expect(linkHref('https://example.test/a')).toBe('https://example.test/a');
    expect(linkHref('example.test/a')).toBe('https://example.test/a');
    expect(linkHref('localhost:8787/p')).toBe('https://localhost:8787/p');
    expect(linkHref('mailto:ad@example.test')).toBe('mailto:ad@example.test');
    expect(linkHref('/p/abc')).toBe('/p/abc');
    expect(linkHref('javascript:alert(1)')).toBeNull();
    expect(linkHref('data:text/html,x')).toBeNull();
    expect(linkHref('')).toBeNull();
  });
});

describe('markdown line rules', () => {
  it('a. and i. start a numbered list; no other letter does ("s. 12" stays text)', async () => {
    const { LETTER_LIST } = await import('../src/editor/markdown-rules');
    for (const t of ['a. ', 'i. ', ' a. ']) expect(LETTER_LIST.test(t), t).toBe(true);
    for (const t of ['s. ', 'b. ', 'ii. ', 'v. ', 'A. ', 'a.']) expect(LETTER_LIST.test(t), t).toBe(false);
  });

  it('only double quotes start a quote, not an apostrophe or guillemets', async () => {
    const { QUOTE_MARK } = await import('../src/editor/markdown-rules');
    for (const t of ['" ', '“ ', '” ']) expect(QUOTE_MARK.test(t), t).toBe(true);
    for (const t of ["' ", '« ', '‘ ', '’ ', '» ']) expect(QUOTE_MARK.test(t), t).toBe(false);
  });
});
