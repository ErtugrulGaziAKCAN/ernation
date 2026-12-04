import { env, SELF } from 'cloudflare:test';
import { normalizeForSearch } from '@ernation/shared';
import { expect } from 'vitest';
import type { Role } from '../src/auth/http';

// Shared helpers for the permission tests. Every test file runs on its own
// database, so each one bootstraps its own workspace owner.

export const ORIGIN = 'https://ernation.test';
/** Must match the fake BOOTSTRAP_SECRET binding in vitest.config.ts. */
export const BOOT = 'test-bootstrap';
/** The ids the app makes: random UUID v4, lowercase. */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const NOT_FOUND = { error: 'Sayfa bulunamadı.', code: 'page_not_found' };
export const FORBIDDEN = { error: 'Bu işlem için izniniz yok.', code: 'forbidden' };

export function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type Who = { id: string; role: Role; cookie: string };

/** A request; a body is sent as JSON (with its content type). */
export function send(method: string, path: string, who?: Who | null, body?: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(who ? { cookie: who.cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export const cookieOf = (res: Response) => `ern_session=${/^ern_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? ''}`;
export const tokenOf = (url: string) => url.slice(url.indexOf('#') + 1);

/** Use an invite link with a password (SHA-256 of random bytes stands in for the browser's PBKDF2 key). */
export async function joinWith(url: string, name: string): Promise<Who> {
  const res = await send('POST', '/auth/join', null, {
    token: tokenOf(url),
    name,
    key: b64url(crypto.getRandomValues(new Uint8Array(32))),
    salt: b64url(crypto.getRandomValues(new Uint8Array(16))),
  });
  expect(res.status).toBe(200);
  const { user } = (await res.json()) as { user: { id: string; role: Role } };
  return { id: user.id, role: user.role, cookie: cookieOf(res) };
}

export async function bootstrapOwner(email: string): Promise<Who> {
  const res = await send('POST', '/auth/invite', null, { email }, { 'x-bootstrap': BOOT });
  expect(res.status).toBe(200);
  return joinWith(((await res.json()) as { url: string }).url, 'Sahip');
}

export async function newUser(owner: Who, email: string, role: string): Promise<Who> {
  const res = await send('POST', '/auth/invite', owner, { email, role });
  expect(res.status).toBe(200);
  return joinWith(((await res.json()) as { url: string }).url, `Kişi ${email}`);
}

export async function createTeamspace(who: Who, name: string, access: 'open' | 'closed' | 'private'): Promise<string> {
  const res = await send('POST', '/api/teamspaces', who, { name, access });
  expect(res.status).toBe(201);
  return ((await res.json()) as { teamspace: { id: string } }).teamspace.id;
}

type PageInput = {
  title: string;
  createdBy: string;
  /** A top-level page in this teamspace, or (with parent) a child page in it. */
  teamspace?: string;
  /** A top-level page in this user's private section. */
  privateOf?: string;
  parent?: string;
};

/**
 * Insert a page directly (the page tree API is Task 10). A child copies its
 * parent's space and ACL, as an inheriting page does.
 */
export async function insertPage(p: PageInput): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  let parentId: string, parentKind: string, spaceKind: string, spaceId: string, aclId: string;
  if (p.parent) {
    const parent = await env.DB.prepare('SELECT space_kind, space_id, acl_id FROM pages WHERE id = ?').bind(p.parent)
      .first<{ space_kind: string; space_id: string; acl_id: string }>();
    if (!parent) throw new Error('no parent');
    [parentId, parentKind, spaceKind, spaceId, aclId] = [p.parent, 'page', parent.space_kind, parent.space_id, parent.acl_id];
  } else if (p.teamspace) {
    [parentId, parentKind, spaceKind, spaceId, aclId] = [p.teamspace, 'teamspace', 'teamspace', p.teamspace, `t:${p.teamspace}`];
  } else if (p.privateOf) {
    [parentId, parentKind, spaceKind, spaceId, aclId] = [p.privateOf, 'private', 'private', p.privateOf, `p:${p.privateOf}`];
  } else throw new Error('where?');
  await env.DB.prepare(
    `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body,
       created_by, created_at, edited_by, edited_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '', ?9, ?10, ?9, ?10)`,
  ).bind(id, parentId, parentKind, spaceKind, spaceId, aclId, p.title, normalizeForSearch(p.title), p.createdBy, now).run();
  return id;
}

export const aclOf = async (pageId: string) =>
  (await env.DB.prepare('SELECT acl_id, perm_custom FROM pages WHERE id = ?').bind(pageId).first<{ acl_id: string; perm_custom: number }>())!;

export async function grantsOf(aclId: string) {
  const r = await env.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ? ORDER BY principal').bind(aclId).all();
  return r.results;
}

/** Status and body of the share menu for `who` (404 / 403 / 200 tell the level apart). */
export async function share(who: Who, pageId: string) {
  const res = await send('GET', `/api/pages/${pageId}/share`, who);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export async function mintToken(who: Who): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label: 'Ajan' });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/**
 * A D1 binding that adds up `meta.rows_read` (and `meta.rows_written`) of everything run through
 * it (statements, batches and first()) and counts its D1 calls (a batch is one), for quota tests
 * (spec §12, R23).
 */
export function countingDb(db: D1Database) {
  let rows = 0;
  let written = 0;
  let calls = 0;
  /** Each statement run, with its SQL and its own rows read and written (Plan 8 Task 12's planner audit). */
  const log: { sql: string; rowsRead: number; rowsWritten: number }[] = [];
  const sqlOf = new WeakMap<D1PreparedStatement, string>();
  const record = (r: D1Result | D1Response, sql = '') => {
    rows += r.meta.rows_read ?? 0;
    written += r.meta.rows_written ?? 0;
    log.push({ sql, rowsRead: r.meta.rows_read ?? 0, rowsWritten: r.meta.rows_written ?? 0 });
  };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    sqlOf.set(s, sql);
    const bind = s.bind.bind(s);
    const all = s.all.bind(s);
    const run = s.run.bind(s);
    Object.assign(s, {
      bind: (...v: unknown[]) => wrap(bind(...v), sql),
      all: async () => {
        calls++;
        const r = await all();
        record(r, sql);
        return r;
      },
      run: async () => {
        calls++;
        const r = await run();
        record(r, sql);
        return r;
      },
      first: async (col?: string) => {
        calls++;
        const r = await all<Record<string, unknown>>();
        record(r, sql);
        const row = r.results[0];
        return row === undefined ? null : col === undefined ? row : (row[col] ?? null);
      },
    });
    return s;
  };
  const counted = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          calls++;
          const results = await target.batch(stmts);
          results.forEach((r, i) => record(r, sqlOf.get(stmts[i]!) ?? ''));
          return results;
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: counted, rowsRead: () => rows, rowsWritten: () => written, calls: () => calls, statements: () => [...log] };
}

/** Bindings with every subrequest counted (a cron run's or a request's): D1 calls, room RPCs and Files RPCs. */
export function countingEnv(real: Record<string, unknown> & { DB: D1Database; PAGE_ROOM: DurableObjectNamespace; FILES: DurableObjectNamespace }) {
  const n = { d1: 0, rooms: 0, files: 0 };
  const stmt = (s: D1PreparedStatement): D1PreparedStatement => {
    const bind = s.bind.bind(s);
    for (const k of ['run', 'all', 'first', 'raw'] as const) {
      const f = (s[k] as (...a: unknown[]) => unknown).bind(s);
      Object.assign(s, { [k]: (...a: unknown[]) => (n.d1++, f(...a)) });
    }
    return Object.assign(s, { bind: (...v: unknown[]) => stmt(bind(...v)) });
  };
  const DB = new Proxy(real.DB, {
    get(t, k) {
      if (k === 'prepare') return (sql: string) => stmt(t.prepare(sql));
      if (k === 'batch' || k === 'exec') return (...a: unknown[]) => (n.d1++, (t[k] as (...x: unknown[]) => unknown).apply(t, a));
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const ns = (target: DurableObjectNamespace, key: 'rooms' | 'files') =>
    new Proxy(target, {
      get(t, k) {
        if (k === 'get') {
          return (id: DurableObjectId) => {
            const stub = t.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return new Proxy(stub, { get: (s, m) => (...a: unknown[]) => (n[key]++, s[m as string]!(...a)) });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  return { counted: { ...real, DB, PAGE_ROOM: ns(real.PAGE_ROOM, 'rooms'), FILES: ns(real.FILES, 'files') }, n };
}

/**
 * Pages that break the ACL invariant the search `in` walk relies on (search.ts, P6-R62): a page under
 * a page or a database either inherits its parent's `acl_id` or has its own `c:<its id>`. A violation
 * would not leak anything, but `in` would miss that page. One statement over the pages table (a test
 * database is small); run it after the writers that set ACLs: share, move, duplicate, template copies.
 */
export async function aclInvariantViolations(db: D1Database = env.DB) {
  return (
    await db.prepare(
      `SELECT c.id, c.acl_id, p.acl_id AS parent_acl FROM pages c JOIN pages p ON p.id = c.parent_id
       WHERE c.parent_kind IN ('page', 'database') AND c.acl_id <> p.acl_id AND c.acl_id <> 'c:' || c.id LIMIT 5`,
    ).all<{ id: string; acl_id: string; parent_acl: string }>()
  ).results;
}
