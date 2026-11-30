import { OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import type { Env } from '../env';
import { ACCESS_TOKEN } from '../auth/session';
import { sha256Hex } from '../auth/crypto';
import type { McpProps } from '../mcp/server';
import { grantAlive } from './connections';

// OAuth 2.1 for the MCP connector (spec §2, §8): @cloudflare/workers-oauth-provider
// in its combined form (one Worker is both the authorization server and the
// /mcp resource). It owns /token, /register (dynamic client registration) and
// the /.well-known metadata; /authorize is ErNation's consent page
// (oauth/authorize.ts) in the default handler, which is the whole Hono app.
//
// /mcp takes both credentials at one address: an OAuth access token from this
// provider, or an `ern_` access token (resolveExternalToken; the provider never
// looks it up in KV because it lacks the provider's userId:grantId:secret shape).
//
// The resource is the request's own origin + /mcp, so the same code serves
// https://ernation.chairman-atlas.workers.dev, `wrangler dev` on localhost and
// the tests; one provider per origin is built lazily and kept. Its helpers
// (env.OAUTH_PROVIDER) are bound to that origin, so index.ts hands each request
// its own env copy for the provider to set them on (tested with two hostnames).
//
// KV (OAUTH_KV, free plan: 1,000 writes, 1,000 deletes, 1,000 lists and
// 100,000 reads a day), measured in test/oauth.test.ts: a client registration
// is 1 write; the consent page 1; Allow 1 write, 1 delete and 1 list (earlier
// grants of the same client are revoked); the code exchange 2 writes; a refresh
// 2 writes; an /mcp call with an OAuth token 1 read and with an `ern_` token
// none. Access tokens live 8 hours, so a connection used all day refreshes
// about once a day; revocation does not wait for expiry because every /mcp
// call and every refresh checks D1 (oauth_grants).

const ACCESS_TOKEN_TTL = 8 * 3600;
const GRANT_TTL = 30 * 86_400;

/**
 * The MCP connector (mcp/server.ts: zod tool schemas, the SDK, its schema warm-up) is loaded by the
 * first /mcp request of an isolate, not at isolate start: wrangler bundles `import()` into the same
 * file, but esbuild wraps the module and runs its top level on the first call, so /api/health and
 * the rest of the API do not pay for it (Plan 4 Task 0; measured with scripts/startup-profile.mjs).
 */
let mcpModule: Promise<typeof import('../mcp/server')> | undefined;
const loadMcp = () => (mcpModule ??= import('../mcp/server'));

const mcpApi = { fetch: async (...a: Parameters<typeof import('../mcp/server').mcpApi.fetch>) => (await loadMcp()).mcpApi.fetch(...a) };

/** resolveExternalToken: an `ern_` access token becomes props the MCP handler resolves (no D1 call here). */
async function resolveAccessToken({ token, request }: { token: string; request: Request }) {
  if (!ACCESS_TOKEN.test(token)) return null;
  const props: McpProps = { kind: 'token', hash: await sha256Hex(token) };
  return { props, audience: `${new URL(request.url).origin}/mcp` };
}

const providers = new Map<string, OAuthProvider<Env>>();

export function providerFor(origin: string, app: ExportedHandler<Env>): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcpApi as unknown as ExportedHandler<Env> & Pick<Required<ExportedHandler<Env>>, 'fetch'>,
      defaultHandler: app,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      accessTokenTTL: ACCESS_TOKEN_TTL,
      refreshTokenTTL: GRANT_TTL,
      // A connection lives while it is used and ends after 30 idle days.
      refreshTokenIdleTTL: GRANT_TTL,
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'ErNation' },
      resolveExternalToken: resolveAccessToken,
      // A revoked connection or a disabled account gets no new tokens (and the grant is dropped).
      tokenExchangeCallback: async ({ grantType, userId, grantId, env }) => {
        if (grantType !== 'authorization_code' && grantType !== 'refresh_token') return;
        if (!(await grantAlive(env.DB, userId, grantId))) throw new OAuthError('invalid_grant', { description: 'The connection was revoked.' });
      },
    });
    // Only the Worker's own hostnames reach it; the cap just keeps the cache small whatever comes.
    if (providers.size < 8) providers.set(origin, p);
  }
  return p;
}
