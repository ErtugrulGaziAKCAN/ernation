import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { b64url, ORIGIN, sha256Hex } from './helpers';

// A request to the Worker through the backup door (Plan 9): the key is generated for this run only.

export const BACKUP_KEY = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

export async function backupDoor(
  path: string,
  opts: { key?: string | null; method?: string; body?: string | Uint8Array; headers?: Record<string, string>; extraEnv?: Record<string, unknown> } = {},
): Promise<Response> {
  const key = opts.key === undefined ? BACKUP_KEY : opts.key;
  const headers: Record<string, string> = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...opts.headers };
  if (typeof opts.body === 'string') headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method: opts.method ?? 'GET', headers, body: opts.body as BodyInit | undefined }),
    { ...env, BACKUP_KEY_SHA256: await sha256Hex(BACKUP_KEY), ...opts.extraEnv } as never,
    ctx,
  );
  const body = await res.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(body, { status: res.status, headers: res.headers });
}
