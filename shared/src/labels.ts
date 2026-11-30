// Labels (titles, names) as the Worker and the database model accept them: invisible characters
// dropped, trimmed, counted in code points. One implementation for both sides.

/** The longest page or row title (`pages.title`), in code points. */
export const MAX_TITLE = 2000;

/** Drops control (Cc) and format (Cf, e.g. bidi overrides) characters, keeping U+200D so ZWJ emoji stay whole. */
export function stripInvisible(v: string): string {
  return v.replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '‍' ? ch : ''));
}

/** Text without control characters, trimmed; null when empty or longer than `max` code points. */
export function cleanLabel(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const n = stripInvisible(v).trim();
  return n && Array.from(n).length <= max ? n : null;
}
