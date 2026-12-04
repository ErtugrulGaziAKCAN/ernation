import { app, unexpected } from './app';
import { purgeDesktopHandoffs } from './auth/desktop';
import { purgeAuthLeftovers } from './auth/session';
import { withRateLimit } from './rate-limit';
import type { Env } from './env';
import { recountFilesBytes } from './files/routes';
import { purgeArchivedNotifications } from './inbox/inbox';
import { backupWatch } from './backup/report';
import { thinHistory } from './history/thin';
import { CRON_SUBREQUESTS, cronD1Calls } from './cron-budget';
import { cleanupLinkedViews, isCleanupDay } from './databases/linked-cleanup';
import { purgeTrash } from './pages/write';
import { workspace as workspaceDo } from './databases/stub';
import { DRAIN_D1_CALLS, drainRoomPurges } from './rooms/purge';
import { purgePendingSignups } from './users/signups';
import { purgeExpiredUploads } from './v1/file-uploads';
import { maintenanceOn } from './maintenance';
import { purgeOldGrants } from './oauth/connections';
import { providerFor } from './oauth/provider';
import { purgeRegisterQuota, registerAllowed, registerRefused } from './oauth/register-cap';

export { PageRoom } from './rooms/page-room';
export { Files } from './files/files-do';
export { Workspace } from './databases/workspace-do';

/**
 * Every request goes through the OAuth provider (oauth/provider.ts): it serves
 * /token, /register, /.well-known/oauth-* and /mcp, and hands everything else
 * (the REST API, /auth, /authorize) to the Hono app unchanged.
 */
const appHandler: ExportedHandler<Env> = { fetch: (req, env, ctx) => app.fetch(req, env, ctx) };

/**
 * Outside Hono (the registration cap, the provider, /mcp) an uncaught error
 * would be the platform's bare error page; callers get the same 500 as inside.
 */
async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    return await serve(request, env, ctx);
  } catch (e) {
    console.error(e);
    return unexpected(request);
  }
}

async function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // The agents' rate limit wraps everything after it, before anything reads D1 (rate-limit.ts).
  return withRateLimit(request, env, (limited) => route(request, limited, ctx));
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  // Unauthenticated client registration spends KV writes: capped per address and per day first.
  if (url.pathname === '/register' && request.method === 'POST') {
    const verdict = await registerAllowed(env.DB, request.headers.get('cf-connecting-ip') ?? 'unknown');
    if (!verdict.ok) return registerRefused(verdict.retryAfter);
  }
  // The provider sets its helpers (env.OAUTH_PROVIDER: consent, revoke) only when env has none, and
  // workerd hands every request of an isolate the same env object: without a copy per request, a
  // second hostname (a preview URL, a custom domain) would get the first hostname's helpers and
  // bind its grants to the wrong /mcp. The copy is shallow (bindings are shared, not cloned).
  const requestEnv: Env = { ...env, OAUTH_PROVIDER: undefined };
  return providerFor(url.origin, appHandler).fetch(request, requestEnv, ctx);
}

// Pure computation a fresh isolate's first request would otherwise do, done at global scope (the
// startup limit counts it, not the 10 ms of a request; Plan 4 Task 0, ruling P4-R58). Hono compiles
// its route matcher (SmartRouter picks a router, RegExpRouter builds its regexes) on the first match:
// ~1.5 ms of CPU in Node. Nothing here may create a Response, fetch, use crypto randomness or a timer:
// workerd refuses those at global scope ("Disallowed operation called within global scope").
// Measured by scripts/first-request.mjs.
try {
  app.router.match('GET', '/api/health');
  // The OAuth provider validates its options and sets up its classes in its constructor (~0.7 ms);
  // it takes one of providerFor's 8 cached slots for a made-up origin.
  providerFor('https://warm-up.invalid', appHandler);
} catch (e) {
  console.error(e);
}

export default {
  fetch: handleFetch,
  /**
   * Daily cron (wrangler.jsonc triggers): empties trash older than 30 days, drops expired sessions,
   * stale login backoff rows, past days' registration counters (register_quota), OAuth
   * connection rows revoked or expired long ago, old pending sign-ups, expired desktop
   * handoff codes, and empties the rooms and the stored files of pages the trash purge deleted
   * (queued; as many rooms a run as the 50 subrequests leave after every other job's D1 calls and
   * one Files call per shard, the rest by the next runs), recounts the file quota `files_bytes`
   * and each shard's bytes from the `files` rows (a drift from a failed rollback lasts a day at
   * most), and thins version history while D1 is above 70 % of its size limit (history/thin.ts);
   * on Mondays it deletes linked views whose block left its host's body (databases/linked-cleanup.ts);
   * it starts the Workspace DO's search backfill while `meta.backfill` is not done (P6-R63), it
   * deletes notifications archived more than 180 days ago (F48), and it drops staged uploads
   * (/v1/file_uploads) an hour old and never attached, with their chunks; and it tells the owners
   * when the nightly backup or the restore drill has gone stale (Plan 9 Task 3, backup/report.ts).
   * The room purge runs after the others, so their D1 calls are spent when it takes its share.
   * Each purge runs on its own: one failing is logged and the others still run; the run then
   * fails so the dashboard shows it.
   */
  async scheduled(controller, env) {
    const now = controller.scheduledTime;
    // The owner's maintenance (P8-R105): during a rollback every job here writes (purges, recounts, the
    // relation cleanup from the Workspace DO's stale cache, the backfill), so none runs; tomorrow's does.
    if (await maintenanceOn(env.DB)) {
      console.log(JSON.stringify({ event: 'CRON_SKIPPED_MAINTENANCE' }));
      return;
    }
    // The Files calls the upload purge makes (one per shard holding an expired upload): the room purges get 50 less them too.
    let uploadFiles = 0;
    const purges = [
      // The rows it deleted leave other rows' relation values (one Workspace DO call when there are any).
      ['trash', async () => {
        const { rows } = await purgeTrash(env.DB, now);
        if (rows.length) await workspaceDo(env).purgedRows(rows);
      }],
      ['auth leftovers', () => purgeAuthLeftovers(env.DB, now)],
      ['register counters', () => purgeRegisterQuota(env.DB, now)],
      ['oauth grants', () => purgeOldGrants(env.DB, now)],
      ['pending sign-ups', () => purgePendingSignups(env.DB, now)],
      ['desktop handoffs', () => purgeDesktopHandoffs(env.DB, now)],
      ['files quota', () => recountFilesBytes(env.DB)],
      ['history thinning', () => thinHistory(env.DB, now)],
      // Weekly (Mondays): linked views whose block left its host's body (F15).
      ['linked views', () => (isCleanupDay(now) ? cleanupLinkedViews(env, now) : Promise.resolve(0))],
      // The search backfill (P6-R63): started after migration 0022, and started again daily while it is not done.
      ['search backfill', () => workspaceDo(env).startBackfill()],
      // Archived notifications older than 180 days (Plan 6 Task 7, F48).
      ['notifications', () => purgeArchivedNotifications(env.DB, now)],
      // Staged uploads (/v1/file_uploads) an hour old and never attached: their chunks and reservations.
      ['file uploads', () => purgeExpiredUploads(env, now, (n) => (uploadFiles = n))],
      // Plan 9 Task 3: a nightly backup not done for 36 h or a restore drill not done for 35 days
      // becomes an item in the owners' Inbox; backup_runs rows older than 400 days go.
      ['backup watch', () => backupWatch(env, now)],
    ] as const;
    const first = await Promise.allSettled(purges.map(([, run]) => run()));
    const last = await Promise.allSettled([drainRoomPurges(env, now, CRON_SUBREQUESTS - (cronD1Calls() - DRAIN_D1_CALLS) - uploadFiles)]);
    const names = [...purges.map(([name]) => name), 'room storage'];
    const results = [...first, ...last];
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [[names[i]!, r.reason] as const] : []));
    for (const [name, reason] of failed) console.error(`cron purge "${name}" failed`, reason);
    if (failed.length) throw new AggregateError(failed.map(([, reason]) => reason), `cron: ${failed.map(([name]) => name).join(', ')} failed`);
  },
} satisfies ExportedHandler<Env>;
