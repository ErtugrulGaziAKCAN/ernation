// `npm run migrate -w tools/migrate -- <command> --run <name> [--target local|staging|production]`
// (Plan 8 Task 6). The CLI never takes a secret on the command line: the Notion token and the import
// key come from the Keychain (`secrets.ts`). This task gives the skeleton: argument parsing, the run
// folder, the config, and the automatic cleanup before `extract`; the commands' work lands in
// Tasks 7, 10, 11 and 12.
import { realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MigrateError, readConfig, TARGETS, type Target } from './config';
import { assertRunName, clean, defaultBase, lockRun, runDir } from './run-dir';

export const COMMANDS = ['preflight', 'extract', 'load', 'verify', 'delta', 'rehearse-sql', 'clean'] as const;
export type Command = (typeof COMMANDS)[number];

/** BSD sysexits: a bad command line, and a command this build does not have yet. */
export const EXIT_USAGE = 64;
export const EXIT_UNAVAILABLE = 69;

export const USAGE = `Kullanım: npm run migrate -w tools/migrate -- <komut> --run <ad> [--target local|staging|production]

Komutlar:
  preflight     Taşıma öncesi denetimler ve tahmin
  extract       Notion'dan okuma (salt okunur) çalıştırma klasörüne
  load          ErNation'a yükleme (günlük D1 yazma bütçesi içinde)
  verify        Karşılaştırma raporu
  delta         Son okumadan bu yana değişenler
  rehearse-sql  Yerel provadaki SQL tuzaklarını tarama
  clean         Diğer çalıştırmaların extract/ ve files/ klasörlerini silme (raporlar kalır)
                --run verilirse o çalıştırma korunur; --older-than-days <n> yalnız eskileri siler

Çalıştırma klasörü: ${defaultBase()}/<ad> (yalnız sizin okuyabileceğiniz klasörler).
Notion anahtarı anahtar zincirinden okunur; komut satırına yazılmaz.`;

export type Args = { command: Command; run?: string; target: Target; olderThanDays?: number };

/** Parses argv after the script name; null = not a valid command line. */
export function parseArgs(argv: readonly string[]): Args | null {
  const [command, ...rest] = argv;
  if (!(COMMANDS as readonly string[]).includes(command ?? '')) return null;
  const args: Args = { command: command as Command, target: 'local' };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return null;
    i++;
    if (flag === '--run' && args.run === undefined) args.run = value;
    else if (flag === '--target' && (TARGETS as readonly string[]).includes(value)) args.target = value as Target;
    else if (flag === '--older-than-days' && args.command === 'clean' && /^\d{1,5}$/.test(value)) args.olderThanDays = Number(value);
    else return null;
  }
  if (args.run === undefined && args.command !== 'clean') return null;
  return args;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** The only place inside the repo a run may live: the tests' git-ignored folder. */
const TEST_RUNS = join(REPO_ROOT, 'tools', 'migrate', '.runs');

/** Run data is the team's Notion content: it never lands in the (public) repo's working tree. */
function assertBaseOutsideRepo(base: string): void {
  const b = resolve(base);
  const inside = (root: string) => b === root || b.startsWith(root + sep);
  if (inside(REPO_ROOT) && !inside(TEST_RUNS)) {
    throw new MigrateError('run_base_in_repo', 'Çalıştırma klasörü repo içinde olamaz; Notion verisi repoya girmez.');
  }
}

export type Io = { out: (line: string) => void; err: (line: string) => void; base?: string };

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const base = io.base ?? defaultBase();
  let release: (() => void) | undefined;
  try {
    assertBaseOutsideRepo(base);
    if (args.command === 'clean') {
      if (args.run !== undefined) assertRunName(args.run);
      const removed = await clean(base, { keepRun: args.run, olderThanDays: args.olderThanDays });
      io.out(removed.length ? `Silindi:\n${removed.map((p) => `  ${p}`).join('\n')}` : 'Silinecek bir şey yok.');
      return 0;
    }
    // Name and config are checked before anything is created.
    assertRunName(args.run!);
    await readConfig(join(base, args.run!));
    const dir = runDir(args.run!, base);
    release = lockRun(dir);
    if (args.command === 'extract') {
      // Automatic disk cleanup: only this run's raw extract and file copies are kept; the owner sees what went.
      const removed = await clean(base, { keepRun: args.run });
      if (removed.length) io.out(`Eski çalıştırmaların ham okumaları silindi (raporlar kaldı):\n${removed.map((p) => `  ${p}`).join('\n')}`);
    }
    io.err(`"${args.command}" komutu bu sürümde henüz yok (Plan 8).`);
    return EXIT_UNAVAILABLE;
  } catch (e) {
    if (e instanceof MigrateError) {
      io.err(`${e.code}: ${e.message}`);
      return 1;
    }
    throw e;
  } finally {
    release?.();
  }
}

function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
