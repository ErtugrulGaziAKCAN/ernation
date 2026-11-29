import { Hono } from 'hono';
import { myAclsSql } from '../acl/acl';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';

// GET /api/users (Task 12, read-only; Task 13 adds the people settings on top):
// who the share menu and the teamspace member list may suggest. A non-guest
// sees every active account; a guest sees themselves and the people on the
// person grants of live (not trashed) pages they can see (R19), nobody else.
// One D1 call; D1 builds the JSON (no parse and re-encode in the Worker).

const USER_JSON = `json_object('id', u.id, 'name', u.name, 'email', u.email, 'role', u.role)`;

export const users = new Hono<AppEnv>();

users.get('/', async (c) => {
  const me = await requireUser(c);
  const sql =
    me.role === 'guest'
      ? `SELECT json_group_array(${USER_JSON} ORDER BY u.name, u.id) AS users FROM users u
         WHERE u.disabled_at IS NULL AND (u.id = ?1 OR 'u:' || u.id IN (
           SELECT g.principal FROM acl_grants g JOIN (${myAclsSql('?1')}) m ON m.acl_id = g.acl_id
           WHERE g.level <> 'none' AND substr(g.principal, 1, 2) = 'u:'
             AND EXISTS (SELECT 1 FROM pages lp WHERE lp.acl_id = g.acl_id AND lp.trashed_at IS NULL)))`
      : `SELECT json_group_array(${USER_JSON} ORDER BY u.name, u.id) AS users FROM users u WHERE u.disabled_at IS NULL AND ?1 IS NOT NULL`;
  const row = await c.env.DB.prepare(sql).bind(me.id).first<{ users: string }>();
  return c.body(`{"users":${row?.users ?? '[]'}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});
