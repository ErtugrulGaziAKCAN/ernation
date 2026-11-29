/** Rounds, output size and salt size of the browser-side password KDF (spec §7). */
export const KDF_ITERATIONS = 600_000;
export const KDF_KEY_BYTES = 32;
export const SALT_BYTES = 16;

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toBase64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Derive the key the browser sends instead of the password:
 * the password in Unicode NFC (so "ş" typed as one character or as s + U+0327
 * on another keyboard or OS gives the same key), PBKDF2-SHA256, 600000 rounds, the user's 16-byte salt (base64url, from
 * `GET /auth/salt` or freshly made for `POST /auth/join`), 32-byte output as
 * base64url. The server only stores the SHA-256 of this key.
 */
export async function deriveClientKey(password: string, saltB64: string): Promise<string> {
  const salt = fromBase64url(saltB64);
  if (salt.length !== SALT_BYTES) throw new Error(`salt must be ${SALT_BYTES} bytes`);
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS },
    material,
    KDF_KEY_BYTES * 8,
  );
  return toBase64url(new Uint8Array(bits));
}

/** A fresh random salt for a new password (join or reset), base64url. */
export function newSalt(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
}
