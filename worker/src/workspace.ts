import { Hono } from 'hono';
import { cleanLabel, fail, jsonBody, requireJson } from './auth/http';
import { isAgent, requireUser } from './auth/session';
import { bumpSeq, changeRows } from './changes';
import type { AppEnv } from './env';
import { WORKSPACE_JSON } from './pages/tree';
import { FILES_TOTAL_BYTES } from './files/routes';
import { D1_DATABASE_LIMIT_BYTES, THIN_AT } from './history/thin';

// Workspace name and icon (parity "Çalışma alanı genel ayarları: Ad ve simge",
// R20), kept in meta (workspace_name, workspace_icon; a missing row = not set,
// the app shows its own name). Read by everyone through /api/tree; changed only
// by the owner with a session (R12). `signup_open` (meta, '0' = closed, missing = open) lets the owner close self sign-up. Validated like a teamspace's name and icon.
// A change appends a `workspace` row under `w`, so members' sidebars refetch.
// `max_file_mb` (meta, 1–100, default 20 from 0014) is the size limit of one uploaded file (files/routes.ts).

const MAX_NAME = 100;
const MAX_ICON = 100;

const isFileLimit = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100;

export const workspace = new Hono<AppEnv>();

workspace.patch('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'workspace_session_required');
  if (me.role !== 'owner') fail(403, 'forbidden');
  const b = await jsonBody(c, 1024);
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !['name', 'icon', 'signup_open', 'max_file_mb'].includes(k))) fail(400, 'invalid_request');
  const name = 'name' in b ? cleanLabel(b.name, MAX_NAME) ?? fail(400, 'workspace_name_length', { params: { max: MAX_NAME } }) : undefined;
  const icon = 'icon' in b ? (b.icon === null ? null : cleanLabel(b.icon, MAX_ICON) ?? fail(400, 'invalid_icon')) : undefined;
  const open = 'signup_open' in b ? (typeof b.signup_open === 'boolean' ? b.signup_open : fail(400, 'invalid_request')) : undefined;
  const maxFile = 'max_file_mb' in b ? (isFileLimit(b.max_file_mb) ? b.max_file_mb : fail(400, 'invalid_file_limit')) : undefined;
  const db = c.env.DB;
  const set = (key: string, value: string | null) =>
    value === null
      ? db.prepare('DELETE FROM meta WHERE key = ?').bind(key)
      : db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value);
  const stmts: D1PreparedStatement[] = [];
  if (name !== undefined) stmts.push(set('workspace_name', name));
  if (icon !== undefined) stmts.push(set('workspace_icon', icon));
  if (open !== undefined) stmts.push(set('signup_open', open ? '1' : '0'));
  if (maxFile !== undefined) stmts.push(set('max_file_mb', String(maxFile)));
  const results = await db.batch([
    ...stmts,
    changeRows(db, me, Date.now(), [['', 'workspace', 'w']]),
    bumpSeq(db),
    db.prepare(`SELECT ${WORKSPACE_JSON} AS ws`).bind(me.id),
  ]);
  return c.body(`{"workspace":${(results.at(-1)!.results[0] as { ws: string }).ws}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/**
 * GET /api/workspace/usage (the owner only; F3): the D1 database's size against its 500 MB limit
 * (Ayarlar › Çalışma alanı warns above `warn_at`, where history thinning starts) and the file
 * storage against FILES_TOTAL_BYTES. One D1 call: `meta.size_after` of the files_bytes read.
 */
workspace.get('/usage', async (c) => {
  const me = await requireUser(c);
  if (me.role !== 'owner') fail(403, 'forbidden');
  const r = await c.env.DB.prepare(`SELECT CAST(value AS INTEGER) AS files FROM meta WHERE key = 'files_bytes'`).run<{ files: number }>();
  return c.json(
    {
      d1: { bytes: r.meta.size_after ?? 0, limit: D1_DATABASE_LIMIT_BYTES, warn_at: THIN_AT },
      files: { bytes: r.results[0]?.files ?? 0, limit: FILES_TOTAL_BYTES },
    },
    200,
    { 'cache-control': 'no-store' },
  );
});
