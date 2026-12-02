import { ALL_CAPABILITIES, validateCapabilities } from '@ernation/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { randomToken, sha256Hex } from './crypto';
import { cleanLabel, fail, jsonBody, requireJson, UUID } from './http';
import { isAgent, requireUser } from './session';

export const tokens = new Hono<AppEnv>();

const MAX_BODY = 1024;
const MAX_LABEL = 60;
/** Active tokens per user, so the table cannot be filled without bound. */
const MAX_ACTIVE = 50;

// Responses carry secrets or secret-adjacent data: never cached.
tokens.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

tokens.post('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  // A leaked token (or an agent's connection) must not mint successors that outlive its revocation.
  if (isAgent(me)) fail(403, 'token_session_required');
  const b = await jsonBody(c, MAX_BODY);
  const label = cleanLabel(b.label, MAX_LABEL) ?? fail(400, 'token_label_length', { params: { max: MAX_LABEL } });
  // Notion's capability names (Plan 7 Task 1); omitted: every capability, as before.
  let caps = ALL_CAPABILITIES;
  if (b.capabilities !== undefined) {
    const v = validateCapabilities(b.capabilities);
    if (!v.ok) fail(400, 'invalid_capabilities');
    caps = v.caps;
  }
  const token = `ern_${randomToken()}`;
  const id = crypto.randomUUID();
  const r = await c.env.DB.prepare(
    `INSERT INTO api_tokens (token_hash, user_id, label, created_at, id, capabilities)
     SELECT ?1, ?2, ?3, ?4, ?5, ?7
     WHERE (SELECT COUNT(*) FROM api_tokens WHERE user_id = ?2 AND revoked_at IS NULL) < ?6`,
  ).bind(await sha256Hex(token), me.id, label, Date.now(), id, MAX_ACTIVE, JSON.stringify(caps)).run();
  if (!r.meta.changes) fail(409, 'token_limit', { params: { max: MAX_ACTIVE } });
  return c.json({ token, id });
});

tokens.get('/', async (c) => {
  const me = await requireUser(c);
  // D1 builds the list (capabilities stay JSON arrays without a parse here).
  const row = await c.env.DB.prepare(
    `SELECT json_group_array(json_object('id', id, 'label', label, 'created_at', created_at, 'last_used_at', last_used_at,
       'capabilities', json(capabilities)) ORDER BY created_at DESC, id) AS list
     FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT NULL`,
  ).bind(me.id).first<{ list: string }>();
  return c.body(row?.list ?? '[]', 200, { 'content-type': 'application/json; charset=UTF-8' });
});

tokens.delete('/:id', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'token_not_found');
  const db = c.env.DB;
  if (me.via === 'token') {
    // A token may revoke only itself: its own hash must belong to this id.
    const own = c.req.header('authorization')!.slice(7);
    const row = await db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(own)).first<{ id: string }>();
    if (row?.id !== id) {
      const mine = await db.prepare('SELECT 1 AS x FROM api_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(id, me.id).first();
      if (!mine) fail(404, 'token_not_found');
      fail(403, 'token_self_only');
    }
  }
  const r = await db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), id, me.id).run();
  if (!r.meta.changes) fail(404, 'token_not_found');
  return c.json({ ok: true });
});
