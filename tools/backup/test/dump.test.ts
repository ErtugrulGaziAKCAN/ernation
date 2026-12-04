import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PIECE_BYTES, WINDOW_ROWS } from '@ernation/shared/backup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dumpTable } from '../src/dump';
import { Target } from '../src/target';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));

const TURKISH = ['Ağaç gölgesinde çalışma', 'Şubat ödemeleri', 'İğne ve ırmak', 'Öğün çizelgesi', 'Üç güzel kuş'];

describe('dump', () => {
  let dir: string;
  let fake: FakeTarget;
  let target: Target;

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'dump-'));
    fake = new FakeTarget();
    target = new Target(FAKE_ORIGIN, FAKE_KEY, fake.fetch);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const lines = async (file: string) => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown[]);

  it("NDJSON of a table equals the fake's rows in paging-key order and its sha256 is stable across two dumps", async () => {
    // 1,203 pages inserted out of rid order, each ~9 KB of Turkish text: several windows by rows and bytes.
    const insert = fake.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (?, ?, ?, ?, ?)');
    const rids = Array.from({ length: 1203 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
    for (const rid of rids) insert.run(rid, `p-${String(rid).padStart(5, '0')}`, TURKISH[rid % 5]!, `${TURKISH[(rid + 1) % 5]} `.repeat(400), 1_700_000_000 + rid);
    const linkInsert = fake.db.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?, ?)');
    for (let i = 0; i < 1200; i++) linkInsert.run(`p-${String(1203 - (i % 40)).padStart(5, '0')}`, `p-${String(i).padStart(5, '0')}`);
    fake.db.prepare('INSERT INTO notes (body, data) VALUES (?, ?), (?, ?)').run('ilk not', Buffer.from([1, 2, 3]), null, null);

    const pages = fake.describe('pages');
    const first = await dumpTable(target, pages, join(dir, 'pages-1.ndjson'));
    const second = await dumpTable(target, pages, join(dir, 'pages-2.ndjson'));
    const expected = (fake.db.prepare('SELECT rid, id, title, content_md, edited_at FROM pages ORDER BY rid').all() as Record<string, unknown>[]).map((r) => Object.values(r));
    expect(await lines(join(dir, 'pages-1.ndjson'))).toEqual(expected);
    expect(first).toEqual({ rows: 1203, plain_sha256: createHash('sha256').update(await readFile(join(dir, 'pages-1.ndjson'))).digest('hex') });
    expect(second).toEqual(first);
    const windows = fake.asked.filter((p) => p.startsWith('/rows/pages'));
    expect(windows.length).toBeGreaterThan(2 * Math.ceil(1203 / WINDOW_ROWS));

    // WITHOUT ROWID with a two-column key: a JSON-array cursor, every link once.
    const links = await dumpTable(target, fake.describe('page_links'), join(dir, 'links.ndjson'));
    const linkRows = await lines(join(dir, 'links.ndjson'));
    expect(links.rows).toBe(1200);
    expect(linkRows).toEqual((fake.db.prepare('SELECT from_id, to_id FROM page_links ORDER BY from_id, to_id').all() as Record<string, unknown>[]).map((r) => Object.values(r)));
    expect(fake.asked.some((p) => p.startsWith('/rows/page_links?after=') && decodeURIComponent(p).includes('["p-'))).toBe(true);

    // No PRIMARY KEY: each row starts with its rowid; a small blob is {$b: hex}; NULL stays null.
    await dumpTable(target, fake.describe('notes'), join(dir, 'notes.ndjson'));
    expect(await lines(join(dir, 'notes.ndjson'))).toEqual([
      [1, 'ilk not', { $b: '010203' }],
      [2, null, null],
    ]);
  });

  it('a table of exactly 500 rows ends with an empty answer (Task 1: a full window has a next)', async () => {
    const insert = fake.db.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?, ?)');
    for (let i = 0; i < 500; i++) insert.run('a', `b-${String(i).padStart(3, '0')}`);
    const links = await dumpTable(target, fake.describe('page_links'), join(dir, 'links.ndjson'));
    expect(links.rows).toBe(500);
    expect(fake.asked.filter((p) => p.startsWith('/rows/page_links'))).toHaveLength(2);
  });

  it('a big cell rewritten between its pieces fails with cell_changed', async () => {
    const before = randomBytes(1_200_000);
    fake.db.prepare('INSERT INTO notes (body, data) VALUES (?, ?)').run('x', before);
    fake.onPiece = (offset) => {
      if (offset === 500_000) fake.db.prepare('UPDATE notes SET data = ?').run(randomBytes(1_200_000));
    };
    await expect(dumpTable(target, fake.describe('notes'), join(dir, 'notes.ndjson'))).rejects.toMatchObject({ code: 'cell_changed' });
  });

  it('a big text cell that is not valid UTF-8 fails with cell_changed', async () => {
    // A text cell whose bytes end inside a character (as when a piece is torn by an edit).
    fake.db.prepare('INSERT INTO notes (body, data) VALUES (CAST(? AS TEXT), NULL)').run(Buffer.concat([Buffer.from('ğ'.repeat(300_000)), Buffer.from([0xc4])]));
    await expect(dumpTable(target, fake.describe('notes'), join(dir, 'notes.ndjson'))).rejects.toMatchObject({ code: 'cell_changed' });
  });

  it('a $big text cell (1.7 MB CJK) and a $big blob cell (1.8 MB) are resolved to their full values through 500,000-byte pieces', async () => {
    const cjk = '漢字かな交じり文한국어'.repeat(Math.ceil(1_700_000 / 33)).slice(0, 566_667);
    const blob = randomBytes(1_800_000);
    expect(Buffer.byteLength(cjk)).toBeGreaterThan(1_699_000);
    fake.db.prepare('INSERT INTO notes (body, data) VALUES (?, ?), (?, ?)').run('küçük', null, cjk, blob);
    fake.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (7, ?, ?, ?, 1)').run('p-7', 'Büyük sayfa', cjk);

    const notes = await dumpTable(target, fake.describe('notes'), join(dir, 'notes.ndjson'));
    const rows = await lines(join(dir, 'notes.ndjson'));
    expect(notes.rows).toBe(2);
    expect(rows[1]).toEqual([2, cjk, { $b: blob.toString('hex').toUpperCase() }]);
    expect(fake.pieces.filter(([t, c]) => t === 'notes' && c === 'body').map(([, , o]) => o)).toEqual([0, 500_000, 1_000_000, 1_500_000, 0]);
    expect(fake.pieces.filter(([t, c]) => t === 'notes' && c === 'data').map(([, , o]) => o)).toEqual([0, 500_000, 1_000_000, 1_500_000, 0]);
    expect(fake.asked.filter((p) => p.startsWith('/cell/notes/body')).every((p) => decodeURIComponent(p).includes('key=2&'))).toBe(true);

    await dumpTable(target, fake.describe('pages'), join(dir, 'pages.ndjson'));
    expect((await lines(join(dir, 'pages.ndjson')))[0]).toEqual([7, 'p-7', 'Büyük sayfa', cjk, 1]);
    // Every piece once, and the first again at the end (a rewrite between pieces shows there).
    expect(fake.pieces.filter(([t]) => t === 'pages').length).toBe(Math.ceil(Buffer.byteLength(cjk) / PIECE_BYTES) + 1);
  });
});
