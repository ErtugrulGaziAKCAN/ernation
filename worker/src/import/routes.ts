import { Hono } from 'hono';
import { jsonBody, requireJson } from '../auth/http';
import type { AppEnv } from '../env';
import { requireImportKey } from './door';
import { importUsers, parseImportUsers } from './users';

// The import's own routes (Plan 8), mounted at /api/import. Data routes take only the import key
// (`Authorization: Bearer eri_…`, door.ts); Task 1 adds runs, keys, status and close here.
//   POST /users   {users: ImportUserIn[] (≤ 100), dry_run?}: the people map (users.ts).

export const importRoutes = new Hono<AppEnv>();

importRoutes.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

/** 100 people records with names, emails and Notion's avatar URLs fit well under this. */
const MAX_USERS_BODY = 200_000;

importRoutes.post('/users', async (c) => {
  await requireImportKey(c);
  requireJson(c);
  const b = await jsonBody(c, MAX_USERS_BODY);
  const people = parseImportUsers(b.users);
  return c.json({ map: await importUsers(c.env.DB, people, b.dry_run === true) });
});
