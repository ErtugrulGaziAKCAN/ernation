import { describe, expect, it } from 'vitest';
import { readSecret, type Exec } from '../src/secrets';

// Plan 8 Task 6 (F45): the Keychain is reached only through an injected exec; no test runs `security`.

const SECRET = 'test-only-value-9c2e'; // fake; kept under 24 characters for the gitleaks rules

function fakeExec(answer: { stdout?: string; error?: Error & { code?: number | string; stdout?: string; stderr?: string } }) {
  const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  const exec: Exec = async (file, args, options) => {
    calls.push({ file, args, options: { ...options } });
    if (answer.error) throw answer.error;
    return { stdout: answer.stdout ?? '', stderr: '' };
  };
  return { exec, calls };
}

describe('readSecret', () => {
  it('readSecret runs security through the injected exec without a shell', async () => {
    const { exec, calls } = fakeExec({ stdout: `${SECRET}\n` });
    expect(await readSecret('ernation-migrate-notion', exec)).toBe(SECRET);
    expect(calls).toEqual([
      { file: 'security', args: ['find-generic-password', '-s', 'ernation-migrate-notion', '-w'], options: expect.objectContaining({ shell: false }) },
    ]);
  });

  it('a missing item gives secret_missing with the add command and no value', async () => {
    const error = Object.assign(new Error('Command failed: security find-generic-password -s ernation-migrate-import -w'), {
      code: 44,
      stdout: SECRET,
      stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
    });
    const { exec } = fakeExec({ error });
    const err = (await readSecret('ernation-migrate-import', exec).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('secret_missing');
    expect(err.message).toContain('ernation-migrate-import');
    expect(err.message).toContain('security add-generic-password -s ernation-migrate-import -a ernation -w');
    for (const s of [err.message, String(err), err.stack ?? '', JSON.stringify(err)]) expect(s).not.toContain(SECRET);
  });

  it('an empty item is missing too', async () => {
    const { exec } = fakeExec({ stdout: '\n' });
    const err = (await readSecret('ernation-migrate-notion', exec).catch((e: unknown) => e)) as { code: string };
    expect(err.code).toBe('secret_missing');
  });

  it('any other failure gives secret_unreadable without the output', async () => {
    const error = Object.assign(new Error(`Command failed\n${SECRET}`), { code: 51, stdout: SECRET, stderr: SECRET });
    const { exec } = fakeExec({ error });
    const err = (await readSecret('ernation-migrate-notion', exec).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('secret_unreadable');
    expect(err.message).toContain('ernation-migrate-notion');
    for (const s of [err.message, String(err), err.stack ?? '', JSON.stringify(err)]) expect(s).not.toContain(SECRET);
  });
});
