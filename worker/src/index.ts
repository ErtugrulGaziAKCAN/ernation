import { Hono } from 'hono';
import pkg from '../package.json';
import { auth } from './auth/routes';
import type { AppEnv } from './env';

const app = new Hono<AppEnv>();

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));
app.route('/auth', auth);

export default app;
