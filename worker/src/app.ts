import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import pkg from '../package.json';
import { shares, teamspaces } from './acl/routes';
import { errorBody } from './auth/http';
import { auth } from './auth/routes';
import { backup } from './backup/routes';
import { tokens } from './auth/tokens';
import { threads } from './comments/routes';
import { content } from './content/routes';
import { linkedViews } from './databases/linked';
import { databases, resolve } from './databases/routes';
import type { AppEnv } from './env';
import { exportRoutes } from './export/routes';
import { linkPreview } from './files/link-preview';
import { files } from './files/routes';
import { history } from './history/routes';
import { importRoutes } from './import/routes';
import { inbox } from './inbox/routes';
import { authorize, unexpectedPage } from './oauth/authorize';
import { connections } from './oauth/connections';
import { previews } from './pages/previews';
import { titles } from './pages/titles';
import { pages, tree } from './pages/routes';
import { rooms } from './rooms/routes';
import { search } from './search/routes';
import { invites } from './users/invites';
import { users } from './users/routes';
import { signups } from './users/signups';
import { v1NotFound } from './v1/errors';
import { v1 } from './v1/routes';
import { workspace } from './workspace';

// The Hono app: every route of the REST API (/api), /auth, the Notion-shaped /v1 and the consent
// page (/authorize). index.ts serves it behind the rate limit and the OAuth provider; tests read
// its route list (`app.routes`, worker/test/api-capability.test.ts).

export const app = new Hono<AppEnv>();

// Known errors keep their status and JSON body; anything else is a 500 that
// does not leak the cause (it goes to the Worker log instead): JSON for API
// callers, an HTML page for the consent page's browser.
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return unexpected(c.req.raw);
});

/** The 500 for a failure nobody handled, in the caller's format. */
export function unexpected(request: Request): Response {
  if (new URL(request.url).pathname === '/authorize') return unexpectedPage();
  return new Response(JSON.stringify(errorBody('unexpected')), {
    status: 500,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// Unknown /api and /auth routes answer in JSON like every other error there, unknown /v1 routes
// in Notion's error object (other paths are the web app's static files and never reach the Worker).
app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (c.req.path === '/v1' || c.req.path.startsWith('/v1/')) return v1NotFound();
  if (path.startsWith('/api/') || path.startsWith('/auth/')) return c.json(errorBody('not_found'), 404);
  return c.text('Not Found', 404);
});

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));
app.route('/auth', auth);
app.route('/api/tokens', tokens);
app.route('/api/connections', connections);
app.route('/api/users', users);
app.route('/api/invites', invites);
app.route('/api/signups', signups);
app.route('/api/workspace', workspace);
app.route('/api/teamspaces', teamspaces);
app.route('/api/pages/previews', previews);
app.route('/api/pages/titles', titles);
app.route('/api/pages', shares);
app.route('/api/pages', pages);
app.route('/api/pages', content);
app.route('/api/pages', history);
app.route('/api/pages', threads);
app.route('/api/databases', databases);
app.route('/api/linked-views', linkedViews);
app.route('/api/resolve', resolve);
app.route('/api/search', search);
app.route('/api/rooms', rooms);
app.route('/api/files', files);
app.route('/api/link-preview', linkPreview);
app.route('/api/export', exportRoutes);
app.route('/api/import', importRoutes);
app.route('/api/inbox', inbox);
app.route('/api/backup', backup);
app.route('/api', tree);
app.route('/v1', v1);
app.route('/', authorize);
