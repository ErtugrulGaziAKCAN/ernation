import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { errorBody } from './auth/http';
import pkg from '../package.json';
import { shares, teamspaces } from './acl/routes';
import { auth } from './auth/routes';
import { purgeDesktopHandoffs } from './auth/desktop';
import { sha256Hex } from './auth/crypto';
import { bearerToken, OAUTH_BEARER, purgeAuthLeftovers } from './auth/session';
import { tokens } from './auth/tokens';
import type { AppEnv, Env } from './env';
import { content } from './content/routes';
import { threads } from './comments/routes';
import { linkedViews } from './databases/linked';
import { databases, resolve } from './databases/routes';
import { linkPreview } from './files/link-preview';
import { exportRoutes } from './export/routes';
import { files, recountFilesBytes } from './files/routes';
import { history } from './history/routes';
import { thinHistory } from './history/thin';
import { CRON_SUBREQUESTS, cronD1Calls } from './cron-budget';
import { cleanupLinkedViews, isCleanupDay } from './databases/linked-cleanup';
import { pages, tree } from './pages/routes';
import { previews } from './pages/previews';
import { purgeTrash } from './pages/write';
import { workspace as workspaceDo } from './databases/stub';
import { DRAIN_D1_CALLS, drainRoomPurges } from './rooms/purge';
import { rooms } from './rooms/routes';
import { search } from './search/routes';
import { invites } from './users/invites';
import { users } from './users/routes';
import { purgePendingSignups, signups } from './users/signups';
import { workspace } from './workspace';
import { authorize, unexpectedPage } from './oauth/authorize';
import { connections, purgeOldGrants } from './oauth/connections';
import { providerFor } from './oauth/provider';
import { purgeRegisterQuota, registerAllowed, registerRefused } from './oauth/register-cap';
import { notionErrorResponse, v1NotFound } from './v1/errors';
import { v1 } from './v1/routes';

export { PageRoom } from './rooms/page-room';
export { Files } from './files/files-do';
export { Workspace } from './databases/workspace-do';

const app = new Hono<AppEnv>();

// Known errors keep their status and JSON body; anything else is a 500 that
// does not leak the cause (it goes to the Worker log instead): JSON for API
// callers, an HTML page for the consent page's browser.
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return unexpected(c.req.raw);
});

/** The 500 for a failure nobody handled, in the caller's format. */
function unexpected(request: Request): Response {
  if (new URL(request.url).pathname === '/authorize') return unexpectedPage();
  return new Response(JSON.stringify(errorBody('unexpected')), {
    status: 500,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// Unknown /api and /auth routes answer in JSON like every other error there, unknown /v1 routes
// in Notion's error object (other paths are the web app's static files and never reach the Worker).
app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (path === '/v1' || path.startsWith('/v1/')) return v1NotFound();
  if (path.startsWith('/api/') || path.startsWith('/auth/')) return c.json(errorBody('not_found'), 404);
  return c.text('Not Found', 404);
});

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));
app.route('/auth', auth);
app.route('/api/tokens', tokens);
app.route('/api/connections', connections);
app.route('/api/users', users);
app.route('/api/invites', invites);
app.route('/api/signups', signups);
app.route('/api/workspace', workspace);
app.route('/api/teamspaces', teamspaces);
app.route('/api/pages/previews', previews);
app.route('/api/pages', shares);
app.route('/api/pages', pages);
app.route('/api/pages', content);
app.route('/api/pages', history);
app.route('/api/pages', threads);
app.route('/api/databases', databases);
app.route('/api/linked-views', linkedViews);
app.route('/api/resolve', resolve);
app.route('/api/search', search);
app.route('/api/rooms', rooms);
app.route('/api/files', files);
app.route('/api/link-preview', linkPreview);
app.route('/api/export', exportRoutes);
app.route('/api', tree);
app.route('/v1', v1);
app.route('/', authorize);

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

/** Paths whose agent callers are rate limited (spec §7 "İstek sınırı"). */
const LIMITED = /^\/(?:v1|api|mcp)(?:\/|$)/;

/**
 * The rate-limit key of an agent's request (P7-R34/F27): an access token is keyed `t:` + the first
 * 32 hex digits of its SHA-256 (the token itself never reaches the counter), an OAuth access token
 * (`userId:grantId:secret`) by its `userId:grantId`. Web sessions and anonymous calls give null:
 * they are not limited (sessions are people; sign-in has its own backoff).
 */
async function rateKey(request: Request, path: string): Promise<string | null> {
  if (!LIMITED.test(path)) return null;
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const token = bearerToken(header);
  if (token !== null) return `t:${(await sha256Hex(token)).slice(0, 32)}`;
  if (!OAUTH_BEARER.test(header)) return null;
  const [userId, grantId] = header.replace(/^\S+[\t ]+/, '').split(':');
  return `${userId}:${grantId}`;
}

/** The 429 of a caller over its 180 calls a minute: Notion's error object on /v1, ErNation's JSON elsewhere. */
function rateLimited(path: string): Response {
  if (path === '/v1' || path.startsWith('/v1/')) return notionErrorResponse(429, 'rate_limited', undefined, { 'retry-after': '60' });
  return new Response(JSON.stringify(errorBody('rate_limited')), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store', 'retry-after': '60' },
  });
}

async function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  // 180 calls a minute per access token or OAuth connection, before anything reads D1 (Workers Rate Limiting).
  const key = await rateKey(request, url.pathname);
  if (key !== null && !(await env.API_LIMIT.limit({ key })).success) return rateLimited(url.pathname);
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
   * and it starts the Workspace DO's search backfill while `meta.backfill` is not done (P6-R63).
   * The room purge runs after the others, so their D1 calls are spent when it takes its share.
   * Each purge runs on its own: one failing is logged and the others still run; the run then
   * fails so the dashboard shows it.
   */
  async scheduled(controller, env) {
    const now = controller.scheduledTime;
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
    ] as const;
    const first = await Promise.allSettled(purges.map(([, run]) => run()));
    const last = await Promise.allSettled([drainRoomPurges(env, now, CRON_SUBREQUESTS - (cronD1Calls() - DRAIN_D1_CALLS))]);
    const names = [...purges.map(([name]) => name), 'room storage'];
    const results = [...first, ...last];
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [[names[i]!, r.reason] as const] : []));
    for (const [name, reason] of failed) console.error(`cron purge "${name}" failed`, reason);
    if (failed.length) throw new AggregateError(failed.map(([, reason]) => reason), `cron: ${failed.map(([name]) => name).join(', ')} failed`);
  },
} satisfies ExportedHandler<Env>;
