// Integration token capabilities (Plan 7 Task 1; spec §7 "Erişim anahtarı"): Notion's capability
// names, held per access token. A token still acts as its person; a capability only narrows what
// it may do with that person's rights. Web sessions and OAuth connections hold every capability;
// a token minted before migration 0028 holds every capability too (the column's default).

export const CAPABILITIES = ['read_content', 'update_content', 'insert_content', 'read_comments', 'insert_comments', 'read_user_info', 'read_user_email'] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const ALL_CAPABILITIES: readonly Capability[] = CAPABILITIES;

const KNOWN = new Set<string>(CAPABILITIES);
export const isCapability = (v: unknown): v is Capability => typeof v === 'string' && KNOWN.has(v);

/**
 * A capability list as a token may hold it: a non-empty array of known names, no duplicates,
 * and `read_user_email` only together with `read_user_info` (as Notion's user-capability radio).
 * The list is returned in the canonical order of CAPABILITIES.
 */
export function validateCapabilities(input: unknown): { ok: true; caps: Capability[] } | { ok: false } {
  if (!Array.isArray(input) || input.length === 0 || input.length > CAPABILITIES.length) return { ok: false };
  const seen = new Set<Capability>();
  for (const v of input) {
    if (!isCapability(v) || seen.has(v)) return { ok: false };
    seen.add(v);
  }
  if (seen.has('read_user_email') && !seen.has('read_user_info')) return { ok: false };
  return { ok: true, caps: CAPABILITIES.filter((c) => seen.has(c)) };
}
