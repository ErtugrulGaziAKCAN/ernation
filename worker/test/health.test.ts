import { SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';
it('health answers ok with the version', async () => {
  const res = await SELF.fetch('https://ernation.test/api/health');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
});
