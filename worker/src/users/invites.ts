import { Hono } from 'hono';
import { hasFullSql, myAclsSql, pageSeenSql, templateFreeSql, UUID } from '../acl/acl';
import { fail } from '../auth/http';
import { BOOTSTRAP } from '../auth/invites';
import { hasCapability, isAgent, requireUser } from '../auth/session';
import type { AppEnv } from '../env';

// Pending invites (Task 13), mounted at /api/invites.
//   GET /     owner and membership admins: unused, unexpired invites whose
//             email has no account yet, one per (email, role, page) (the
//             latest). The page's id, title and level only when the caller
//             can see the page (a private page never shows).
//   DELETE /:id   revoke: the invite (and its older copies for the same
//             email, role and page) stops working. Owner: any; membership
//             admin: member and guest invites; anyone else: a guest invite
//             tied to a page they have `full` on (the share menu). Needs a
//             session (R12). Anything else is a 404.

export const invites = new Hono<AppEnv>();

invites.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

invites.get('/', async (c) => {
  const me = await requireUser(c);
  if (me.role !== 'owner' && me.role !== 'membership_admin') fail(403, 'forbidden');
  const row = await c.env.DB.prepare(
    `WITH mine AS MATERIALIZED (${myAclsSql('?1')})
     SELECT json_group_array(json_object('id', l.id,${hasCapability(me, 'read_user_email') ? " 'email', l.email," : ''} 'role', l.role,
         'page_id', p.id, 'page_title', p.title, 'level', CASE WHEN p.id IS NULL THEN NULL ELSE l.level END,
         'created_by', cu.name, 'expires_at', l.expires_at) ORDER BY l.expires_at DESC, l.id) AS invites
     FROM (SELECT id, email, role, page_id, level, created_by, MAX(expires_at) AS expires_at FROM invites i
           WHERE used_at IS NULL AND expires_at > ?2 AND created_by <> '${BOOTSTRAP}'
             AND NOT EXISTS (SELECT 1 FROM users u WHERE u.email = i.email)
           GROUP BY email, role, page_id) l
     LEFT JOIN pages p ON p.id = l.page_id AND p.trashed_at IS NULL AND ${pageSeenSql('p', 'mine')}${isAgent(me) ? ` AND ${templateFreeSql('p')}` : ''}
     LEFT JOIN users cu ON cu.id = l.created_by`,
  ).bind(me.id, Date.now()).first<{ invites: string }>();
  return c.body(`{"invites":${row?.invites ?? '[]'}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

type InviteRow = { email: string; role: string; page_id: string | null; full: number };

invites.delete('/:id', async (c) => {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'people_session_required');
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'invite_not_found');
  const db = c.env.DB;
  const inv = await db.prepare(
    `SELECT i.email, i.role, i.page_id, (i.page_id IS NOT NULL AND ${hasFullSql('i.page_id', '?2')}) AS full FROM invites i
     WHERE i.id = ?1 AND i.used_at IS NULL AND i.created_by <> '${BOOTSTRAP}'
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.email = i.email)`,
  ).bind(id, me.id).first<InviteRow>();
  if (!inv) fail(404, 'invite_not_found');
  const pageGuest = inv.role === 'guest' && inv.page_id !== null && inv.full === 1;
  if (me.role === 'membership_admin') {
    if (inv.role !== 'member' && inv.role !== 'guest') fail(403, 'invite_revoke_owner_only');
  } else if (me.role !== 'owner' && !pageGuest) {
    fail(404, 'invite_not_found');
  }
  await db.prepare('DELETE FROM invites WHERE used_at IS NULL AND email = ?1 AND role = ?2 AND page_id IS ?3')
    .bind(inv.email, inv.role, inv.page_id).run();
  return c.json({ ok: true });
});
