import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { AuthUser } from './auth/session';

export interface Env {
  DB: D1Database;
  /** Worker secret; lets the very first owner invite be created while `users` is empty. */
  BOOTSTRAP_SECRET?: string;
  /** Google OAuth client (Worker secrets); Google sign-in is off while either is missing. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** The OAuth provider's store (grants, tokens, registered clients) for the MCP connector. */
  OAUTH_KV: KVNamespace;
  /** Set by the OAuth provider on requests it hands to the app (the consent page, connection revoke). */
  OAUTH_PROVIDER?: OAuthHelpers;
}

export type AppEnv = { Bindings: Env; Variables: { user?: AuthUser } };
