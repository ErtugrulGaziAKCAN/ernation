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

// Responses carry secrets or secret-adjacent data: never cached.
tokens.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

tokens.post('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  // A leaked token must not be able to mint successors that outlive its revocation.
  if (me.via === 'token') fail(403, 'Erişim anahtarı oluşturmak için oturum açın.');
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
  const db = c.env.DB;
  if (me.via === 'token') {
    // A token may revoke only itself: its own hash must belong to this id.
    const own = c.req.header('authorization')!.slice(7);
    const row = await db.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(own)).first<{ id: string }>();
    if (row?.id !== id) {
      const mine = await db.prepare('SELECT 1 AS x FROM api_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(id, me.id).first();
      if (!mine) fail(404, 'Erişim anahtarı bulunamadı.');
      fail(403, 'Bir erişim anahtarı yalnız kendini silebilir; diğerleri için oturum açın.');
    }
  }
  const r = await db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(Date.now(), id, me.id).run();
  if (!r.meta.changes) fail(404, 'Erişim anahtarı bulunamadı.');
  return c.json({ ok: true });
});
