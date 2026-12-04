// Where a restore keeps its working files: the decrypted parts, the resume ledger and the reports. Plaintext
// of the workspace lives here for the days a restore takes, so the folder is private (mode 0700) and outside
// the repository; the restore deletes what it decrypted once it is done.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * `--run-dir` when given; macOS `~/Library/Application Support/ErNation/yedek`; Linux `$XDG_STATE_HOME/ernation/yedek`
 * or `~/.local/state/ernation/yedek`; created with mode 0700. Tests always pass a temp dir.
 */
export function runDir(opts: { flag?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string {
  const home = opts.env.HOME ?? homedir();
  const dir = opts.flag
    ? resolve(opts.flag)
    : opts.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'ErNation', 'yedek')
      : join(opts.env.XDG_STATE_HOME || join(home, '.local', 'state'), 'ernation', 'yedek');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
