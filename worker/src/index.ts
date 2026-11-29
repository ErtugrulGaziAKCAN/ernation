import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { errorBody } from './auth/http';
import pkg from '../package.json';
import { shares, teamspaces } from './acl/routes';
import { auth } from './auth/routes';
import { purgeAuthLeftovers } from './auth/session';
import { tokens } from './auth/tokens';
import type { AppEnv, Env } from './env';
import { pages, tree } from './pages/routes';
import { purgeTrash } from './pages/write';
import { invites } from './users/invites';
import { users } from './users/routes';
import { workspace } from './workspace';

const app = new Hono<AppEnv>();

// Known errors keep their status and JSON body; anything else is a JSON 500
// that does not leak the cause (it goes to the Worker log instead).
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return c.json(errorBody('unexpected'), 500);
});

// Unknown /api and /auth routes answer in JSON like every other error there
// (other paths are the web app's static files and never reach the Worker).
app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/') || path.startsWith('/auth/')) return c.json(errorBody('not_found'), 404);
  return c.text('Not Found', 404);
});

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));
app.route('/auth', auth);
app.route('/api/tokens', tokens);
app.route('/api/users', users);
app.route('/api/invites', invites);
app.route('/api/workspace', workspace);
app.route('/api/teamspaces', teamspaces);
app.route('/api/pages', shares);
app.route('/api/pages', pages);
app.route('/api', tree);

export default {
  fetch: app.fetch,
  /** Daily cron (wrangler.jsonc triggers): empties trash older than 30 days, drops expired sessions and stale login backoff rows. */
  async scheduled(controller, env) {
    await purgeTrash(env.DB, controller.scheduledTime);
    await purgeAuthLeftovers(env.DB, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
