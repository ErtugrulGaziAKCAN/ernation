// Page covers until uploads arrive (Plan 4): the 10 palette colours and a few
// gradients made from them, stored in `pages.cover` as "color:<name>" or
// "gradient:<n>". Any other value falls back to grey: no outside image is
// loaded from a value another editor stored.

export const COVER_COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal'] as const;
export const COVER_GRADIENTS = [
  ['blue', 'purple'],
  ['orange', 'pink'],
  ['green', 'teal'],
  ['yellow', 'orange'],
  ['pink', 'purple'],
  ['teal', 'blue'],
] as const;

export const COVER_CHOICES = [...COVER_COLORS.map((c) => `color:${c}`), ...COVER_GRADIENTS.map((_, i) => `gradient:${i + 1}`)];

/** The CSS background for a stored cover value. */
export function coverStyle(cover: string): string {
  const color = /^color:([a-z]+)$/.exec(cover)?.[1];
  if (color && (COVER_COLORS as readonly string[]).includes(color)) return `var(--${color}-bg3)`;
  const g = /^gradient:(\d+)$/.exec(cover);
  const pair = g ? COVER_GRADIENTS[Number(g[1]) - 1] : undefined;
  if (pair) return `linear-gradient(120deg, var(--${pair[0]}-bg3), var(--${pair[1]}-bg3))`;
  return 'var(--gray-bg3)';
}

export const randomCover = () => COVER_CHOICES[Math.floor(Math.random() * COVER_CHOICES.length)]!;
