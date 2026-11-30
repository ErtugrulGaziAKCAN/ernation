import { Hono } from 'hono';
import { UUID } from '../acl/acl';
import { addToDefaultTeamspaces } from '../acl/teamspaces';
import { fail, jsonBody, requireJson, ROLES, type Role } from '../auth/http';
import { isAgent, requireUser, type AuthUser } from '../auth/session';
import { bumpSeq, changeRows } from '../changes';
import type { AppEnv } from '../env';

// Sign-up requests (spec §7), mounted at /api/signups. A person who signed up
// by themselves is a 'pending' guest account until the owner or a membership
// admin decides:
//   GET /                 the pending requests, newest first.
//   POST /:id/approve     {role}: the account becomes active with that role (a
//                         member or membership admin joins the default
//                         teamspaces); the same session keeps working.
//   POST /:id/reject      the account and its sessions are deleted.
// Admins only, with a web session (an agent never decides who gets in, R12).
// A membership admin may grant only member or guest.

/** A pending request is purged after 30 days. */
export const PENDING_MS = 2_592_000_000;

const JSON_TYPE = { 'content-type': 'application/json; charset=UTF-8' };

export const signups = new Hono<AppEnv>();

signups.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

async function requireAdmin(c: Parameters<typeof requireUser>[0]): Promise<AuthUser> {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'invite_session_required');
  if (me.role !== 'owner' && me.role !== 'membership_admin') fail(403, 'forbidden');
  return me;
}

signups.get('/', async (c) => {
  await requireAdmin(c);
  const row = await c.env.DB.prepare(
    `SELECT json_group_array(json_object('id', id, 'email', email, 'name', name, 'via', signup_via, 'created_at', created_at)
       ORDER BY created_at DESC, id) AS signups
     FROM users WHERE status = 'pending'`,
  ).first<{ signups: string }>();
  return c.body(`{"signups":${row?.signups ?? '[]'}}`, 200, JSON_TYPE);
});

signups.post('/:id/approve', async (c) => {
  requireJson(c);
  const me = await requireAdmin(c);
  const b = await jsonBody(c, 256);
  const role = ROLES.includes(b.role as Role) && b.role !== 'owner' ? (b.role as Role) : fail(400, 'invalid_role');
  if (me.role === 'membership_admin' && role !== 'member' && role !== 'guest') fail(403, 'invite_role_owner_only');
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'not_found');
  const db = c.env.DB;
  const applied = `EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'active' AND role = ?2)`;
  const results = await db.batch([
    db.prepare(`UPDATE users SET status = 'active', role = ?2 WHERE id = ?1 AND status = 'pending'`).bind(id, role),
    // Right after the flip: changes() is 1 only when this statement approved a pending request.
    ...addToDefaultTeamspaces(db, id, 'changes() = 1'),
    // `workspace` refreshes other admins' badges; `acl` under u:<id> makes the person's open client refetch.
    changeRows(db, me, Date.now(), [['', 'workspace', 'w'], ['', 'acl', `u:${id}`]], applied, [id, role]),
    bumpSeq(db),
  ]);
  if (results[0]?.meta.changes !== 1) fail(404, 'not_found');
  return c.json({ user: { id, role } });
});

signups.post('/:id/reject', async (c) => {
  const me = await requireAdmin(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'not_found');
  const db = c.env.DB;
  const results = await db.batch([
    db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'pending')`).bind(id),
    db.prepare(`DELETE FROM users WHERE id = ?1 AND status = 'pending'`).bind(id),
    changeRows(db, me, Date.now(), [['', 'workspace', 'w']], `NOT EXISTS (SELECT 1 FROM users WHERE id = ?1)`, [id]),
    bumpSeq(db),
  ]);
  if (results[1]?.meta.changes !== 1) fail(404, 'not_found');
  return c.json({ ok: true });
});

/** Cron: delete pending requests (their sessions go with them) older than 30 days. One batched D1 call. */
export async function purgePendingSignups(db: D1Database, now: number): Promise<void> {
  const cutoff = now - PENDING_MS;
  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE status = 'pending' AND created_at < ?1)`).bind(cutoff),
    db.prepare(`DELETE FROM users WHERE status = 'pending' AND created_at < ?1`).bind(cutoff),
  ]);
}

/** Whether `email` belongs to a pending sign-up request (read only on a path that already refused). */
export async function isPendingEmail(db: D1Database, email: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS p FROM users WHERE email = ? AND status = 'pending'`).bind(email).first()) !== null;
}
