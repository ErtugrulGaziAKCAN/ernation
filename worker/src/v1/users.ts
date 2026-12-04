import { Hono } from 'hono';
import { UUID } from '../acl/acl';
import { fail } from '../auth/http';
import { hasCapability } from '../auth/session';
import type { AppEnv } from '../env';
import { MB } from '../files/routes';
import { listableUserSql } from '../users/routes';
import { MAX_UPLOAD_MB } from './file-uploads';
import { v1Json, v1User } from './door';

// /v1/users (Plan 7 Task 1; P7-R29/F22). `me` is the token itself as Notion's bot user. The list
// and the single read cover exactly the people `list-users` shows the token's person
// (listableUserSql: active, enabled, not pending; a guest only themselves and the people on the
// pages shared with them) and need `read_user_info`; `person.email` appears only with
// `read_user_email`. An id outside that set is 404 `person_not_found`, as an unknown id. D1 builds
// every answer's JSON.

export const v1Users = new Hono<AppEnv>();

const MAX_PAGE = 100;

/** A person as Notion's user object; `email` says whether `person.email` is shown. */
const userJson = (email: boolean) =>
  `json_object('object', 'user', 'id', u.id, 'type', 'person', 'name', u.name, 'avatar_url', NULL,
     'person', ${email ? `json_object('email', u.email)` : `json_object()`})`;

/** A user id as Notion writes it (dashed or 32 hex digits, any case), dashed and lower-case; null when it is not one. */
function userIdOf(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (UUID.test(v)) return v;
  if (!/^[0-9a-f]{32}$/.test(v)) return null;
  const id = `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20)}`;
  return UUID.test(id) ? id : null;
}

/** `page_size`: 1–100, 100 when absent. */
function pageSize(raw: string | undefined): number {
  if (raw === undefined || raw === '') return MAX_PAGE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE) fail(400, 'invalid_request');
  return n;
}

v1Users.get('/me', async (c) => {
  const me = v1User(c, null);
  const tokenId = me.connection?.id.startsWith('t:') ? me.connection.id.slice(2) : null;
  if (!tokenId) fail(401, 'session_required');
  // The owner is the token's person (a token acts as them, as a Notion public integration's bot is
  // its user's), never `workspace`. `workspace_id` is 0038's meta row; `workspace_limits` is the
  // largest single upload /v1/file_uploads accepts (Notion's one part, at most the workspace's
  // `max_file_mb`). Task 9c.
  const row = await c.env.DB.prepare(
    `SELECT json_object('object', 'user', 'id', ?1, 'type', 'bot', 'name', ?2, 'avatar_url', NULL,
       'bot', json_object('owner', json_object('type', 'user', 'user', json_object('object', 'user', 'id', ?3)),
         'workspace_name', COALESCE((SELECT value FROM meta WHERE key = 'workspace_name'), 'ErNation'),
         'workspace_id', (SELECT value FROM meta WHERE key = 'workspace_id'),
         'workspace_limits', json_object('max_file_upload_size_in_bytes',
           MIN(?4, COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'max_file_mb'), ?4)) * ?5))) AS j`,
  ).bind(tokenId, me.tokenLabel ?? '', me.id, MAX_UPLOAD_MB, MB).first<{ j: string }>();
  return v1Json(c, row!.j);
});

// Keyset pages by id: `next_cursor` is the last id of the page; a person added or removed between
// pages neither repeats nor hides another.
v1Users.get('/', async (c) => {
  const me = v1User(c, 'read_user_info');
  const size = pageSize(c.req.query('page_size'));
  const rawCursor = c.req.query('start_cursor');
  const cursor = rawCursor === undefined || rawCursor === '' ? null : userIdOf(rawCursor);
  if (rawCursor && cursor === null) fail(400, 'invalid_request');
  const row = await c.env.DB.prepare(
    `WITH page AS (SELECT u.id, ${userJson(hasCapability(me, 'read_user_email'))} AS j FROM users u
                   WHERE ${listableUserSql('u', '?1', me.role)} AND (?2 IS NULL OR u.id > ?2) ORDER BY u.id LIMIT ?3 + 1),
          shown AS (SELECT id, j FROM page ORDER BY id LIMIT ?3)
     SELECT (SELECT json_group_array(json(j) ORDER BY id) FROM shown) AS results,
            (SELECT COUNT(*) FROM page) > ?3 AS more,
            (SELECT MAX(id) FROM shown) AS last`,
  ).bind(me.id, cursor, size).first<{ results: string; more: number; last: string | null }>();
  const more = row!.more === 1;
  return v1Json(
    c,
    `{"object":"list","results":${row!.results},"next_cursor":${more ? JSON.stringify(row!.last) : 'null'},"has_more":${more},"type":"user","user":{}}`,
  );
});

v1Users.get('/:id', async (c) => {
  const me = v1User(c, 'read_user_info');
  const id = userIdOf(c.req.param('id'));
  if (!id) fail(404, 'person_not_found');
  const row = await c.env.DB.prepare(
    `SELECT ${userJson(hasCapability(me, 'read_user_email'))} AS j FROM users u WHERE u.id = ?2 AND ${listableUserSql('u', '?1', me.role)}`,
  ).bind(me.id, id).first<{ j: string }>();
  if (!row) fail(404, 'person_not_found');
  return v1Json(c, row.j);
});
