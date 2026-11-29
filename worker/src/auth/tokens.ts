import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { randomToken, sha256Hex } from './crypto';
import { cleanLabel, fail, jsonBody, requireJson } from './http';
import { requireUser } from './session';

export const tokens = new Hono<AppEnv>();

const MAX_BODY = 1024;
const MAX_LABEL = 60;
/** Active tokens per user, so the table cannot be filled without bound. */
const MAX_ACTIVE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

tokens.post('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  const b = await jsonBody(c, MAX_BODY);
  const label = cleanLabel(b.label, MAX_LABEL) ?? fail(400, `Anahtar adı 1 ile ${MAX_LABEL} karakter arasında olmalı.`);
  const token = `ern_${randomToken()}`;
  const id = crypto.randomUUID();
  const r = await c.env.DB.prepare(
    `INSERT INTO api_tokens (token_hash, user_id, label, created_at, id)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE (SELECT COUNT(*) FROM api_tokens WHERE user_id = ?2 AND revoked_at IS NULL) < ?6`,
  ).bind(await sha256Hex(token), me.id, label, Date.now(), id, MAX_ACTIVE).run();
  if (!r.meta.changes) fail(409, `En fazla ${MAX_ACTIVE} etkin erişim anahtarı olabilir.`);
  return c.json({ token, id });
});

tokens.get('/', async (c) => {
  const me = await requireUser(c);
  const { results } = await c.env.DB.prepare(
    'SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT NULL ORDER BY created_at DESC',
  ).bind(me.id).all();
  return c.json(results);
});

tokens.delete('/:id', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'Erişim anahtarı bulunamadı.');
  const r = await c.env.DB.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), id, me.id).run();
  if (!r.meta.changes) fail(404, 'Erişim anahtarı bulunamadı.');
  return c.json({ ok: true });
});
