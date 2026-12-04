// Plaintext scratch folders of the restore side (Plan 9 Task 6, review F11). A decrypted night, the check's
// re-dump and the migrations' temp files all sit in `tools/backup/.tmp/<command>-*` while a command runs.
// Each folder carries the pid of its run; the folder is removed when the command ends, when it is killed by
// SIGINT/SIGTERM (`installSignalCleanup`), and, for a SIGKILL or power loss, at the start of the next command
// (`sweepStaleTmp`: folders whose run is gone). Nothing here reads a file's content.
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

/** The folder prefixes the restore commands create under the tmp root. */
const PREFIXES = /^(list|migrate|check|heal)-/;
const PID_FILE = '.pid';
/** A folder with no pid file is a run that died between mkdtemp and the pid write, or an older tool's: removed once this old. */
const NO_PID_GRACE_MS = 60_000;

const tracked = new Set<string>();

/** Registers a folder to be removed when this process is killed by a signal; returns the undo. */
export function trackTmp(dir: string): () => void {
  tracked.add(dir);
  return () => void tracked.delete(dir);
}

/** Removes every tracked folder now (synchronously: it runs in a signal handler). */
export function cleanupTracked(): void {
  for (const dir of tracked) rmSync(dir, { recursive: true, force: true });
  tracked.clear();
}

/** A new 0700 folder `<root>/<prefix>XXXXXX` stamped with this process's pid and tracked for signal cleanup. */
export async function makeTmp(root: string, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(root, prefix));
  await writeFile(join(dir, PID_FILE), String(process.pid));
  trackTmp(dir);
  return dir;
}

/** Removes a folder made by `makeTmp` and stops tracking it. */
export async function removeTmp(dir: string): Promise<void> {
  tracked.delete(dir);
  await rm(dir, { recursive: true, force: true });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM';
  }
};

/** Removes the restore commands' folders under `root` whose run is gone; returns how many. A folder of a running command stays. */
export async function sweepStaleTmp(root: string, now: number = Date.now()): Promise<number> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!PREFIXES.test(name)) continue;
    const dir = join(root, name);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) continue;
    const pid = Number(await readFile(join(dir, PID_FILE), 'utf8').catch(() => ''));
    const gone = Number.isInteger(pid) && pid > 0 ? !alive(pid) : now - info.mtimeMs > NO_PID_GRACE_MS;
    if (!gone) continue;
    await rm(dir, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

/** SIGINT / SIGTERM: remove the tracked folders, then exit with the signal's code. Returns the undo. */
export function installSignalCleanup(): () => void {
  const handlers = (['SIGINT', 'SIGTERM'] as const).map((sig) => {
    const handler = () => {
      cleanupTracked();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };
    process.once(sig, handler);
    return [sig, handler] as const;
  });
  return () => {
    for (const [sig, handler] of handlers) process.off(sig, handler);
  };
}
