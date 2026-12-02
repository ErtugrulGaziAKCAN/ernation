import { createMcpHandler } from 'agents/mcp/server';
import { McpServer, preloadSchemas, type McpRequestContext } from '@modelcontextprotocol/server';
import pkg from '../../package.json';
import { ACCESS_TOKEN, userFromTokenHash, type AuthUser } from '../auth/session';
import { sha256Hex } from '../auth/crypto';
import { errorBody } from '../auth/http';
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

/**
 * The caller of each request in flight, keyed by the Request object. This
 * relies on `agents` 0.33.0 (createStatelessMcpHandler) and
 * @modelcontextprotocol/server 2.4.0 passing the very Request we hand the
 * handler to the factory as `requestInfo`, on both the legacy and the modern
 * lane (checked in their dist code). If a future version clones the request,
 * buildServer throws (every MCP test fails) rather than serving anyone
 * without a caller; re-check this on every upgrade of those two packages.
 */
const callers = new WeakMap<Request, ToolCtx>();

type StdSchema = { '~standard': { version: 1; vendor: string; validate: (v: unknown, o?: unknown) => unknown; jsonSchema: { input: (o: unknown) => unknown; output: (o: unknown) => unknown } } };

/**
 * The tool's zod schema with its JSON Schema computed once per isolate (on the
 * first tools/list) instead of on every request: the SDK reads
 * `~standard.jsonSchema` for tools/list and `~standard.validate` for
 * tools/call, and both are kept from zod.
 */
function cachedSchema(schema: unknown) {
  const std = (schema as StdSchema)['~standard'];
  let input: unknown;
  let output: unknown;
  return {
    '~standard': {
      version: std.version,
      vendor: std.vendor,
      validate: (v: unknown, o?: unknown) => std.validate(v, o),
      jsonSchema: { input: (o: unknown) => (input ??= std.jsonSchema.input(o)), output: (o: unknown) => (output ??= std.jsonSchema.output(o)) },
    },
  };
}
const WIRE_SCHEMAS = new Map(TOOLS.map((t) => [t.name, cachedSchema(t.inputSchema)]));

// Warm-up at isolate start (counted against the startup limit, not a request's
// 10 ms): the SDK builds its protocol schemas lazily and our tools' JSON
// Schemas are computed on first use; without this the first MCP request of an
// isolate measured ~20 ms of CPU (worker/bench/mcp-cpu.mjs).
preloadSchemas();
for (const s of WIRE_SCHEMAS.values()) s['~standard'].jsonSchema.input({ target: 'draft-2020-12' });

/** A fresh server for one request, its tools bound to that request's caller. */
function buildServer({ requestInfo }: McpRequestContext): McpServer {
  const ctx = requestInfo && callers.get(requestInfo);
  if (!ctx) throw new Error('MCP request without a caller');
  const server = new McpServer({ name: 'ErNation', version: pkg.version }, { instructions, capabilities: { tools: {} } });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: WIRE_SCHEMAS.get(tool.name) as typeof tool.inputSchema, annotations: { title: tool.title, ...tool.annotations } },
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
  let user: AuthUser | null = null;
  if (props?.kind === 'token') user = await userFromTokenHash(db, props.hash);
  else if (props?.kind === 'oauth') user = await userFromGrant(db, props.userId, grantIdOf(auth?.token));
  return user?.status === 'pending' ? null : user;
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

/** A JSON array body larger than this is refused as a batch without being parsed. */
const MAX_BATCH_PEEK = 300 * 1024;

/**
 * True when a POST body is a JSON-RPC batch of more than one message. The 2025-03-26 lane
 * accepts batches; one request would then run many tool calls, past the per-call caps that keep
 * a request within the Worker's 10 ms (create-pages 20 pages, move-pages 3, 200,000 characters).
 * It peeks at a copy of the body: the first non-whitespace byte tells an object (not a batch;
 * nothing more is read or decoded here) from an array. An array over 300 KB counts as a batch
 * without parsing; a smaller one is decoded once and its messages counted.
 */
async function isBatch(request: Request): Promise<boolean> {
  if (request.method !== 'POST' || !request.body) return false;
  const reader = request.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let array: boolean | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (array === null) {
        let i = 0;
        while (i < value.length && (value[i] === 0x20 || value[i] === 0x09 || value[i] === 0x0a || value[i] === 0x0d)) i++;
        if (i === value.length) continue;
        array = value[i] === 0x5b; // '['
        if (!array) return false;
      }
      size += value.byteLength;
      if (size > MAX_BATCH_PEEK) return true;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (!array) return false;
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return Array.isArray(v) && v.length > 1;
  } catch {
    return false; // the SDK answers a parse error itself
  }
}

/** JSON-RPC 2.0 "Invalid Request" for a batch. */
function batchRefused(): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches of more than one JSON-RPC message are not supported; send one message per request.' } }), {
    status: 400,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** The provider's apiHandler for /mcp. */
export const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: McpProps; auth?: { token?: unknown } }): Promise<Response> {
    const origin = new URL(request.url).origin;
    try {
      if (await isBatch(request)) return batchRefused();
      const me = await callerOf(env.DB, ctx.props, ctx.auth);
      if (!me) return invalidToken(origin);
      if (env.AUTH_PROOF) env.AUTH_PROOF.proven = true; // the rate limit may trust this credential now
      callers.set(request, { db: env.DB, me, origin, env, waitUntil: (p) => ctx.waitUntil(p) });
      return await handler(request, env, ctx);
    } catch (e) {
      // D1 down while resolving the caller, or a failure the SDK let through: JSON, never the platform's page.
      console.error(e);
      return new Response(JSON.stringify(errorBody('unexpected')), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
  },
};

/** resolveExternalToken: an `ern_` access token becomes props the MCP handler resolves (no D1 call here). */
export async function resolveAccessToken({ token, request }: { token: string; request: Request }) {
  if (!ACCESS_TOKEN.test(token)) return null;
  const props: McpProps = { kind: 'token', hash: await sha256Hex(token) };
  return { props, audience: `${new URL(request.url).origin}/mcp` };
}
