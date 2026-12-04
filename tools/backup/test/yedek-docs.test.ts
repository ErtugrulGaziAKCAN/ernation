import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Plan 9 Task 6 (review F5): in the disaster runbook (YEDEK §3) RESTORE_MODE is set before the new D1 is served,
// so no sign-in or first-owner path can create a `users` row between the deploy and the secret.

const doc = readFileSync(new URL('../../../docs/YEDEK.md', import.meta.url), 'utf8');
const section3 = doc.slice(doc.indexOf('## 3. Felaket'), doc.indexOf('## 4. Aylık prova'));

describe('YEDEK §3 disaster runbook', () => {
  it('sets RESTORE_MODE before the Workers are deployed against the new D1', () => {
    const secret = section3.indexOf('wrangler secret put RESTORE_MODE');
    const deploy = section3.indexOf('wrangler deploy --config worker/wrangler.jsonc');
    expect(secret).toBeGreaterThan(0);
    expect(deploy).toBeGreaterThan(0);
    expect(secret).toBeLessThan(deploy);
  });

  it('numbers its steps in order and names the rooms-reset default', () => {
    const numbers = [...section3.matchAll(/^(\d+)\. \*\*\(sahip\)\*\*/gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    expect(section3).toContain('--no-reset-rooms');
  });
});
