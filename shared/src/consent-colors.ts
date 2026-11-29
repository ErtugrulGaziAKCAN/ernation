/**
 * The colours of the OAuth consent and error pages (worker/src/oauth/authorize.ts),
 * which the Worker renders itself, outside the web app. Each role names a token of
 * web/src/theme.css; the values are that token's light and dark values.
 * web/test/contrast.test.ts checks every value still equals its token and
 * contrast-lib.ts measures the page's pairs (WCAG 2.1 AA), so a theme change that
 * forgets this map fails the tests instead of drifting.
 */
export const CONSENT_TOKENS = {
  bg: 'bg',
  card: 'menu-bg',
  text: 'text',
  muted: 'text-secondary',
  line: 'border',
  /** The Deny button's border: a UI part, so >= 3:1 against the card (the hairline `line` is not). */
  control: 'icon-secondary',
  accent: 'accent',
  'accent-text': 'accent-text',
  'warn-bg': 'yellow-bg',
  'warn-text': 'yellow-text',
} as const;

export type ConsentRole = keyof typeof CONSENT_TOKENS;

export const CONSENT_COLORS: Record<'light' | 'dark', Record<ConsentRole, string>> = {
  light: {
    bg: '#ffffff',
    card: '#ffffff',
    text: '#2c2c2b',
    muted: '#5a5752',
    line: '#e6e5e3',
    control: '#8a8782',
    accent: '#2078cf',
    'accent-text': '#ffffff',
    'warn-bg': '#f9f3dc',
    'warn-text': '#8e6824',
  },
  dark: {
    bg: '#191919',
    card: '#252525',
    text: '#f0efed',
    muted: '#c4c1bb',
    line: '#383836',
    control: '#ada9a3',
    accent: '#2078cf',
    'accent-text': '#ffffff',
    'warn-bg': '#504425',
    'warn-text': '#d6ac61',
  },
};

/** The (foreground, background, minimum ratio) pairs the consent page draws. */
export const CONSENT_PAIRS: [fg: ConsentRole, bg: ConsentRole, min: number][] = [
  ['text', 'card', 4.5],
  ['muted', 'card', 4.5],
  ['text', 'bg', 4.5],
  ['warn-text', 'warn-bg', 4.5],
  ['accent-text', 'accent', 4.5],
  ['control', 'card', 3],
  ['accent', 'card', 3],
];
