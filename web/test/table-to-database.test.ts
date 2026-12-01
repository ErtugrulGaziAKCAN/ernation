import type { TableContent } from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';
import { convertTable, IMPORT_CHUNK, tableToDatabase, TableTooLarge } from '../src/database/table-to-database';
import { tr } from '../src/i18n/tr';

// "Veritabanına dönüştür" on a simple table (Plan 5 Task 10, F14): the header row (or the first
// row) names the properties, column 1 is the title and the others text; each row below is a row,
// its cells' inline content kept as rich text. The client creates the database, sends the rows in
// chunks of 200, and only then swaps the table for the database block.

const txt = (text: string, styles: Record<string, unknown> = {}) => ({ type: 'text' as const, text, styles });
const cell = (...content: ReturnType<typeof txt>[]) => ({ type: 'tableCell' as const, props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content });
const table = (rows: (string | ReturnType<typeof cell>)[][], headerRows?: number): TableContent => ({
  type: 'tableContent',
  columnWidths: rows[0]!.map(() => null),
  ...(headerRows !== undefined ? { headerRows } : {}),
  rows: rows.map((r) => ({ cells: r.map((c) => (typeof c === 'string' ? cell(...(c ? [txt(c)] : [])) : c)) })),
});

describe('tableToDatabase', () => {
  it('a 3×4 table with a header row gives title + 2 text properties and 3 rows', () => {
    const out = tableToDatabase(
      table(
        [
          ['Ad', 'Rol', 'Şehir'],
          ['Ayşe', 'Tasarım', 'İzmir'],
          ['Bora', 'Yazılım', ''],
          ['Can', '', 'Ankara'],
        ],
        1,
      ),
      tr,
    );
    expect(out.properties).toEqual([
      { name: 'Ad', type: 'title' },
      { name: 'Rol', type: 'rich_text' },
      { name: 'Şehir', type: 'rich_text' },
    ]);
    expect(out.rows).toEqual([
      { title: 'Ayşe', values: { Rol: [txt('Tasarım')], Şehir: [txt('İzmir')] } },
      { title: 'Bora', values: { Rol: [txt('Yazılım')] } },
      { title: 'Can', values: { Şehir: [txt('Ankara')] } },
    ]);
  });

  it('empty and duplicate header names get "Sütun 3" and "Ad 2"', () => {
    const out = tableToDatabase(table([['Ad', 'Ad', '', 'Ad'], ['a', 'b', 'c', 'd']]), tr);
    expect(out.properties.map((p) => p.name)).toEqual(['Ad', 'Ad 2', 'Sütun 3', 'Ad 3']);
    expect(out.rows[0]).toEqual({ title: 'a', values: { 'Ad 2': [txt('b')], 'Sütun 3': [txt('c')], 'Ad 3': [txt('d')] } });
  });

  it('bold text in a cell stays bold', () => {
    const out = tableToDatabase(table([['Ad', 'Not'], ['Satır', cell(txt('çok '), txt('önemli', { bold: true }))]]), tr);
    expect(out.rows[0]!.values.Not).toEqual([txt('çok '), txt('önemli', { bold: true })]);
  });

  it('1,001 rows → table_too_large_for_database', () => {
    const rows = [['Ad'], ...Array.from({ length: 1001 }, (_, i) => [`S${i}`])];
    expect(() => tableToDatabase(table(rows), tr)).toThrow(TableTooLarge);
    try {
      tableToDatabase(table(rows), tr);
    } catch (e) {
      expect(e).toMatchObject({ code: 'table_too_large_for_database', params: { max: 1000 } });
    }
    expect(tableToDatabase(table(rows.slice(0, 1001)), tr).rows).toHaveLength(1000);
  });
});

describe('convertTable', () => {
  const rows = [['Ad', 'Not'], ...Array.from({ length: 1000 }, (_, i) => [`Satır ${i + 1}`, `not ${i}`])];

  it('1,000 rows are sent in 5 chunks of 200, one after another, then the table is swapped', async () => {
    const calls: { db: string; n: number; first: string }[] = [];
    let open = 0;
    const deps = {
      createDatabase: vi.fn(async (input: { title_name: string; properties: { name: string; type: string }[] }) => {
        expect(input.title_name).toBe('Ad');
        expect(input.properties).toEqual([{ name: 'Not', type: 'rich_text' }]);
        return { id: 'db-1', schema: { properties: [{ id: 'title', name: 'Ad', type: 'title' }, { id: 'p-not', name: 'Not', type: 'rich_text' }] } };
      }),
      importRows: vi.fn(async (db: string, list: { title: string; values?: Record<string, unknown> }[]) => {
        expect(open).toBe(0);
        open++;
        await Promise.resolve();
        open--;
        calls.push({ db, n: list.length, first: list[0]!.title });
        expect(Object.keys(list[0]!.values ?? {})).toEqual(['p-not']);
        return { created: list.length };
      }),
      trash: vi.fn(async () => undefined),
      progress: vi.fn(),
    };
    const swap = vi.fn();
    expect(IMPORT_CHUNK).toBe(200);
    await expect(convertTable(table(rows, 1), tr, deps, swap)).resolves.toBe('db-1');
    expect(calls.map((c) => [c.n, c.first])).toEqual([
      [200, 'Satır 1'],
      [200, 'Satır 201'],
      [200, 'Satır 401'],
      [200, 'Satır 601'],
      [200, 'Satır 801'],
    ]);
    expect(swap).toHaveBeenCalledWith('db-1');
    expect(deps.trash).not.toHaveBeenCalled();
    expect(deps.progress.mock.calls.at(-1)).toEqual([1000, 1000]);
  });

  it('a failed chunk trashes the new database and leaves the table', async () => {
    const deps = {
      createDatabase: async () => ({ id: 'db-2', schema: { properties: [{ id: 'title', name: 'Ad', type: 'title' }, { id: 'p', name: 'Not', type: 'rich_text' }] } }),
      importRows: vi.fn(async (_db: string, list: unknown[]) => {
        if (deps.importRows.mock.calls.length === 3) throw new Error('import_limited');
        return { created: list.length };
      }),
      trash: vi.fn(async () => undefined),
      progress: () => undefined,
    };
    const swap = vi.fn();
    await expect(convertTable(table(rows, 1), tr, deps, swap)).rejects.toThrow('import_limited');
    expect(deps.importRows).toHaveBeenCalledTimes(3);
    expect(deps.trash).toHaveBeenCalledWith('db-2');
    expect(swap).not.toHaveBeenCalled();
  });
});
