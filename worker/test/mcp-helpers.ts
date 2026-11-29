import { SELF } from 'cloudflare:test';
import { expect } from 'vitest';
import { ORIGIN } from './helpers';

// A minimal MCP client for the tests: JSON-RPC over Streamable HTTP (the
// 2025-era lane Claude Code, Codex and Cursor use today), one POST per call,
// reading either a JSON body or the first SSE `data:` event.

export const PROTOCOL = '2025-06-18';

export type RpcResult = { status: number; headers: Headers; body: any };

let nextId = 1;

export async function rpc(auth: string | null, method: string, params: Record<string, unknown> = {}): Promise<RpcResult> {
  const res = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await res.text();
  let body: any = null;
  if (text) {
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const data = text.split('\n').find((l) => l.startsWith('data:'));
      body = data ? JSON.parse(data.slice(5)) : null;
    } else {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
  }
  return { status: res.status, headers: res.headers, body };
}

export async function initialize(auth: string) {
  const r = await rpc(auth, 'initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'ernation-test', version: '0' } });
  expect(r.status).toBe(200);
  return r.body.result as { serverInfo: { name: string }; instructions?: string; capabilities: Record<string, unknown> };
}

export type ToolResult = { isError: boolean; data: any; text: string };

/** tools/call; the tool's text is JSON, parsed into `data`. */
export async function call(auth: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const r = await rpc(auth, 'tools/call', { name, arguments: args });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const result = r.body.result as { content: { type: string; text: string }[]; isError?: boolean };
  expect(result, JSON.stringify(r.body)).toBeTruthy();
  const text = result.content.map((c) => c.text).join('\n');
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text (an SDK validation message)
  }
  return { isError: result.isError === true, data, text };
}

/** A successful tool call's data. */
export async function ok(auth: string, name: string, args: Record<string, unknown> = {}) {
  const r = await call(auth, name, args);
  expect(r.isError, r.text).toBe(false);
  return r.data;
}

/** A refused tool call's error code. */
export async function refused(auth: string, name: string, args: Record<string, unknown> = {}) {
  const r = await call(auth, name, args);
  expect(r.isError, r.text).toBe(true);
  return r.data?.error?.code as string;
}
