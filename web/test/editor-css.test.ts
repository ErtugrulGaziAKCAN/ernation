import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FLOATING_LAYER, floatingLayer, SUGGESTION_LAYER, type FloatKind } from '../src/editor/SlashMenu';

// The editor's stylesheet (web/src/editor/editor.css) against the theme tokens (web/src/theme.css):
// reduced motion, the measured values of parity §3, and the BlockNote variables mapped onto ours.

const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const editor = strip(readFileSync(new URL('../src/editor/editor.css', import.meta.url), 'utf8'));
const theme = strip(readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8'));

/** The bodies of every `@media (prefers-reduced-motion: reduce)` block, joined. */
function reducedMotion(css: string): string {
  const out: string[] = [];
  const re = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    out.push(css.slice(start, i - 1));
  }
  return out.join('\n');
}

/** The declarations of the rules whose selector list mentions `part`, inside `css`. */
function rulesFor(css: string, part: string): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.includes(part)).map((m) => m[2]!);
}

describe('editor stylesheet', () => {
  it('prefers-reduced-motion: reduce turns off editor transitions and menu scaling', () => {
    const rm = reducedMotion(editor);
    expect(rm, 'editor.css has a reduced-motion block').not.toBe('');
    const all = rulesFor(rm, '.bn-root').join(';');
    expect(all).toMatch(/transition:\s*none\s*!important/);
    expect(all).toMatch(/animation:\s*none\s*!important/);
    // Menus and popovers (Mantine sets their open transition inline, hence !important).
    for (const menu of ['.bn-menu-dropdown', '.mantine-Popover-dropdown', '.bn-suggestion-menu']) {
      expect(rulesFor(rm, menu).join(';'), menu).toMatch(/transform:\s*none\s*!important/);
    }
    // The menu open scale is a token, and reduced motion sets it to no scale at all.
    expect(editor).toMatch(/scale\(var\(--menu-scale-from\)\)/);
    const themeRm = reducedMotion(theme);
    expect(themeRm).toMatch(/--menu-scale-from:\s*1;/);
    expect(themeRm).toMatch(/--transition-fast:\s*0ms;/);
    expect(themeRm).toMatch(/--menu-duration:\s*0ms;/);
  });

  it('theme.css carries the editor values of parity §3 verbatim', () => {
    for (const [name, value] of [
      ['h1-size', '30px'], ['h1-line', '1.3'], ['heading-weight', '600'], ['font-serif', '"Source Serif 4", ui-serif, Georgia, serif'],
      ['small-body-size', '14px'], ['small-body-line', '21px'], ['callout-padding', '12px'], ['callout-radius', '10px'],
      ['code-radius', '10px'], ['indent', '24px'], ['slash-menu-width', '324px'], ['slash-menu-max-height', '330px'],
      ['h2-size', '24px'], ['h2-line', '31.2px'], ['h3-size', '20px'], ['h3-line', '26px'], ['body-size', '16px'], ['body-line', '24px'],
    ] as const) {
      expect(theme, name).toContain(`--${name}: ${value};`);
    }
  });

  it('maps BlockNote’s colours, font, radius and shadow onto our tokens', () => {
    const vars = rulesFor(editor, '.bn-root.ern-editor').join(';');
    for (const [bn, ours] of [
      ['--bn-colors-editor-text', 'var(--text)'], ['--bn-colors-editor-background', 'var(--bg)'],
      ['--bn-colors-menu-background', 'var(--menu-bg)'], ['--bn-colors-hovered-background', 'var(--bg-hover)'],
      ['--bn-font-family', 'var(--font-sans)'], ['--bn-border-radius', 'var(--radius-control)'], ['--bn-shadow-medium', 'var(--shadow-menu)'],
    ] as const) {
      expect(vars, bn).toMatch(new RegExp(`${bn}:\\s*${ours.replace(/[()]/g, '\\$&')}`));
    }
    for (const c of ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']) {
      expect(vars, c).toContain(`--bn-colors-highlights-${c}-text: var(--${c}-text)`);
      expect(vars, c).toContain(`--bn-colors-highlights-${c}-background: var(--${c}-bg)`);
    }
  });

  it('stacks columns on a phone (≤ 767 px)', () => {
    const narrow = /@media\s*\(max-width:\s*767px\)\s*\{([\s\S]*?)\n\}/.exec(editor)?.[1] ?? '';
    expect(rulesFor(narrow, '.bn-block-column-list').join(';')).toMatch(/flex-direction:\s*column/);
  });

  it('phone rules dock every data-float kind except side and toolbar', () => {
    const kinds: FloatKind[] = ['suggestion', 'toolbar', 'link', 'side', 'composer', 'thread'];
    const phone = /@media\s*\(max-width:\s*767px\)\s*\{([\s\S]*?)\n\}/.exec(editor)?.[1] ?? '';
    const docked = (kind: string) =>
      [...phone.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(
        ([, sel, body]) => sel!.includes(`[data-float='${kind}']`) && /position:\s*fixed\s*!important/.test(body!) && /bottom|inset/.test(body!),
      );
    for (const kind of kinds) {
      // Every kind marks its floating element, so a rule can find it.
      expect(floatingLayer(kind).elementProps).toMatchObject({ 'data-layer': '', 'data-float': kind });
      expect(docked(kind), kind).toBe(!['side', 'toolbar'].includes(kind));
    }
    // The docked menus sit above the keyboard and its bar, and are capped to what the keyboard leaves.
    const body = [...phone.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel!.includes("[data-float='suggestion']"))?.[2] ?? '';
    expect(body).toMatch(/var\(--kb-inset\)\s*\+\s*var\(--kb-bar-height\)/);
    expect(body).toMatch(/max-height:[^;]*var\(--vv-height/);
  });

  it('keeps FLOATING_LAYER and SUGGESTION_LAYER as aliases; suggestions open without a fade', () => {
    expect(FLOATING_LAYER.elementProps).toMatchObject({ 'data-layer': '', 'data-float': 'toolbar' });
    expect(SUGGESTION_LAYER.elementProps).toMatchObject({ 'data-layer': '', 'data-float': 'suggestion' });
    expect(SUGGESTION_LAYER.useTransitionStylesProps).toEqual({ initial: {}, duration: 0 });
    expect(floatingLayer('thread').useTransitionStylesProps).toBeUndefined();
  });
});
