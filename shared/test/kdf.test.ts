import { pbkdf2Sync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveClientKey } from '../src/kdf';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

describe('deriveClientKey', () => {
  it('is PBKDF2-SHA256 with 600000 rounds and a 32-byte base64url output', async () => {
    const salt = new Uint8Array(16).map((_, i) => i * 7 + 1);
    const key = await deriveClientKey('Çok gizli şifre 🧪', b64url(salt));
    const expected = pbkdf2Sync(Buffer.from('Çok gizli şifre 🧪', 'utf8'), salt, 600000, 32, 'sha256');
    expect(key).toBe(expected.toString('base64url'));
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('NFC-normalizes the password first: a decomposed "ş" (s + U+0327) gives the key of the composed one', async () => {
    const salt = b64url(new Uint8Array(16).fill(3));
    const composed = 'Bi\u015fey';
    const decomposed = 'Bis\u0327ey';
    expect(decomposed).not.toBe(composed);
    expect(await deriveClientKey(decomposed, salt)).toBe(await deriveClientKey(composed, salt));
  });

  it('depends on the salt', async () => {
    const a = await deriveClientKey('aynı', b64url(new Uint8Array(16).fill(1)));
    const b = await deriveClientKey('aynı', b64url(new Uint8Array(16).fill(2)));
    expect(a).not.toBe(b);
  });

  it('rejects a salt that is not 16 bytes', async () => {
    await expect(deriveClientKey('x', b64url(new Uint8Array(8)))).rejects.toThrow(/16/);
  });
});
