import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { assertUploadable, decryptFile, encryptFile } from '../src/crypt';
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

  it('only age ciphertext named .age is uploadable; the manifest is the one plain asset', async () => {
    await writeFile(join(dir, 'u.txt'), 'düz metin: bir başlık');
    await encryptFile(join(dir, 'u.txt'), join(dir, 'u.age'), [keys.recipient]);
    await expect(assertUploadable('pages-1.ndjson.gz.age', join(dir, 'u.age'))).resolves.toBeUndefined();
    await expect(assertUploadable('pages-1.ndjson.gz.age', join(dir, 'u.txt'))).rejects.toMatchObject({ code: 'not_ciphertext' });
    await expect(assertUploadable('pages-1.ndjson.gz', join(dir, 'u.age'))).rejects.toMatchObject({ code: 'not_ciphertext' });
    // A file shorter than the header, and a gzip that merely sits under an .age name, are refused too.
    await writeFile(join(dir, 'kisa.age'), 'age');
    await expect(assertUploadable('kisa.age', join(dir, 'kisa.age'))).rejects.toMatchObject({ code: 'not_ciphertext' });
    await expect(assertUploadable('manifest.json.gz', join(dir, 'u.txt'))).resolves.toBeUndefined();
    // A forgotten night's record (P9-R84) is plain too; nothing else under that suffix is.
    await expect(assertUploadable('gece-2026-11-22.unutuldu', join(dir, 'u.txt'))).resolves.toBeUndefined();
    await expect(assertUploadable('pages.unutuldu', join(dir, 'u.txt'))).rejects.toMatchObject({ code: 'not_ciphertext' });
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
