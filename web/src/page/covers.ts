import { COVER_COLORS, COVER_GRADIENT_COUNT } from '@ernation/shared';
import { imageSource } from './icons';

// Page covers, stored in `pages.cover`: the gallery's 10 palette colours and a few gradients
// made from them ("color:<name>", "gradient:<n>"), an uploaded image ("file:<page>/<file>") or
// an image on the web ("url:<https address>"; Plan 3 Task 9). The Worker accepts only these
// (worker/src/pages/write.ts); anything else draws as grey, and no image is loaded from an
// address that is not https.

export { COVER_COLORS };
export const COVER_GRADIENTS = [
  ['blue', 'purple'],
  ['orange', 'pink'],
  ['green', 'teal'],
  ['yellow', 'orange'],
  ['pink', 'purple'],
  ['teal', 'blue'],
] as const;

export const COVER_CHOICES = [...COVER_COLORS.map((c) => `color:${c}`), ...COVER_GRADIENTS.slice(0, COVER_GRADIENT_COUNT).map((_, i) => `gradient:${i + 1}`)];

/** True for a value the Worker stores as a cover. */
export const isCoverValue = (v: string) => COVER_CHOICES.includes(v) || imageSource(v) !== null;

/** Where an image cover is loaded from; null for a gallery cover. */
export const coverImage = (cover: string): string | null => imageSource(cover);

/** The CSS background of a gallery cover (grey for an image cover, behind the image). */
export function coverStyle(cover: string): string {
  const color = /^color:([a-z]+)$/.exec(cover)?.[1];
  if (color && (COVER_COLORS as readonly string[]).includes(color)) return `var(--${color}-bg3)`;
  const g = /^gradient:(\d+)$/.exec(cover);
  const pair = g ? COVER_GRADIENTS[Number(g[1]) - 1] : undefined;
  if (pair) return `linear-gradient(120deg, var(--${pair[0]}-bg3), var(--${pair[1]}-bg3))`;
  return 'var(--gray-bg3)';
}

export const randomCover = () => COVER_CHOICES[Math.floor(Math.random() * COVER_CHOICES.length)]!;
