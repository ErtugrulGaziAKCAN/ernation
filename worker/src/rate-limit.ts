import { getPath } from 'hono/utils/url';
import { sha256Hex } from './auth/crypto';
import { errorBody } from './auth/http';
import { bearerToken, OAUTH_BEARER } from './auth/session';
import type { Env } from './env';
import { notionErrorResponse } from './v1/errors';

// The agents' rate limit (Plan 7 Task 1; spec §7 "İstek sınırı", P7-R34/F27), run by index.ts
// serve() before the OAuth provider and before anything reads D1 (Workers Rate Limiting, API_LIMIT):
// - 180 calls a minute per access token or OAuth connection on /v1, /api and /mcp; web sessions
//   and anonymous calls are not limited (sessions are people; sign-in has its own backoff);
// - credentials that prove no one (a made-up `ern_…` or OAuth token: each would otherwise be a
//   fresh bucket, and each costs a D1 lookup) share one bucket per client address: every 401 such
//   a call gets counts against `bad:<CF-Connecting-IP>` (review m1). Once that bucket is spent,
//   this isolate refuses that address's credentials for a minute before any D1 read, except the
//   ones it has already seen authenticate (`env.AUTH_PROOF`, set by whoever authenticated them).

/** Paths whose agent callers are rate limited (spec §7 "İstek sınırı"). */
const LIMITED = /^\/(?:v1|api|mcp)(?:\/|$)/;
const MINUTE = 60_000;
/** Entries each isolate keeps (oldest dropped first): addresses refused, credentials seen proving someone. */
const MEMO_MAX = 1000;

/** Address → until when its unproven credentials are refused here. */
const blocked = new Map<string, number>();
/** Rate keys this isolate has seen authenticate (insertion order = age). */
const proven = new Set<string>();

/** Adds (or refreshes) `k`, dropping the oldest entry beyond MEMO_MAX. */
function remember<K>(m: Map<K, number> | Set<K>, k: K, v = 0): void {
  m.delete(k);
  if (m.size >= MEMO_MAX) m.delete(m.keys().next().value as K);
  if (m instanceof Map) m.set(k, v);
  else m.add(k);
}

/**
 * The rate-limit key of an agent's request: an access token is keyed `t:` + the first 32 hex
 * digits of its SHA-256 (the token itself never reaches the counter), an OAuth access token
 * (`userId:grantId:secret`) by its `userId:grantId`; null when the call is not limited.
 */
export async function rateKey(request: Request, path: string): Promise<string | null> {
  if (!LIMITED.test(path)) return null;
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const token = bearerToken(header);
  if (token !== null) return `t:${(await sha256Hex(token)).slice(0, 32)}`;
  if (!OAUTH_BEARER.test(header)) return null;
  const [userId, grantId] = header.replace(/^\S+[\t ]+/, '').split(':');
  return `${userId}:${grantId}`;
}

/** The 429: Notion's error object on /v1, ErNation's JSON elsewhere. */
export function rateLimited(path: string): Response {
  if (path === '/v1' || path.startsWith('/v1/')) return notionErrorResponse(429, 'rate_limited', undefined, { 'retry-after': '60' });
  return new Response(JSON.stringify(errorBody('rate_limited')), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store', 'retry-after': '60' },
  });
}

/**
 * Serves `request` through `next` within the limits: a refusal (429) when the credential's bucket
 * or its address's failure bucket is spent, else `next`'s answer, whose 401 counts against the
 * address. The path is the one Hono routes (percent-decoded: `/%61pi/…` is `/api/…`).
 */
export async function withRateLimit(request: Request, env: Env, next: (env: Env) => Promise<Response>): Promise<Response> {
  const path = getPath(request);
  const key = await rateKey(request, path);
  if (key === null) return next(env);
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const now = Date.now();
  const until = blocked.get(ip);
  if (until !== undefined) {
    if (until > now && !proven.has(key)) return rateLimited(path);
    if (until <= now) blocked.delete(ip);
  }
  if (!(await env.API_LIMIT.limit({ key })).success) return rateLimited(path);
  // Proven only when something authenticated the credential (requireUser, the /v1 door, /mcp): an
  // answer that never looked at it (/api/health, a 404, a /v1 400) proves nothing (review m1).
  const proof = { proven: false };
  const res = await next({ ...env, AUTH_PROOF: proof });
  if (proof.proven) remember(proven, key);
  if (res.status !== 401) return res;
  // A credential that proves no one: one bucket per address, not one per made-up credential.
  if ((await env.API_LIMIT.limit({ key: `bad:${ip}` })).success) return res;
  remember(blocked, ip, now + MINUTE);
  return rateLimited(path);
}
