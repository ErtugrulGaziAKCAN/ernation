import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import pkg from '../package.json';
import { shares, teamspaces } from './acl/routes';
import { auth } from './auth/routes';
import { tokens } from './auth/tokens';
import type { AppEnv } from './env';

const app = new Hono<AppEnv>();

// Known errors keep their status and JSON body; anything else is a JSON 500
// that does not leak the cause (it goes to the Worker log instead).
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return c.json({ error: 'Beklenmeyen bir hata oluştu.' }, 500);
});

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));
app.route('/auth', auth);
app.route('/api/tokens', tokens);
app.route('/api/teamspaces', teamspaces);
app.route('/api/pages', shares);

export default app;
