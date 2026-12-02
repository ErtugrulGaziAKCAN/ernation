import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { decryptFile, encryptFile } from '../src/crypt';
import { describeAge, testKeyPair } from './helpers/age';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));

describeAge('crypt', () => {
  let dir: string;
  let keys: { identity: string; recipient: string };

  beforeAll(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'crypt-'));
    keys = await testKeyPair(dir);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('encrypt then decrypt with the identity gives the same bytes', async () => {
    const plain = randomBytes(300_000);
    await writeFile(join(dir, 'plain.bin'), plain);
    await encryptFile(join(dir, 'plain.bin'), join(dir, 'sealed.age'), [keys.recipient]);
    const sealed = await readFile(join(dir, 'sealed.age'));
    expect(sealed.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(sealed.includes(plain.subarray(0, 64))).toBe(false);
    await decryptFile(join(dir, 'sealed.age'), join(dir, 'back.bin'), keys.identity);
    expect((await readFile(join(dir, 'back.bin'))).equals(plain)).toBe(true);
  });

  it('a wrong identity fails with age_decrypt_failed', async () => {
    const other = await testKeyPair(dir, 'other.txt');
    await writeFile(join(dir, 'p2.txt'), 'gizli değil ama yine de');
    await encryptFile(join(dir, 'p2.txt'), join(dir, 'p2.age'), [keys.recipient]);
    await expect(decryptFile(join(dir, 'p2.age'), join(dir, 'p2.out'), other.identity)).rejects.toMatchObject({ code: 'age_decrypt_failed' });
    await expect(readFile(join(dir, 'p2.out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an invalid recipient → age_recipient_invalid', async () => {
    await writeFile(join(dir, 'p3.txt'), 'x');
    for (const recipients of [[], ['age1short'], [keys.recipient, 'ssh-ed25519 AAAA'], [keys.recipient.toUpperCase()]]) {
      await expect(encryptFile(join(dir, 'p3.txt'), join(dir, 'p3.age'), recipients)).rejects.toMatchObject({ code: 'age_recipient_invalid' });
    }
    await expect(readFile(join(dir, 'p3.age'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
