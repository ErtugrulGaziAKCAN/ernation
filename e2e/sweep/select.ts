import { SCREENS } from './screens';

// Which screens a sweep run visits, from the environment:
// - SWEEP_SCREENS=a,b limits the run to those screens (an unknown name fails the run, no silent empty sweep);
// - SWEEP_SLICE=k/n visits only every n-th screen from the k-th on, in every cell, so n runs (CI's sweep shards,
//   .github/workflows/ci.yml) visit every screen exactly once between them. The merge run (SWEEP_MERGE,
//   merge.spec.ts) proves they did.

const only = process.env.SWEEP_SCREENS?.split(',').map((n) => n.trim()).filter(Boolean);
/** SWEEP_SCREENS names no screen has. */
export const unknownScreens = (only ?? []).filter((n) => !SCREENS.some((s) => s.name === n));
/** The screens of the whole run (every slice together). */
export const runScreens = only ? SCREENS.filter((s) => only.includes(s.name)) : SCREENS;

const sliceEnv = process.env.SWEEP_SLICE?.trim();
const sliceMatch = sliceEnv ? /^(\d+)\/(\d+)$/.exec(sliceEnv) : null;
/** This run's slice, or null for all of runScreens. */
export const slice = sliceMatch ? { k: Number(sliceMatch[1]), n: Number(sliceMatch[2]) } : null;
/** Why SWEEP_SLICE is unusable, or null. */
export const sliceError =
  sliceEnv && (!slice || slice.n < 1 || slice.k < 1 || slice.k > slice.n) ? `SWEEP_SLICE=${sliceEnv} is not k/n with 1 ≤ k ≤ n` : null;
/** The screens this run visits in each cell. */
export const sliceScreens = slice && !sliceError ? runScreens.filter((_, i) => i % slice.n === slice.k - 1) : runScreens;
/** Part of a results file name, so the slices' files never collide when CI merges them. */
export const sliceTag = slice && !sliceError ? `--slice-${slice.k}-of-${slice.n}` : '';
