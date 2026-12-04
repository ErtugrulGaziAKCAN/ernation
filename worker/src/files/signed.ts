import { hmacSha256, textEqual, toBase64url } from '../auth/crypto';
import { fail } from '../auth/http';
import type { Env } from '../env';

// Signed file addresses (Plan 7 Task 7 review round 1, P7-R76): like Notion's file URLs, an address
// a tool or a /v1 file object gives out works for an hour without any credential, so a client that
// cannot send an access token (the Claude app's OAuth connector) can download it. It is
// `/api/files/<page>/<file>?exp=<ms>&sig=<HMAC-SHA256(key, "file:<page>/<file>:<exp>")>`; the
// download route checks the signature, the expiry, and that the file is still that page's (a file
// moved, purged or staged again is refused). The key is the Worker secret FILE_URL_SECRET (set with
// `wrangler secret put FILE_URL_SECRET`, at least 32 characters). Without it, only a development
// host (localhost, *.localhost, *.test: wrangler dev, the e2e server and the tests) signs with a
// fixed development key; a production host signs nothing and refuses every signed address (P7-R89):
// the MCP tools that exist to give addresses answer 503 file_urls_unavailable, a /v1 answer gives
// each file object as null with `ernation_error: 'file_urls_unavailable'` (P7-R113).

/** How long a signed address works. */
export const SIGNED_FILE_MS = 3_600_000;
/** The development-only key (public: it is in this repository); never used on a production host. */
const DEV_KEY = 'ernation-development-only-file-url-key: never on a production host';
const FILE_PATH = /^\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A host only development reaches: production is never served under one of these names. */
function developmentHost(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.test');
}

/** The signing key for requests to `origin`: the Worker secret, the development key on a development host, else null. */
export function fileSigningKey(env: Env, origin: string): string | null {
  const secret = env.FILE_URL_SECRET;
  if (typeof secret === 'string' && secret.length >= 32) return secret;
  return developmentHost(origin) ? DEV_KEY : null;
}

const signature = async (key: string, page: string, file: string, exp: number) =>
  toBase64url(await hmacSha256(new TextEncoder().encode(key) as Uint8Array<ArrayBuffer>, `file:${page}/${file}:${exp}`));

export type SignedFile = { url: string; expiry_time: string };

/** Refuses with 503 file_urls_unavailable (logged) when `origin` may not sign: a production Worker without FILE_URL_SECRET (P7-R89). */
export function requireFileSigning(env: Env, origin: string): string {
  const key = fileSigningKey(env, origin);
  if (key !== null) return key;
  console.error('FILE_URL_SECRET_MISSING');
  return fail(503, 'file_urls_unavailable');
}

/**
 * The signed address of file `path` (`/api/files/<page>/<file>`) on `origin`, valid for an hour from
 * `now`. 503 file_urls_unavailable when no key may be used (`requireFileSigning`).
 */
export async function signFileUrl(env: Env, origin: string, path: string, now = Date.now()): Promise<SignedFile> {
  const m = FILE_PATH.exec(path);
  if (!m) throw new Error('not a file address');
  const key = requireFileSigning(env, origin);
  const exp = now + SIGNED_FILE_MS;
  return { url: `${origin.replace(/\/+$/, '')}${path}?exp=${exp}&sig=${await signature(key, m[1]!, m[2]!, exp)}`, expiry_time: new Date(exp).toISOString() };
}

/** Signed addresses of several files (one HMAC each), by path. */
export async function signFileUrls(env: Env, origin: string, paths: string[], now = Date.now()): Promise<Map<string, SignedFile>> {
  requireFileSigning(env, origin);
  const unique = [...new Set(paths)];
  const signed = await Promise.all(unique.map((p) => signFileUrl(env, origin, p, now)));
  return new Map(unique.map((p, i) => [p, signed[i]!]));
}

/**
 * Whether `exp` and `sig` sign file `file` of page `page` for a request to `origin` at `now`: the
 * signature matches (constant time) and the hour has not passed. The caller still checks the file.
 */
export async function verifyFileSignature(env: Env, origin: string, page: string, file: string, exp: string | undefined, sig: string | undefined, now = Date.now()): Promise<boolean> {
  const key = fileSigningKey(env, origin);
  if (key === null || exp === undefined || sig === undefined || !/^\d{1,15}$/.test(exp) || sig.length > 100) return false;
  const at = Number(exp);
  if (at <= now || at > now + SIGNED_FILE_MS + 60_000) return false;
  return textEqual(sig, await signature(key, page, file, at));
}

/** A NotionCtx's `signedFile`: the address of a file path signed in advance (`signFileUrls`), else none; null: no address can be given (P7-R113). */
export type FileSigner = (path: string) => SignedFile | null | undefined;

/** The signer of a host that may sign nothing (P7-R89): every file object of the answer is null with its error (P7-R113). Logged once per answer. */
export function unavailableSigner(): FileSigner {
  console.error('FILE_URL_SECRET_MISSING');
  return () => null;
}

/** The file path (`/api/files/<page>/<file>`) of a page column's `file:<page>/<file>` icon or cover; null for anything else. */
export function imageFilePath(v: string | null | undefined): string | null {
  return typeof v === 'string' && v.startsWith('file:') ? `/api/files/${v.slice('file:'.length)}` : null;
}

/**
 * The signer of a Notion-shaped answer naming file `paths` (Task 3/4 objects, P7-R76): each signed
 * once, in one pass; undefined when the answer names no file (no key needed then). A production host
 * without FILE_URL_SECRET (P7-R89) gets `unavailableSigner`: the answer still comes, each file
 * object null with its error (P7-R113).
 */
export async function fileSigner(env: Env, origin: string, paths: Iterable<string | null | undefined>): Promise<FileSigner | undefined> {
  const list = [...new Set([...paths].filter((p): p is string => typeof p === 'string' && FILE_PATH.test(p)))];
  if (list.length === 0) return undefined;
  if (fileSigningKey(env, origin) === null) return unavailableSigner();
  const signed = await signFileUrls(env, origin, list);
  return (path) => signed.get(path);
}
