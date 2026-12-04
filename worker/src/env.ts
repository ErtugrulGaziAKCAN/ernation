import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { AuthUser } from './auth/session';
import type { Workspace } from './databases/workspace-do';
import type { Files } from './files/files-do';
import type { PageRoom } from './rooms/page-room';
import type { SqlRunner } from './sql/runner';

export interface Env {
  DB: D1Database;
  /** Worker secret; lets the very first owner invite be created while `users` is empty. */
  BOOTSTRAP_SECRET?: string;
  /**
   * Worker secret (`wrangler secret put FILE_URL_SECRET`, ≥ 32 characters): the key of the signed,
   * hour-long file addresses tools and /v1 give out (files/signed.ts, P7-R76). Without it only a
   * development host signs, with a development key.
   */
  FILE_URL_SECRET?: string;
  /** Google OAuth client (Worker secrets); Google sign-in is off while either is missing. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** The OAuth provider's store (grants, tokens, registered clients) for the MCP connector. */
  OAUTH_KV: KVNamespace;
  /** Set by the OAuth provider on requests it hands to the app (the consent page, connection revoke). */
  OAUTH_PROVIDER?: OAuthHelpers;
  /** One live Yjs room per page (rooms/page-room.ts), addressed by page id. */
  PAGE_ROOM: DurableObjectNamespace<PageRoom>;
  /** Images and attachments in 1 MB chunks (files/files-do.ts): one instance, `filesStub`. */
  FILES: DurableObjectNamespace<Files>;
  /** The one object that owns every database write (databases/workspace-do.ts): `workspace(env)`. */
  WORKSPACE: DurableObjectNamespace<Workspace>;
  /**
   * MCP `query` mode `sql`: the SqlRunner class of the separate Worker `ernation-sql` (src/sql/runner.ts,
   * worker/wrangler.sql.jsonc; `script_name` binding, review round 3 P7-R110: SQL runs in its own
   * isolate, never next to the Workspace DO). An in-memory SQLite per call, one object per caller
   * (`idFromName('sql:' + caller id)`), called only by the Workspace DO. Stores nothing.
   */
  SQL_RUNNER: DurableObjectNamespace<SqlRunner>;
  /** Room timing overrides in ms (rooms/timing.ts). Production sets none; only e2e shortens them via `.dev.vars`. */
  ROOM_FLUSH_MS?: string;
  /** Worker secret (Plan 9 Task 6): `on` while a backup is restored into this database; implies maintenance and opens the restore routes. */
  RESTORE_MODE?: string;
  /** Tests only: pages one import discard call deletes (default DISCARD_BATCH, import/routes.ts). */
  IMPORT_DISCARD_BATCH?: string;
  /** Tests only: the discard's daily D1 caps (DISCARD_DAY_WRITES, DISCARD_DAY_READS). */
  IMPORT_DISCARD_DAY_WRITES?: string;
  IMPORT_DISCARD_DAY_READS?: string;
  ROOM_SNAPSHOT_IDLE_MS?: string;
  ROOM_SNAPSHOT_MAX_MS?: string;
  ROOM_RECHECK_MS?: string;
  /** The workspace's IANA time zone for write-time formulas and rollups (wrangler.jsonc vars; Europe/Istanbul when unset or invalid). */
  WORKSPACE_TZ?: string;
  /** 'off' (worker tests): the Workspace DO does not start the backfill by itself after a deploy (`kickBackfill`). */
  BACKFILL_AUTOSTART?: string;
  /** How long a live database socket stays open before the Workspace DO closes it (ms; 3,600,000 when unset, P4-R43). */
  DB_LIVE_MAX_MS?: string;
  /**
   * Workers Rate Limiting (wrangler.jsonc `ratelimits`): 180 calls a minute per access token or
   * OAuth connection on /v1, /api and /mcp; web sessions are not limited (spec §7, P7-R34).
   */
  API_LIMIT: RateLimit;
  /**
   * Set per request by the rate limit (rate-limit.ts): whoever authenticates the request's
   * credential (requireUser, the /v1 door, /mcp) sets `proven`, and only then does the limiter
   * count the credential as one that proves someone (review m1). Not a binding.
   */
  AUTH_PROOF?: { proven: boolean };
  /**
   * SHA-256 (lowercase hex) of the backup key `erb_…` (Worker secret, Plan 9). Unset: the backup
   * door (`/api/backup`) does not exist and answers as an unknown route.
   */
  BACKUP_KEY_SHA256?: string;
  /** The next backup key's hash during a rotation (P9-R82); the door takes either. */
  BACKUP_KEY_SHA256_NEXT?: string;
}

/** `lang` is set by the /v1 door from Accept-Language (Notion-shaped labels such as an inaccessible page's). */
export type AppEnv = { Bindings: Env; Variables: { user?: AuthUser; lang?: 'tr' | 'en' } };
