import { BLOCK_COLORS } from './blocks/spec';

// The palette of page icons and covers (Plan 3 Task 9), shared by the Worker's checks
// (worker/src/pages/write.ts) and the web app's pickers (web/src/page/icons.ts, covers.ts).

/** Colours of a Lucide page icon (`icon:<name>:<colour>`): the surrounding text colour or a block colour. */
export const ICON_COLORS = ['default', ...BLOCK_COLORS] as const;
export type IconColor = (typeof ICON_COLORS)[number];

/** Colour covers (`color:<name>`): the block colours and teal. */
export const COVER_COLORS = [...BLOCK_COLORS, 'teal'] as const;
export type CoverColor = (typeof COVER_COLORS)[number];

/** Gradient covers are `gradient:1` … `gradient:<COVER_GRADIENT_COUNT>`. */
export const COVER_GRADIENT_COUNT = 6;
