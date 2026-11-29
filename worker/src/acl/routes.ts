import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import { deleteShare, putShare, resetShare, shareState } from './share';
import { createTeamspace, deleteMember, getTeamspace, joinTeamspace, listTeamspaces, patchTeamspace, putMember, setArchived } from './teamspaces';

const MAX_BODY = 8192;

// Every write must be a small JSON object: a cross-site form cannot send
// application/json without a CORS preflight. DELETE needs a preflight anyway.
const jsonWrites = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH') requireJson(c);
  await next();
};
const body = (c: Context<AppEnv>) => jsonBody(c, MAX_BODY);

export const teamspaces = new Hono<AppEnv>();
teamspaces.use('*', jsonWrites);

teamspaces.get('/', async (c) => c.json({ teamspaces: await listTeamspaces(c.env.DB, await requireUser(c)) }));

teamspaces.post('/', async (c) => {
  const me = await requireUser(c);
  return c.json({ teamspace: await createTeamspace(c.env.DB, me, await body(c)) }, 201);
});

teamspaces.get('/:id', async (c) => c.json(await getTeamspace(c.env.DB, await requireUser(c), c.req.param('id'))));

teamspaces.patch('/:id', async (c) => {
  const me = await requireUser(c);
  return c.json(await patchTeamspace(c.env.DB, me, c.req.param('id'), await body(c)));
});

teamspaces.post('/:id/join', async (c) => c.json(await joinTeamspace(c.env.DB, await requireUser(c), c.req.param('id'))));

teamspaces.post('/:id/members', async (c) => {
  const me = await requireUser(c);
  return c.json(await putMember(c.env.DB, me, c.req.param('id'), await body(c)));
});

teamspaces.delete('/:id/members/:userId', async (c) =>
  c.json(await deleteMember(c.env.DB, await requireUser(c), c.req.param('id'), c.req.param('userId'))),
);

teamspaces.post('/:id/archive', async (c) => c.json(await setArchived(c.env.DB, await requireUser(c), c.req.param('id'), true)));
teamspaces.post('/:id/restore', async (c) => c.json(await setArchived(c.env.DB, await requireUser(c), c.req.param('id'), false)));

/** Mounted at /api/pages next to the page tree routes (Task 10). */
export const shares = new Hono<AppEnv>();
// Scoped to the share paths: a '*' here would run for every /api/pages route.
shares.use('/:id/share', jsonWrites);
shares.use('/:id/share/*', jsonWrites);

shares.get('/:id/share', async (c) => c.json(await shareState(c.env.DB, await requireUser(c), c.req.param('id'))));

shares.put('/:id/share', async (c) => {
  const me = await requireUser(c);
  return c.json(await putShare(c.env.DB, me, c.req.param('id'), await body(c), new URL(c.req.url).origin));
});

shares.post('/:id/share/reset', async (c) => c.json(await resetShare(c.env.DB, await requireUser(c), c.req.param('id'))));

shares.delete('/:id/share/:principal', async (c) =>
  c.json(await deleteShare(c.env.DB, await requireUser(c), c.req.param('id'), c.req.param('principal'))),
);
