import { describe, expect, it } from 'vitest';
import { DARK, LIGHT, flatten, pairs, ratio } from './contrast-lib';

describe.each([
  ['light', LIGHT],
  ['dark', DARK],
] as const)('%s theme contrast (WCAG 2.1 AA)', (_theme, tokens) => {
  it('every real foreground/background pair meets its threshold', () => {
    const failing = pairs
      .map((p) => ({ p, r: ratio(flatten(tokens, [...p.bg, ...p.fg.map((f) => f)].slice(0, 0).concat(p.fg)), flatten(tokens, p.bg)) }))
      .filter(({ p, r }) => r < p.min)
      .map(({ p, r }) => `${p.name}: ${r.toFixed(2)} < ${p.min}`);
    expect(failing).toEqual([]);
  });
});
