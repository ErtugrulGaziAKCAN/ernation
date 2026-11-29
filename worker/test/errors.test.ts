import { beforeAll, describe, expect, it } from 'vitest';
import { errorMessage, type ErrorCode } from '@ernation/shared';
import { bootstrapOwner, send, type Who } from './helpers';

// Task 15: every error answer carries a stable machine `code` next to the
// Turkish `error` (kept for compatibility). The web app translates the code
// into the chosen language; the table in shared/src/errors.ts is the only
// source (its own tests are in shared/test/errors.test.ts).

describe('error answers', () => {
  let owner: Who;
  beforeAll(async () => {
    owner = await bootstrapOwner('kod-sahip@ernation.test');
  });

  it('carry code and the Turkish error for that code', async () => {
    const cases: [Response, number, ErrorCode][] = [
      [await send('GET', '/api/olmayan', null), 404, 'not_found'],
      [await send('GET', '/api/tree', null), 401, 'session_required'],
      [await send('GET', `/api/pages/${crypto.randomUUID()}/share`, owner), 404, 'page_not_found'],
      [await send('POST', '/auth/login', null, { email: 'yok@ernation.test', key: 'A'.repeat(43) }), 401, 'wrong_credentials'],
      [await send('POST', '/auth/join', null, { token: 'bozuk', name: 'X', key: 'A'.repeat(43), salt: 'A'.repeat(22) }), 404, 'invite_invalid'],
      [await send('POST', '/api/pages', owner, { parent: 'x' }), 400, 'invalid_parent'],
      [await send('POST', '/api/tokens', owner, { label: '' }), 400, 'token_label_length'],
    ];
    for (const [res, status, code] of cases) {
      expect(res.status, code).toBe(status);
      const body = (await res.json()) as { error: string; code: string; params?: Record<string, unknown> };
      expect(body.code).toBe(code);
      expect(body.error).toBe(errorMessage(code, body.params));
    }
  });

  it('send the numbers a message needs as params', async () => {
    const res = await send('POST', '/api/tokens', owner, { label: 'x'.repeat(500) });
    const body = (await res.json()) as { error: string; code: string; params: { max: number } };
    expect(body).toMatchObject({ code: 'token_label_length', params: { max: expect.any(Number) } });
    expect(body.error).toContain(String(body.params.max));
  });
});
