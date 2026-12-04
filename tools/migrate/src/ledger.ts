// The run's ledger (Plan 8 Task 6): `<run>/ledger.jsonl`, append-only, one JSON line per event,
// fsynced after each line. Opening replays it: the last entry per id wins, rows written add up per
// UTC day (D1's quota day). A torn last line (a crash mid-write) is cut off; any other damaged line
// stops the run, because skipping it could load something twice or not at all (spec §14).
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MigrateError } from './config';

export type Stage = 'extracted' | 'loaded' | 'failed';
/** `read`: when the extract started reading the object (Task 7, P8-R66: freshness needs the read's minute). */
export type Entry = { id: string; stage: Stage; at: string; hash?: string; edited?: string; read?: string; code?: string };

/** One mark: an id, its stage and what the stage records. */
export type Mark = { id: string; stage: Stage; hash?: string; edited?: string; read?: string; code?: string };

type ItemLine = { t: 'item' } & Entry;
type RowsLine = { t: 'rows'; date: string; n: number; at: string };

export const LEDGER_FILE = 'ledger.jsonl';
const STAGES: readonly string[] = ['extracted', 'loaded', 'failed'];

export class Ledger {
  readonly #path: string;
  readonly #now: () => Date;
  readonly #entries = new Map<string, Entry>();
  readonly #rows = new Map<string, number>();
  /** Appends run one after another, in call order. */
  #tail: Promise<void> = Promise.resolve();

  private constructor(path: string, now: () => Date) {
    this.#path = path;
    this.#now = now;
  }

  static async open(dir: string, o: { now?: () => Date } = {}): Promise<Ledger> {
    const ledger = new Ledger(join(dir, LEDGER_FILE), o.now ?? (() => new Date()));
    await ledger.#replay();
    return ledger;
  }

  async mark(id: string, stage: Stage, data: { hash?: string; edited?: string; read?: string; code?: string }): Promise<void> {
    await this.markMany([{ id, stage, ...data }]);
  }

  /**
   * Several marks as one append and one fsync (Task 10: a batch's results). A crash mid-write leaves
   * the earlier lines and a torn last one, which the next open cuts off: those records are sent again.
   */
  async markMany(list: readonly Mark[]): Promise<void> {
    const at = this.#now().toISOString();
    const entries = list.map(({ id, stage, ...data }) => {
      if (typeof id !== 'string' || id === '') throw new MigrateError('ledger_bad_entry', 'Kayıt kimliği boş olamaz.');
      if (!STAGES.includes(stage)) throw new MigrateError('ledger_bad_entry', `Bilinmeyen aşama: ${String(stage)}.`);
      const entry: Entry = { id, stage, at };
      if (data.hash !== undefined) entry.hash = data.hash;
      if (data.edited !== undefined) entry.edited = data.edited;
      if (data.read !== undefined) entry.read = data.read;
      if (data.code !== undefined) entry.code = data.code;
      return entry;
    });
    if (entries.length === 0) return;
    await this.#append(entries.map((e): ItemLine => ({ t: 'item', ...e })));
    for (const e of entries) this.#entries.set(e.id, e);
  }

  get(id: string): Entry | undefined {
    return this.#entries.get(id);
  }

  /** Entries whose last stage is `failed`. */
  failures(): Entry[] {
    return [...this.#entries.values()].filter((e) => e.stage === 'failed');
  }

  /** Today's UTC date and the D1 rows the loader wrote on it. */
  day(): { date: string; rowsWritten: number } {
    const date = utcDate(this.#now());
    return { date, rowsWritten: this.#rows.get(date) ?? 0 };
  }

  /**
   * Counts D1 rows written today. A crash between the D1 write and this line's fsync loses the count
   * (a torn last line is dropped), so the loader counts a batch's reserve before sending it, or keeps
   * `batchWriteReserve` of headroom (Tasks 10/11).
   */
  async addRowsWritten(n: number): Promise<void> {
    if (!Number.isInteger(n) || n < 0) throw new MigrateError('ledger_bad_entry', 'Yazılan satır sayısı sıfır veya pozitif bir tam sayı olmalı.');
    const now = this.#now();
    const date = utcDate(now);
    await this.#append([{ t: 'rows', date, n, at: now.toISOString() }]);
    this.#rows.set(date, (this.#rows.get(date) ?? 0) + n);
  }

  #append(lines: (ItemLine | RowsLine)[]): Promise<void> {
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    const write = this.#tail.then(async () => {
      const fh = await open(this.#path, 'a', 0o600);
      try {
        await fh.write(text);
        await fh.sync();
      } finally {
        await fh.close();
      }
    });
    // A failed write fails its own call only; the next one still runs.
    this.#tail = write.catch(() => undefined);
    return write;
  }

  async #replay(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const end = text.lastIndexOf('\n') + 1;
    if (end < text.length) {
      // A torn last line: cut it so the next append starts on its own line.
      const fh = await open(this.#path, 'r+');
      try {
        await fh.truncate(Buffer.byteLength(text.slice(0, end)));
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
    const lines = text.slice(0, end).split('\n');
    lines.pop();
    lines.forEach((raw, i) => {
      const line = parseLine(raw);
      if (!line) throw new MigrateError('ledger_corrupt', `${LEDGER_FILE} ${i + 1}. satır bozuk; dosyayı inceleyin, yeniden yazmayın.`);
      if (line.t === 'rows') this.#rows.set(line.date, (this.#rows.get(line.date) ?? 0) + line.n);
      else {
        const { t: _t, ...entry } = line;
        this.#entries.set(entry.id, entry);
      }
    });
  }
}

function parseLine(raw: string): ItemLine | RowsLine | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.t === 'rows') {
    return typeof o.date === 'string' && Number.isInteger(o.n) && (o.n as number) >= 0 ? (o as RowsLine) : null;
  }
  if (o.t === 'item') {
    return typeof o.id === 'string' && o.id !== '' && typeof o.stage === 'string' && STAGES.includes(o.stage) ? (o as ItemLine) : null;
  }
  return null;
}

function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
