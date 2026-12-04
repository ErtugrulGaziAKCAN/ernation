// Users (Plan 8 Task 7): `GET /v1/users`, every page, each cached as `extract/users/<id>.json` (with
// the email the integration's capability allows). Listed again on every run: it is a handful of calls.
import type { NotionUser } from '../notion/types';
import { cursorParam, type Walk } from './walk';

export async function extractUsers(w: Walk): Promise<number> {
  const users: NotionUser[] = [];
  for await (const u of w.client.paginate<NotionUser>((cursor) => w.client.get(`/v1/users?page_size=100${cursorParam(cursor)}`))) users.push(u);
  for (const u of users) await w.store.write('users', u.id, u);
  return users.length;
}
