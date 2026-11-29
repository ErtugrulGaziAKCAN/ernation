import { Hono } from 'hono';
import pkg from '../package.json';

const app = new Hono();

app.get('/api/health', (c) => c.json({ ok: true, version: pkg.version }));

export default app;
