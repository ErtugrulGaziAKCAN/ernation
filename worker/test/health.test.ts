import { SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
it('health answers ok with the version', async () => {
  const res = await SELF.fetch('https://ernation.test/api/health');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
});

it('an unknown /api or /auth route is a JSON 404', async () => {
  for (const [method, path] of [['GET', '/api/olmayan'], ['POST', '/api/pages/x/y/z'], ['GET', '/auth/olmayan'], ['DELETE', '/api/health']]) {
    const res = await SELF.fetch(`https://ernation.test${path}`, { method });
    expect(res.status, `${method} ${path}`).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ error: 'Bulunamadı.', code: 'not_found' });
  }
});
