import { HTTPException } from 'hono/http-exception';

/** Throw a JSON error response `{"error": message}`. */
export function fail(status: number, message: string, headers: Record<string, string> = {}): never {
  throw new HTTPException(status as 400, {
    res: new Response(JSON.stringify({ error: message }), {
      status,
      headers: { 'content-type': 'application/json; charset=UTF-8', ...headers },
    }),
  });
}

export const ROLES = ['owner', 'membership_admin', 'member', 'guest'] as const;
export type Role = (typeof ROLES)[number];

/** Trimmed, lower-cased email, or null when it does not look like one. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

/** A display name without control characters, at most 100 code points (emoji stay whole); null if empty. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = Array.from(v.replace(/\p{Cc}/gu, '').trim()).slice(0, 100).join('').trim();
  return n || null;
}
