import { join } from 'node:path';

// The sweep's matrix: theme × language × window size. SWEEP_MATRIX=reduced
// keeps one size (1440×900) for the per-push CI run; the full matrix runs
// locally (`npm run sweep`) and nightly in CI.

export type Cell = { id: string; theme: 'light' | 'dark'; lang: 'tr' | 'en'; width: number; height: number };

const FULL = [
  [1280, 800],
  [1440, 900],
  [1920, 1080],
] as const;
const REDUCED = [[1440, 900]] as const;

const sizes = process.env.SWEEP_MATRIX === 'reduced' ? REDUCED : FULL;

export const CELLS: Cell[] = sizes.flatMap(([width, height]) =>
  (['light', 'dark'] as const).flatMap((theme) =>
    (['tr', 'en'] as const).map((lang) => ({ id: `${theme}-${lang}-${width}x${height}`, theme, lang, width, height })),
  ),
);

/** Screenshots, per-cell results and the summary page (git-ignored). */
export const OUT = join(__dirname, '..', '.sweep');
