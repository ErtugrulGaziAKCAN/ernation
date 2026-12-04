// The run's settings (Plan 8 Task 6): `<run>/migrate.config.json`, every key optional, defaults filled.
// F16: settle runs in the night window. F21: block-comment crawl sized by calls. F30: the daily D1
// write budget. The file lives in the private run folder, never in the repo.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UNIQUE_ID_PREFIX } from '@ernation/shared/src/database/schema';
import { uuidOf } from '@ernation/shared/src/notion/ids';

/** An error of the migrate tool: a stable `code` and a message for the owner. Never carries a secret. */
export class MigrateError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly notionCode?: string;
  constructor(code: string, message: string, extra: { status?: number; notionCode?: string } = {}) {
    super(message);
    this.name = 'MigrateError';
    this.code = code;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.notionCode !== undefined) this.notionCode = extra.notionCode;
  }
}

export const TARGETS = ['local', 'staging', 'production'] as const;
export type Target = (typeof TARGETS)[number];

export type MigrateConfig = {
  notionVersion: '2025-09-03';
  /** Origin of each ErNation target; '' = not set for this run. */
  targets: Record<Target, string>;
  /** Notion requests per second (Notion allows about 3). */
  rps: number;
  /** null = computed by `writeBudget`. */
  d1WriteBudget: number | null;
  /** User-entered: the highest daily D1 rows written by everything else in the account over the last 3 days. */
  otherWritesPerDay: number | null;
  /** Rows a batch may write; 600 until staging measures it. */
  batchWriteReserve: number;
  /** D1 rows written per imported page, measured on staging. */
  measuredRowsPerPage: number | null;
  blockComments: 'auto' | 'all' | 'none';
  blockCommentCallCap: number;
  settleWindow: { from: '00:00'; to: '07:00'; tz: 'Europe/Istanbul' };
  /** Largest file the run copies, in MB (≤ 100). */
  maxFileMb: number;
  /**
   * Notion database id → the unique-id prefix the user picked for it (F11): preflight lists prefixes
   * ErNation refuses (`UNIQUE_ID_PREFIX`) and prefixes two databases share; the load writes these.
   */
  uidPrefixes: Record<string, string>;
};

export const CONFIG_FILE = 'migrate.config.json';

export const DEFAULT_CONFIG: MigrateConfig = Object.freeze({
  notionVersion: '2025-09-03',
  targets: Object.freeze({ local: 'http://localhost:8787', staging: '', production: '' }),
  rps: 2.5,
  d1WriteBudget: null,
  otherWritesPerDay: null,
  batchWriteReserve: 600,
  measuredRowsPerPage: null,
  // Every block comment is read (Task 11b, P8-R95 g): `auto` (scan rows' blocks only under the cap)
  // left 18 databases unscanned in the rehearsal. The rehearsal workspace costs ~63.6k more calls.
  blockComments: 'all',
  blockCommentCallCap: 30_000,
  settleWindow: Object.freeze({ from: '00:00', to: '07:00', tz: 'Europe/Istanbul' }),
  maxFileMb: 20,
  uidPrefixes: Object.freeze({}),
}) as MigrateConfig;

/** D1 rows written per day for the whole account (Cloudflare free plan). */
const D1_DAILY_WRITES = 100_000;
/** P8-R6: the import never takes more than this in a day. */
const IMPORT_DAILY_CAP = 70_000;
/** Kept free for everything else on the day. */
const SAFETY_MARGIN = 10_000;
/** Other use assumed while the owner has not entered the last 3 days' figure. */
const ASSUMED_OTHER_WRITES = 30_000;

/** F30: the rows the loader may write today. */
export function writeBudget(config: MigrateConfig): number {
  return (
    config.d1WriteBudget ??
    Math.min(IMPORT_DAILY_CAP, D1_DAILY_WRITES - (config.otherWritesPerDay ?? ASSUMED_OTHER_WRITES) - SAFETY_MARGIN)
  );
}

/** `<runPath>/migrate.config.json` with the defaults filled; no file = the defaults. Refuses unknown keys and bad values. */
export async function readConfig(runPath: string): Promise<MigrateConfig> {
  let text: string;
  try {
    text = await readFile(join(runPath, CONFIG_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULT_CONFIG);
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid('JSON okunamadı');
  }
  return parseConfig(raw);
}

function invalid(what: string): MigrateError {
  return new MigrateError('config_invalid', `${CONFIG_FILE} geçersiz: ${what}.`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parseConfig(raw: unknown): MigrateConfig {
  if (!isObject(raw)) throw invalid('bir JSON nesnesi olmalı');
  const c = structuredClone(DEFAULT_CONFIG) as MigrateConfig;
  for (const [key, v] of Object.entries(raw)) {
    switch (key) {
      case 'notionVersion':
        if (v !== DEFAULT_CONFIG.notionVersion) throw invalid(`notionVersion yalnız ${DEFAULT_CONFIG.notionVersion} olabilir`);
        break;
      case 'targets':
        if (!isObject(v)) throw invalid('targets bir nesne olmalı');
        for (const [t, origin] of Object.entries(v)) {
          if (!(TARGETS as readonly string[]).includes(t)) throw invalid(`bilinmeyen hedef ${t}`);
          if (typeof origin !== 'string' || (origin !== '' && !isOrigin(origin))) {
            throw invalid(`targets.${t} bir https kökü olmalı (http yalnız localhost için)`);
          }
          c.targets[t as Target] = origin;
        }
        break;
      case 'rps':
        if (typeof v !== 'number' || !(v > 0 && v <= 3)) throw invalid('rps 0 ile 3 arasında olmalı');
        c.rps = v;
        break;
      case 'd1WriteBudget':
      case 'otherWritesPerDay':
      case 'measuredRowsPerPage':
        if (v !== null && !isCount(v)) throw invalid(`${key} boş ya da sıfır veya pozitif bir tam sayı olmalı`);
        c[key] = v;
        break;
      case 'batchWriteReserve':
      case 'blockCommentCallCap':
        if (!isCount(v)) throw invalid(`${key} sıfır veya pozitif bir tam sayı olmalı`);
        c[key] = v;
        break;
      case 'blockComments':
        if (v !== 'auto' && v !== 'all' && v !== 'none') throw invalid('blockComments auto, all ya da none olmalı');
        c.blockComments = v;
        break;
      case 'settleWindow':
        // F16: the window is fixed for this run; the key may only restate it.
        if (!isObject(v) || JSON.stringify(v) !== JSON.stringify(DEFAULT_CONFIG.settleWindow)) throw invalid('settleWindow 00:00–07:00 Europe/Istanbul olmalı');
        break;
      case 'uidPrefixes': {
        if (!isObject(v)) throw invalid('uidPrefixes bir nesne olmalı (veritabanı kimliği → önek)');
        const out: Record<string, string> = {};
        for (const [db, prefix] of Object.entries(v)) {
          const id = uuidOf(db);
          if (id === null) throw invalid(`uidPrefixes.${db}: bir veritabanı kimliği olmalı`);
          if (typeof prefix !== 'string' || !UNIQUE_ID_PREFIX.test(prefix)) throw invalid(`uidPrefixes.${db}: önek büyük harfle başlamalı; büyük harf, rakam ve tire (en çok 10)`);
          out[id] = prefix;
        }
        c.uidPrefixes = out;
        break;
      }
      case 'maxFileMb':
        if (typeof v !== 'number' || !(v > 0 && v <= 100)) throw invalid('maxFileMb 0 ile 100 arasında olmalı');
        c.maxFileMb = v;
        break;
      default:
        throw invalid(`bilinmeyen anahtar ${key}`);
    }
  }
  return c;
}

/** Hosts that may be reached over plain http: the local rehearsal's Worker on this Mac. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * An origin the import key and the workspace content may be sent to: `https:`, or `http:` to this
 * machine only (never cleartext over a network).
 */
function isOrigin(s: string): boolean {
  try {
    const u = new URL(s);
    if (u.origin !== s) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname));
  } catch {
    return false;
  }
}
