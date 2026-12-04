// age encryption and tar packing through the `age` and `tar` commands. Recipients are public keys
// (age1…); an identity is the path of an age identity file and is never read or logged here.
import { spawn } from 'node:child_process';
import { open, readdir, rm, writeFile } from 'node:fs/promises';

export class CryptError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'CryptError';
    this.code = code;
  }
}

export const AGE_RECIPIENT = /^age1[0-9a-z]{58}$/;
/** The first line of every age file (binary format, v1). */
export const AGE_HEADER = 'age-encryption.org/v1\n';
/** The one asset stored in plain: the night's manifest (ids, sizes and hashes only; T4-4m). */
export const PLAIN_ASSET = 'manifest.json.gz';
/** A forgotten night's record (P9-R84): a night id and a time, plain too. */
const FORGET_RECORD = /^gece-\d{4}-\d{2}-\d{2}(-\d+)?\.unutuldu$/;

/** True when `file` starts with the age header. */
export async function isAgeFile(file: string): Promise<boolean> {
  const fh = await open(file, 'r');
  try {
    const head = Buffer.alloc(AGE_HEADER.length);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.toString('latin1') === AGE_HEADER;
  } finally {
    await fh.close();
  }
}

/**
 * The last check before an upload (P9-R82): every asset but the manifest (and a forgotten night's record)
 * is named `….age` and is age ciphertext; anything else throws `not_ciphertext` and is not sent.
 */
export async function assertUploadable(name: string, file: string): Promise<void> {
  if (name === PLAIN_ASSET || FORGET_RECORD.test(name)) return;
  if (!name.endsWith('.age') || !(await isAgeFile(file))) throw new CryptError('not_ciphertext');
}

/** Encrypts `src` to `dst` for every recipient (`age -r … -o dst src`). */
export async function encryptFile(src: string, dst: string, recipients: string[]): Promise<void> {
  if (recipients.length === 0 || !recipients.every((r) => AGE_RECIPIENT.test(r))) throw new CryptError('age_recipient_invalid');
  await requireAge();
  const args = [...recipients.flatMap((r) => ['-r', r]), '-o', dst, src];
  if ((await run('age', args)) !== 0) {
    await rm(dst, { force: true });
    throw new CryptError('age_encrypt_failed');
  }
}

/** Decrypts `src` to `dst` with the identity file at `identity` (`age -d -i identity -o dst src`). */
export async function decryptFile(src: string, dst: string, identity: string): Promise<void> {
  await requireAge();
  if ((await run('age', ['-d', '-i', identity, '-o', dst, src])) !== 0) {
    await rm(dst, { force: true });
    throw new CryptError('age_decrypt_failed');
  }
}

/** Packs the entries of `dir` (not `dir` itself) into a gzip tar. */
export async function tarGz(dir: string, dst: string): Promise<void> {
  await pack(dir, dst, '-czf');
}

export async function untarGz(src: string, dir: string): Promise<void> {
  if ((await run('tar', ['-xzf', src, '-C', dir])) !== 0) throw new CryptError('tar_failed');
}

/** Packs the entries of `dir` into a plain tar (the parts whose content is already compressed or binary). */
export async function tar(dir: string, dst: string): Promise<void> {
  await pack(dir, dst, '-cf');
}

export async function untar(src: string, dir: string): Promise<void> {
  if ((await run('tar', ['-xf', src, '-C', dir])) !== 0) throw new CryptError('tar_failed');
}

async function pack(dir: string, dst: string, mode: string): Promise<void> {
  const entries = (await readdir(dir)).sort();
  if (entries.length === 0) throw new CryptError('tar_empty');
  // The entry list goes in a file: a files part can hold thousands of ids.
  const list = `${dst}.list`;
  await writeFile(list, `${entries.join('\n')}\n`);
  try {
    if ((await run('tar', [mode, dst, '-C', dir, '-T', list])) !== 0) throw new CryptError('tar_failed');
  } finally {
    await rm(list, { force: true });
  }
}

async function requireAge(): Promise<void> {
  try {
    if ((await run('age', ['--version'])) === 0) return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  throw new CryptError('age_missing');
}

/** Runs a command with no shell; resolves its exit code, rejects only when it cannot start (ENOENT). */
function run(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE: macOS tar would add AppleDouble `._` entries.
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}
