import { createMcpHandler } from 'agents/mcp/server';
import { McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import pkg from '../../package.json';
import { ACCESS_TOKEN, userFromTokenHash, type AuthUser } from '../auth/session';
import { sha256Hex } from '../auth/crypto';
import type { Env } from '../env';
import { userFromGrant } from '../oauth/connections';
import instructions from './instructions.md';
import { runValidated, TOOLS, type ToolCtx } from './tools';

// /mcp (spec §2, §8): Streamable HTTP, stateless, through the Cloudflare
// `agents` package's createMcpHandler (agents/mcp/server, MCP SDK v2
// @modelcontextprotocol/server). Its default serves 2025-era clients (Claude
// Code, Codex, Cursor, the Claude app today) on the stateless legacy lane and
// 2026-07-28 clients on the modern one; every request gets a fresh McpServer.
//
// The OAuth provider (oauth/provider.ts) checks the bearer first and passes the
// grant's props: {kind: 'oauth', userId} for an OAuth access token, or
// {kind: 'token', hash} for an `ern_` access token (resolveExternalToken).
// Here the person is read fresh from D1 on every call, so a revoked token, a
// revoked connection or a disabled account is refused at once.

/** What the provider hands the MCP handler in ctx.props. */
export type McpProps = { kind: 'oauth'; userId: string } | { kind: 'token'; hash: string };

/** The caller of each request in flight, keyed by the Request the factory is handed back. */
const callers = new WeakMap<Request, ToolCtx>();

/** A fresh server for one request, its tools bound to that request's caller. */
function buildServer({ requestInfo }: McpRequestContext): McpServer {
  const ctx = requestInfo && callers.get(requestInfo);
  if (!ctx) throw new Error('MCP request without a caller');
  const server = new McpServer({ name: 'ErNation', version: pkg.version }, { instructions, capabilities: { tools: {} } });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: { title: tool.title, ...tool.annotations } },
      (args: unknown) => runValidated(tool, ctx, args),
    );
  }
  return server;
}

const handler = createMcpHandler(buildServer, { route: '/mcp', corsOptions: false });

/** The OAuth grant id inside a provider access token (`userId:grantId:secret`). */
const grantIdOf = (token: unknown) => (typeof token === 'string' ? token.split(':')[1] ?? '' : '');

/** The caller behind the props the provider verified, read fresh from D1; null when refused now. */
async function callerOf(db: D1Database, props: McpProps | undefined, auth: { token?: unknown } | undefined): Promise<AuthUser | null> {
  if (props?.kind === 'token') return userFromTokenHash(db, props.hash);
  if (props?.kind === 'oauth') return userFromGrant(db, props.userId, grantIdOf(auth?.token));
  return null;
}

/** 401 that sends the client back to authorization (RFC 6750 / RFC 9728). */
function invalidToken(origin: string) {
  return new Response(JSON.stringify({ error: 'invalid_token', error_description: 'The connection was revoked or the account is disabled.' }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'www-authenticate': `Bearer error="invalid_token", error_description="Connection revoked", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    },
  });
}

/** The provider's apiHandler for /mcp. */
export const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: McpProps; auth?: { token?: unknown } }): Promise<Response> {
    const origin = new URL(request.url).origin;
    const me = await callerOf(env.DB, ctx.props, ctx.auth);
    if (!me) return invalidToken(origin);
    callers.set(request, { db: env.DB, me, origin });
    return handler(request, env, ctx);
  },
};

/** resolveExternalToken: an `ern_` access token becomes props the MCP handler resolves (no D1 call here). */
export async function resolveAccessToken({ token, request }: { token: string; request: Request }) {
  if (!ACCESS_TOKEN.test(token)) return null;
  const props: McpProps = { kind: 'token', hash: await sha256Hex(token) };
  return { props, audience: `${new URL(request.url).origin}/mcp` };
}
