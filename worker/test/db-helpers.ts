import { env, SELF } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { expect } from 'vitest';
import type { Env } from '../src/env';
import { insertPage, ORIGIN, send, type Who } from './helpers';

// Database fixtures shared by the worker tests (Plan 5 F21): a database under a fresh teamspace
// page with its own ACL, schema ops, rows and queries through the REST routes. Each test file
// binds them to its own owner and teamspace with `dbHelpers`.

const e = env as unknown as Env;

export const json = async (res: Response) => (await res.json()) as any;

/** A refusal as `{ status, code, params? }`. */
export async function refusal(res: Response) {
  const body = (await res.json()) as { code: string; params?: Record<string, unknown> };
  return { status: res.status, code: body.code, ...(body.params ? { params: body.params } : {}) };
}

/** The id of the property named `name`. */
export const pid = (s: Schema, name: string) => {
  const p = s.properties.find((x) => x.name === name);
  if (!p) throw new Error(`no property ${name}`);
  return p.id;
};

/** Where a test file's databases live: its owner, its teamspace and the title of their parent pages. */
export type DbPlace = { owner: Who; teamspace: string; parentTitle?: string };

export type QueryAnswer = { version: number; total: number; rows: any[]; groups?: { key: string; count: number }[]; next_cursor: string | null };

/** The fixtures bound to a test file's place (read when called: beforeAll fills it). */
export function dbHelpers(place: () => DbPlace) {
  /** A teamspace page with its own ACL: exactly the given people at the given levels. */
  async function pageFor(grants: [Who, Level][], title = place().parentTitle ?? 'Üst sayfa'): Promise<string> {
    const { owner, teamspace } = place();
    const id = await insertPage({ title, createdBy: owner.id, teamspace });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
      ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
    ]);
    return id;
  }

  /**
   * A database made by `who` (POST /api/databases) under a fresh page where `who` has `full` and
   * `others` the given levels, or under `opts.parent`.
   */
  async function newDb(
    who: Who,
    title: string,
    properties: unknown[] = [],
    others: [Who, Level][] = [],
    opts: { parent?: string; subpageBlock?: boolean } = {},
  ): Promise<{ id: string; schema: Schema; parent: string }> {
    const parent = opts.parent ?? (await pageFor([[who, 'full'], ...others]));
    const res = await send('POST', '/api/databases', who, {
      parent: { kind: 'page', id: parent }, title, properties, ...(opts.subpageBlock === false ? { subpage_block: false } : {}),
    });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const out = await json(res);
    return { id: out.page.id, schema: out.database.schema, parent };
  }

  return { pageFor, newDb };
}

/** Schema ops (PATCH /api/databases/:id/schema) that must succeed; the new schema. */
export async function ops(who: Who, db: string, list: unknown[]): Promise<Schema> {
  const res = await send('PATCH', `/api/databases/${db}/schema`, who, { ops: list });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return (await json(res)).schema as Schema;
}

/** Rows created through POST /api/databases/:id/rows, 20 per call; the created rows. */
export async function rows<R = any>(who: Who, db: string, list: unknown[]): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += 20) {
    const res = await send('POST', `/api/databases/${db}/rows`, who, { rows: list.slice(i, i + 20) });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    out.push(...((await json(res)).rows as R[]));
  }
  return out;
}

export const queryRaw = (who: Who, db: string, body: Record<string, unknown> = {}) => send('POST', `/api/databases/${db}/query`, who, body);

/** A query that must succeed (POST /api/databases/:id/query). */
export async function query<A = QueryAnswer>(who: Who, db: string, body: Record<string, unknown> = {}): Promise<A> {
  const res = await queryRaw(who, db, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)) as A;
}

/** A live database socket (GET /api/databases/:id/live) and the notices it got. */
export type Live = { ws: WebSocket; messages: Record<string, unknown>[]; close(): void };

export async function connectLive(db: string, who: Who): Promise<Live> {
  const res = await SELF.fetch(`${ORIGIN}/api/databases/${db}/live`, { headers: { cookie: who.cookie, upgrade: 'websocket', origin: ORIGIN } });
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  ws.accept();
  const live: Live = { ws, messages: [], close: () => ws.close(1000, 'bitti') };
  ws.addEventListener('message', (m) => live.messages.push(JSON.parse(String(m.data)) as Record<string, unknown>));
  return live;
}
