import { join } from 'node:path';

// The sweep's matrix: theme × language × window size. SWEEP_MATRIX=reduced
// keeps the four 1440×900 cells plus one phone cell (light-tr-390x844) for the
// per-push CI run; the full matrix (three desktop sizes, two phone sizes, every
// theme × language) runs locally (`npm run sweep`) and nightly in CI.

export type Cell = { id: string; theme: 'light' | 'dark'; lang: 'tr' | 'en'; width: number; height: number; phone: boolean };

/** Window widths up to this are phones (viewport.ts PHONE_MAX_PX): touch, mobile emulation, the phone layout. */
const PHONE_MAX_WIDTH = 767;

const FULL = [
  [1280, 800],
  [1440, 900],
  [1920, 1080],
  [390, 844],
  [412, 915],
] as const;
const REDUCED = [[1440, 900]] as const;
/** The reduced run's phone cell. */
const REDUCED_PHONE = { theme: 'light', lang: 'tr', width: 390, height: 844 } as const;

const cell = (theme: Cell['theme'], lang: Cell['lang'], width: number, height: number): Cell => ({
  id: `${theme}-${lang}-${width}x${height}`,
  theme,
  lang,
  width,
  height,
  phone: width <= PHONE_MAX_WIDTH,
});

const sizes = process.env.SWEEP_MATRIX === 'reduced' ? REDUCED : FULL;

export const CELLS: Cell[] = [
  ...sizes.flatMap(([width, height]) =>
    (['light', 'dark'] as const).flatMap((theme) => (['tr', 'en'] as const).map((lang) => cell(theme, lang, width, height))),
  ),
  ...(process.env.SWEEP_MATRIX === 'reduced' ? [cell(REDUCED_PHONE.theme, REDUCED_PHONE.lang, REDUCED_PHONE.width, REDUCED_PHONE.height)] : []),
];

/** Screenshots, per-cell results and the summary page (git-ignored). */
export const OUT = join(__dirname, '..', '.sweep');
