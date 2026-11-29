/**
 * Fold text for search: İ, I and ı all become i, then lower-case, NFKD, and
 * strip combining marks (U+0300-U+036F). Emoji and other symbols are kept.
 * Apply to both the stored search copies and the user's query.
 */
export function normalizeForSearch(s: string): string {
  return s
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}
