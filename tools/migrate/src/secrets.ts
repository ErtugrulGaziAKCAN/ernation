// Secrets from the macOS Keychain (Plan 8 Task 6). The Notion token and the import key are read with
// `security find-generic-password -s <service> -w`, run without a shell; the value is never printed,
// logged, written to the run folder or put in an error. Tests inject `exec` (F45).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MigrateError } from './config';

export type SecretService = 'ernation-migrate-notion' | 'ernation-migrate-import';

export type Exec = (
  file: string,
  args: readonly string[],
  options: { shell: false; encoding: 'utf8'; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile) as unknown as Exec;

/** `security`'s exit status when no item matches (errSecItemNotFound). */
const ITEM_NOT_FOUND = 44;

/** The command the owner runs to store the secret; `-w` last makes `security` prompt for it. */
export function addCommand(service: SecretService): string {
  return `security add-generic-password -s ${service} -a ernation -w`;
}

export async function readSecret(service: SecretService, exec: Exec = execFileAsync): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await exec('security', ['find-generic-password', '-s', service, '-w'], {
      shell: false,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024,
    }));
  } catch (e) {
    // Neither the error nor its output goes further: either could hold the value.
    const status = (e as { code?: unknown }).code;
    if (status === ITEM_NOT_FOUND) throw missing(service);
    throw new MigrateError(
      'secret_unreadable',
      `Anahtar zincirindeki ${service} kaydı okunamadı${typeof status === 'number' ? ` (security çıkış kodu ${status})` : ''}. Erişim isteğini onaylayıp yeniden deneyin.`,
    );
  }
  const value = stdout.replace(/\r?\n$/, '');
  if (value === '') throw missing(service);
  return value;
}

function missing(service: SecretService): MigrateError {
  return new MigrateError('secret_missing', `Anahtar zincirinde ${service} kaydı yok. Kaydetmek için: ${addCommand(service)}`);
}
