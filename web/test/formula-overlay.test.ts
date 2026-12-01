import { describe, expect, it } from 'vitest';
import { defaultRegistry } from '@ernation/shared';
import { FUNCTION_GROUPS, SPECIAL_FORMS, registeredFunctions, tokensForOverlay, wordAt } from '../src/database/formula-overlay';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// The formula editor's mirrored overlay (Plan 4 Task 11, parity §2.13 "alanlar ad çipi olarak
// görünür"): the textarea's text drawn again under it, with `prop("…")` as a name chip, strings
// and comments in their own colour and a name no property has marked as an error. The overlay
// must hold the source character for character, or the caret and the chips drift apart.

const names = new Set(['Ad', 'Adet', 'Bütçe "net"']);
const text = (src: string) => tokensForOverlay(src, names).map((t) => t.text).join('');

describe('tokensForOverlay', () => {
  it('prop("Ad") becomes a chip token named Ad', () => {
    const tokens = tokensForOverlay('prop("Ad") + 1', names);
    expect(tokens[0]).toEqual({ text: 'prop("Ad")', kind: 'prop', name: 'Ad' });
    expect(tokens.slice(1)).toEqual([{ text: ' + 1', kind: 'plain' }]);
    // Spaces inside the call, dot calls and escaped quotes in the name.
    expect(tokensForOverlay('current.prop( "Adet" )', names)).toEqual([
      { text: 'current.', kind: 'plain' },
      { text: 'prop( "Adet" )', kind: 'prop', name: 'Adet' },
    ]);
    expect(tokensForOverlay('prop("Bütçe \\"net\\"")', names)[0]).toMatchObject({ kind: 'prop', name: 'Bütçe "net"' });
  });

  it('an unknown name is an error token', () => {
    expect(tokensForOverlay('prop("Yok") * 2', names)).toEqual([
      { text: 'prop("Yok")', kind: 'error', name: 'Yok' },
      { text: ' * 2', kind: 'plain' },
    ]);
  });

  it('a top-level prop() names this database; a dot call may name a related one (M5)', () => {
    const own = new Set(['Ad']);
    const all = new Set(['Ad', 'Bütçe']);
    expect(tokensForOverlay('prop("Bütçe")', own, all)[0]).toMatchObject({ kind: 'error', name: 'Bütçe' });
    expect(tokensForOverlay('prop("Proje").map(current.prop("Bütçe"))', own, all).find((t) => t.name === 'Bütçe')).toMatchObject({ kind: 'prop' });
    expect(tokensForOverlay('x . prop("Bütçe")', own, all).at(-1)).toMatchObject({ kind: 'prop' });
    // Without the related names, a dot call reads the same names.
    expect(tokensForOverlay('x.prop("Ad")', own).at(-1)).toMatchObject({ kind: 'prop' });
  });

  it('a comment and a string are their own tokens', () => {
    expect(tokensForOverlay('/* not */ "a\\"b" + x', names)).toEqual([
      { text: '/* not */', kind: 'comment' },
      { text: ' ', kind: 'plain' },
      { text: '"a\\"b"', kind: 'string' },
      { text: ' + x', kind: 'plain' },
    ]);
    // An unclosed comment or string runs to the end; `prop` without a string argument is plain.
    expect(tokensForOverlay('1 /* open', names).at(-1)).toEqual({ text: '/* open', kind: 'comment' });
    expect(tokensForOverlay('"open', names)).toEqual([{ text: '"open', kind: 'string' }]);
    expect(tokensForOverlay('prop(x)', names)).toEqual([{ text: 'prop(x)', kind: 'plain' }]);
    expect(tokensForOverlay('myprop("Ad")', names)[0]).toEqual({ text: 'myprop(', kind: 'plain' });
  });

  it('the overlay text equals the source character for character', () => {
    for (const src of [
      '',
      'prop("Ad") * 2',
      'if(prop("Adet") > 3,\n  "çok", /* az */ "az")',
      'prop("Yok"',
      'prop(\n"Ad"\n)',
      '"\\',
      '/**/prop("Ad")/*',
      'let(x, prop("Ad"), x + "🙂")',
      '\t  prop("Bütçe \\"net\\"").format()',
    ]) {
      expect(text(src)).toBe(src);
    }
  });
});

describe('the function list', () => {
  it('lists every registered function once, in a family', () => {
    const listed = Object.values(FUNCTION_GROUPS).flat();
    expect(new Set(listed).size).toBe(listed.length);
    expect(new Set(listed)).toEqual(new Set([...registeredFunctions(), ...SPECIAL_FORMS]));
    for (const name of registeredFunctions()) expect(defaultRegistry.get(name)).toBeDefined();
  });

  it('has help text for every entry in both languages', () => {
    for (const name of Object.values(FUNCTION_GROUPS).flat()) {
      for (const m of [tr, en]) {
        const help = m.database.formula.help[name as keyof typeof m.database.formula.help];
        expect(help, `${name}`).toBeDefined();
        expect(help![0].startsWith(name)).toBe(true);
        expect(help![1].length).toBeGreaterThan(5);
      }
    }
  });

  it('wordAt finds the name being typed before the caret', () => {
    expect(wordAt('prop("Ad") + rou', 16)).toEqual({ start: 13, word: 'rou' });
    expect(wordAt('x.forma', 7)).toEqual({ start: 2, word: 'forma' });
    expect(wordAt('1 + ', 4)).toEqual({ start: 4, word: '' });
    // Inside a string nothing is completed.
    expect(wordAt('"abc', 4)).toEqual({ start: 4, word: '' });
  });
});
