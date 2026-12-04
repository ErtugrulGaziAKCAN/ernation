// `npm run migrate -w tools/migrate -- <command> --run <name> [--target local|staging|production]`
// (Plan 8 Task 6). The CLI never takes a secret on the command line: the Notion token and the import
// key come from the Keychain (`secrets.ts`). Task 6 gave the skeleton (arguments, run folder, config,
// cleanup before `extract`); Task 10 wires `extract`, `load` and `delta`; Task 11 `verify` and
// `freeze`; Task 12 `preflight` and `rehearse-sql`.
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MigrateError, readConfig, TARGETS, type MigrateConfig, type Target } from './config';
import { deltaSince, extract, extractExitCode } from './extract/walk';
import { INVENTORY_FILE, readInventory } from './inventory';
import { Ledger } from './ledger';
import { delta, recordFreeze, voidSweep } from './load/delta';
import { loadWaiting } from './load/wait';
import { EXIT_DATAERR, load, LoadStop, recordCloseAnswer, type LoadResult } from './load/send';
import { NotionClient } from './notion/client';
import { CHECK_LABELS, preflight } from './preflight';
import { rehearseSql } from './rehearse-sql';
import { assertRunName, clean, defaultBase, lockRun, runDir } from './run-dir';
import { readSecret, type SecretService } from './secrets';
import { TransformError } from './transform/context';
import { compare, notionProbe, type Probe } from './verify/compare';
import { ACCEPTED_FILE, openDiffs, readAccepted, writeReport } from './verify/report';

export const COMMANDS = ['preflight', 'extract', 'load', 'verify', 'delta', 'freeze', 'rehearse-sql', 'clean', 'close-report'] as const;
export type Command = (typeof COMMANDS)[number];

/** BSD sysexits: a bad command line, and a command this build does not have yet. */
export const EXIT_USAGE = 64;
export const EXIT_UNAVAILABLE = 69;

export const USAGE = `Kullanım: npm run migrate -w tools/migrate -- <komut> --run <ad> [--target local|staging|production]

Komutlar:
  preflight     Taşıma öncesi denetimler ve tahmin
  extract       Notion'dan okuma (salt okunur) çalıştırma klasörüne
  load          ErNation'a yükleme (günlük D1 yazma bütçesi içinde)
  verify        Karşılaştırma raporu (report/report.md); --accept <dosya> kabul listesi (varsayılan
                <çalıştırma>/accepted.json), --strict zamana bağlı ve Notion'da kesilmiş değerlerde de başarısız
  delta         Son okumadan bu yana değişenler (okuma, yükleme, Notion'da silinen satırlar)
  freeze        Düzenleme dondurmasının başladığını kaydeder (yorum taraması yalnız bundan sonra
                başlamış yarım bir geçişi sürdürür)
  rehearse-sql  Yerel provadaki SQL tuzaklarını tarama (planlayıcı denetimi, yerel provanın D1'i üzerinde)
                --state <klasör>: yerel Worker'ın --persist-to klasörü (varsayılan <çalıştırma>/local-state)
  close-report  Kapatma yanıtının (Ayarlar'dan kaydedilen JSON) düşürülen ilişkilerini rapora yazma
                --answer <dosya> gerekir
  clean         Diğer çalıştırmaların extract/ ve files/ klasörlerini silme (raporlar kalır)
                --run verilirse o çalıştırma korunur; --older-than-days <n> yalnız eskileri siler

Seçenekler:
  --settle-now      load, delta: hesaplamayı gece penceresini (00:00–07:00 TSİ) beklemeden çalıştırır
  --no-wait         load: günlük D1 bütçesi dolunca 00:00 UTC'yi (03:00 TSİ) beklemeden çıkar (kod 75)
  --comments-sweep  delta: her sayfanın, satırın ve bloğun yorumlarını yeniden okur (geçiş günü)

Çalıştırma klasörü: ${defaultBase()}/<ad> (yalnız sizin okuyabileceğiniz klasörler).
Notion anahtarı anahtar zincirinden okunur; komut satırına yazılmaz.`;

export type Args = { command: Command; run?: string; target: Target; olderThanDays?: number; settleNow?: true; commentsSweep?: true; strict?: true; noWait?: true; answer?: string; state?: string; accept?: string };

/** Switches without a value, and the commands that take them. */
const SWITCHES: Record<string, { key: 'settleNow' | 'commentsSweep' | 'noWait' | 'strict'; commands: readonly Command[] }> = {
  '--settle-now': { key: 'settleNow', commands: ['load', 'delta'] },
  '--no-wait': { key: 'noWait', commands: ['load'] },
  '--comments-sweep': { key: 'commentsSweep', commands: ['delta'] },
  '--strict': { key: 'strict', commands: ['verify'] },
};

/** Parses argv after the script name; null = not a valid command line. */
export function parseArgs(argv: readonly string[]): Args | null {
  const [command, ...rest] = argv;
  if (!(COMMANDS as readonly string[]).includes(command ?? '')) return null;
  const args: Args = { command: command as Command, target: 'local' };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const sw = SWITCHES[flag];
    if (sw) {
      if (!sw.commands.includes(args.command) || args[sw.key]) return null;
      args[sw.key] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return null;
    i++;
    if (flag === '--run' && args.run === undefined) args.run = value;
    else if (flag === '--target' && (TARGETS as readonly string[]).includes(value)) args.target = value as Target;
    else if (flag === '--older-than-days' && args.command === 'clean' && /^\d{1,5}$/.test(value)) args.olderThanDays = Number(value);
    else if (flag === '--answer' && args.command === 'close-report' && args.answer === undefined) args.answer = value;
    else if (flag === '--state' && args.command === 'rehearse-sql' && args.state === undefined) args.state = value;
    else if (flag === '--accept' && args.command === 'verify' && args.accept === undefined) args.accept = value;
    else return null;
  }
  if (args.run === undefined && args.command !== 'clean') return null;
  if (args.command === 'close-report' && args.answer === undefined) return null;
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

export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  base?: string;
  /** The Keychain read (tests pass a fake; the value is never printed). */
  secret?: (service: SecretService) => Promise<string>;
  /** ErNation's fetch (tests). */
  fetch?: typeof fetch;
  /** Notion's fetch and the file host's (tests). */
  notionFetch?: typeof fetch;
  fetchFile?: typeof fetch;
  now?: () => number;
  /** The wait for the UTC rollover (tests). */
  sleep?: (ms: number) => Promise<void>;
};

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
    const config = await readConfig(dir);
    if (args.command === 'extract') return await runExtract(dir, config, io);
    if (args.command === 'load' || args.command === 'delta') return await runLoad(args, dir, config, io);
    if (args.command === 'preflight') return await runPreflight(args, dir, config, io);
    if (args.command === 'rehearse-sql') {
      const r = await rehearseSql({ dir, ...(args.state ? { state: resolve(args.state) } : {}), log: io.out });
      return r.exitCode;
    }
    if (args.command === 'verify') return await runVerify(args, dir, config, io);
    if (args.command === 'freeze') {
      const at = new Date((io.now ?? Date.now)());
      await recordFreeze(dir, at);
      io.out(`Dondurma başlangıcı kaydedildi: ${at.toISOString()} (map/freeze.json).`);
      return 0;
    }
    if (args.command === 'close-report') {
      const n = await recordCloseAnswer(dir, JSON.parse(await readFile(args.answer!, 'utf8')) as unknown);
      io.out(`Kapatmada düşürülen ilişki: ${n} (report/close-relations-dropped.json).`);
      return 0;
    }
    io.err(`"${args.command}" komutu bu sürümde henüz yok (Plan 8).`);
    return EXIT_UNAVAILABLE;
  } catch (e) {
    if (e instanceof LoadStop) {
      io.err(e.message);
      return e.exitCode;
    }
    if (e instanceof MigrateError) {
      io.err(`${e.code}: ${e.message}`);
      return 1;
    }
    if (e instanceof TransformError) {
      // Preflight's ground (an unmapped person, a page whose parent is not in the extract): ids only.
      io.err(`${e.code}: ${e.object}${e.detail ? ` (${e.detail})` : ''}`);
      return EXIT_DATAERR;
    }
    throw e;
  } finally {
    release?.();
  }
}

const secretOf = (io: Io) => io.secret ?? ((service: SecretService) => readSecret(service));

function notionClient(token: string, config: MigrateConfig, io: Io): NotionClient {
  return new NotionClient({ token, version: config.notionVersion, rps: config.rps, ...(io.notionFetch ? { fetch: io.notionFetch } : {}) });
}

/** Preflight's exit code when a check fails (the report says which). */
export const EXIT_PREFLIGHT = 2;

/** `preflight` (Task 12): every check printed with its label; exit 0 only when all pass. */
async function runPreflight(args: Args, dir: string, config: MigrateConfig, io: Io): Promise<number> {
  const r = await preflight({
    dir,
    config,
    target: config.targets[args.target],
    secret: secretOf(io),
    notionClient: (token) => notionClient(token, config, io),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  for (const c of r.checks) {
    io.out(`${c.ok ? '✓' : '✗'} ${CHECK_LABELS[c.name] ?? c.name}`);
    for (const l of c.detail.split('\n')) io.out(`    ${l}`);
    for (const w of c.warnings ?? []) io.out(`    uyarı: ${w}`);
  }
  io.out(r.ok ? 'Bütün denetimler geçti.' : `Geçmeyen denetim: ${r.checks.filter((c) => !c.ok).length} (report/preflight.json).`);
  return r.ok ? 0 : EXIT_PREFLIGHT;
}

/** `extract`: the whole workspace from the inventory's roots into the run folder (Task 7). */
async function runExtract(dir: string, config: MigrateConfig, io: Io): Promise<number> {
  const inventory = readInventory(join(dir, INVENTORY_FILE));
  const token = await secretOf(io)('ernation-migrate-notion');
  const r = await extract({
    client: notionClient(token, config, io),
    ledger: await Ledger.open(dir),
    dir,
    inventory,
    config,
    ...(io.fetchFile ? { fetchFile: io.fetchFile } : {}),
  });
  io.out(`Okundu: ${r.objects} nesne, ${r.files} dosya (${r.bytes} bayt), ${r.commentCalls} yorum çağrısı, ${r.failures} hata.`);
  return extractExitCode(r);
}

/** `load` and `delta` (Task 10): the target's address from the config, the import key from the Keychain. */
async function runLoad(args: Args, dir: string, config: MigrateConfig, io: Io): Promise<number> {
  const target = config.targets[args.target];
  if (target === '') throw new MigrateError('target_missing', `migrate.config.json içinde targets.${args.target} adresi yok.`);
  const since = args.command === 'delta' ? await deltaSince(dir) : null;
  if (args.command === 'delta' && since === null) throw new MigrateError('delta_without_extract', 'Önce tam bir extract bitmeli; delta onun başlangıcından bu yana okunanı yükler.');
  const key = await secretOf(io)('ernation-migrate-import');
  const base = {
    dir,
    target,
    key,
    ledger: await Ledger.open(dir),
    config,
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(io.now ? { now: io.now } : {}),
    ...(args.settleNow ? { settleNow: true } : {}),
    log: io.out,
  };
  let r: LoadResult;
  if (args.command === 'delta') {
    const token = await secretOf(io)('ernation-migrate-notion');
    const d = await delta({ ...base, since: since!, client: notionClient(token, config, io), ...(io.fetchFile ? { fetchFile: io.fetchFile } : {}), ...(args.commentsSweep ? { commentsSweep: true } : {}) });
    io.out(`Okundu: ${d.extract.objects} nesne, ${d.extract.failures} hata. Çöpe giden satır: ${d.trashed.length}.`);
    if (d.unreached.length) io.out(`Notion'da değişen ama köklerin dışında kalan ${d.unreached.length} sayfa (envantere eklenmeli): report/delta-unreached.json`);
    r = d;
  } else {
    await voidSweep(dir);
    // At the day's budget the load waits for 00:00 UTC and goes on (P8-R106); --no-wait exits 75.
    r = await loadWaiting(() => load(base), {
      wait: !args.noWait,
      now: io.now ?? Date.now,
      sleep: io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      log: io.out,
    });
  }
  io.out(`Gönderildi: ${r.sent}, uygulandı: ${r.applied}, aynı: ${r.unchanged}, ertelendi: ${r.deferred}, atlanan favori: ${r.skipped}, yazılan satır: ${r.rowsWritten}.`);
  if (r.failures.length) io.out(`Reddedilen ya da yerleşemeyen ${r.failures.length} kayıt (report/load-failures.json); aynı komut yeniden dener.`);
  if (r.pending.length) io.out(`Henüz yüklenmemiş ${r.pending.length} kayıt (report/load-pending.json).`);
  if (r.message) io.out(r.message);
  return r.exitCode;
}

/**
 * `verify` (Task 11): the comparison against the target through the import key, then the report.
 * Notion is asked (read-only) only about the targets of dropped items the extract does not hold. Run
 * it after the load or delta has answered (the D1 copy is written before `importContent` answers).
 */
async function runVerify(args: Args, dir: string, config: MigrateConfig, io: Io): Promise<number> {
  const target = config.targets[args.target];
  if (target === '') throw new MigrateError('target_missing', `migrate.config.json içinde targets.${args.target} adresi yok.`);
  const accepted = readAccepted(args.accept ?? join(dir, ACCEPTED_FILE));
  const key = await secretOf(io)('ernation-migrate-import');
  let probe: Probe | undefined;
  const probeOf = async (id: string) => {
    probe ??= notionProbe(notionClient(await secretOf(io)('ernation-migrate-notion'), config, io));
    return probe(id);
  };
  const reached = JSON.parse(await readFile(join(dir, 'report', 'extract-reached.json'), 'utf8').catch(() => '{}')) as { started?: string };
  const started = reached.started ? Date.parse(reached.started) : (io.now ?? Date.now)();
  const t0 = (io.now ?? Date.now)();
  const r = await compare(dir, target, key, { referenceTime: started, probe: probeOf, ...(io.fetch ? { fetch: io.fetch } : {}) });
  const v = await writeReport(dir, r, { accepted, ...(args.strict ? { strict: true } : {}), meta: { hedef: args.target, 'süre (ms)': (io.now ?? Date.now)() - t0 } });
  io.out(`Fark: ${openDiffs(r, accepted).length}${openDiffs(r, accepted).length !== r.diffs.length ? ` (kabul edilen ${r.diffs.length - openDiffs(r, accepted).length})` : ''}, zamana bağlı: ${r.timeDependent.length}, eşitlik kuralına duyarlı: ${r.paritySensitive.length}, Notion'da kesilmiş: ${r.notionTruncated.length} (report/report.md).`);
  for (const p of v.problems) io.err(p);
  return v.exitCode;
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
