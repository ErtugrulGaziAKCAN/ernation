import { Hono } from 'hono';
import { NO_PERMISSION } from './acl/acl';
import { cleanLabel, fail, jsonBody, requireJson } from './auth/http';
import { requireUser } from './auth/session';
import { bumpSeq, changeRows } from './changes';
import type { AppEnv } from './env';

// Workspace name and icon (parity "Çalışma alanı genel ayarları: Ad ve simge",
// R20), kept in meta (workspace_name, workspace_icon; a missing row = not set,
// the app shows its own name). Read by everyone through /api/tree; changed only
// by the owner with a session (R12). Validated like a teamspace's name and icon.
// A change appends a `workspace` row under `w`, so members' sidebars refetch.

const MAX_NAME = 100;
const MAX_ICON = 100;

export const workspace = new Hono<AppEnv>();

workspace.patch('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  if (me.via === 'token') fail(403, 'Çalışma alanı ayarları için oturum açın; erişim anahtarı yetmez.');
  if (me.role !== 'owner') fail(403, NO_PERMISSION);
  const b = await jsonBody(c, 1024);
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => k !== 'name' && k !== 'icon')) fail(400, 'Geçersiz istek.');
  const name = 'name' in b ? cleanLabel(b.name, MAX_NAME) ?? fail(400, `Çalışma alanı adı 1 ile ${MAX_NAME} karakter arasında olmalı.`) : undefined;
  const icon = 'icon' in b ? (b.icon === null ? null : cleanLabel(b.icon, MAX_ICON) ?? fail(400, 'Geçersiz simge.')) : undefined;
  const db = c.env.DB;
  const set = (key: string, value: string | null) =>
    value === null
      ? db.prepare('DELETE FROM meta WHERE key = ?').bind(key)
      : db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value);
  const stmts: D1PreparedStatement[] = [];
  if (name !== undefined) stmts.push(set('workspace_name', name));
  if (icon !== undefined) stmts.push(set('workspace_icon', icon));
  const results = await db.batch([
    ...stmts,
    changeRows(db, me.id, Date.now(), [['', 'workspace', 'w']]),
    bumpSeq(db),
    db.prepare(
      `SELECT json_object('name', (SELECT value FROM meta WHERE key = 'workspace_name'), 'icon', (SELECT value FROM meta WHERE key = 'workspace_icon')) AS ws`,
    ),
  ]);
  return c.body(`{"workspace":${(results.at(-1)!.results[0] as { ws: string }).ws}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});
