// Referential consistency of what a night read (P9-R85). The full tables are read one after another, not as one
// snapshot, so a write between two reads can leave a row naming a parent row the night lacks (a favorite read
// before its page was purged) or one half of a pair (a database page created after `databases` was read). The
// nightly checks every reference and pair on its NDJSON, reads the tables involved once more and records what
// still does not hold in the manifest; the restore leaves out a row whose parent the night lacks, as the live
// database would have (its foreign keys cascade), and lists it in its report.
//
// The references are catalog-driven: every foreign key the catalog lists (`references`, the ones `restoreOrder`
// orders by) plus LOGICAL_REFERENCES, each only when both tables and all its columns are there. A reference of a
// table to itself is left out (the restore sends a table in key order, not parents first). Nothing here logs a
// cell value: keys only go to the manifest and the reports, as the paging key's JSON.
import { LOGICAL_REFERENCES, PAIRS, type Cell, type Pair, type Reference } from '@ernation/shared/backup';
import { cellIndex, keyOf } from './dump';
import type { CatalogTable } from './target';

export type Orphans = { table: string; parent: string; keys: string[] };
export type PairMismatch = { table: string; child: string; keys: string[] };
export type ConsistencyResult = { orphans: Orphans[]; pairs: PairMismatch[] };

const has = (t: CatalogTable | undefined, columns: string[]) => t !== undefined && columns.every((c) => t.columns.includes(c));

/** The references among `tables`: their foreign keys and the logical ones, both ends present, none to itself. */
export function referencesIn(tables: CatalogTable[]): Reference[] {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const out = new Map<string, Reference>();
  for (const r of [...tables.flatMap((t) => t.references ?? []), ...LOGICAL_REFERENCES]) {
    if (r.table === r.parent || r.columns.length === 0 || r.columns.length !== r.parent_columns.length) continue;
    if (!has(byName.get(r.table), r.columns) || !has(byName.get(r.parent), r.parent_columns)) continue;
    out.set(JSON.stringify([r.table, r.columns, r.parent, r.parent_columns]), r);
  }
  return [...out.values()];
}

/** The pairs among `tables` (both tables and every column present). */
export function pairsIn(tables: CatalogTable[]): Pair[] {
  const byName = new Map(tables.map((t) => [t.name, t]));
  return PAIRS.filter((p) => has(byName.get(p.table), [p.key, p.column]) && has(byName.get(p.child), [p.child_column]));
}

/** The values of `columns` in a row as one string, or null when one is NULL (such a row names nothing). */
export function tupleOf(table: CatalogTable, row: Cell[], columns: string[]): string | null {
  const values = columns.map((c) => row[cellIndex(table, c)]);
  return values.some((v) => v === null || v === undefined) ? null : JSON.stringify(values);
}

/** A row's paging key as the reports name it. */
export const rowKey = (table: CatalogTable, row: Cell[]) => JSON.stringify(keyOf(table, row));

/** The index of a parent's values a reference looks up. */
export const parentIndexKey = (r: Pick<Reference, 'parent' | 'parent_columns'>) => `${r.parent}|${r.parent_columns.join(',')}`;

/**
 * Checks every reference and pair among `tables` on their rows (`rows(name)` reads a table's rows again from the
 * start each time it is called). Returns the orphan rows and the pair mismatches, each list sorted.
 */
export async function checkConsistency(tables: CatalogTable[], rows: (table: string) => AsyncIterable<Cell[]>): Promise<ConsistencyResult> {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const refs = referencesIn(tables);
  const pairs = pairsIn(tables);
  // Each parent's values once per distinct column list.
  const parents = new Map<string, Set<string>>();
  for (const r of refs) {
    const k = parentIndexKey(r);
    if (parents.has(k)) continue;
    const parent = byName.get(r.parent)!;
    const values = new Set<string>();
    for await (const row of rows(r.parent)) {
      const v = tupleOf(parent, row, r.parent_columns);
      if (v !== null) values.add(v);
    }
    parents.set(k, values);
  }
  const orphans: Orphans[] = [];
  for (const r of refs) {
    const child = byName.get(r.table)!;
    const values = parents.get(parentIndexKey(r))!;
    const keys: string[] = [];
    for await (const row of rows(r.table)) {
      const v = tupleOf(child, row, r.columns);
      if (v !== null && !values.has(v)) keys.push(rowKey(child, row));
    }
    if (keys.length > 0) merge(orphans, { table: r.table, parent: r.parent, keys });
  }
  const mismatches: PairMismatch[] = [];
  for (const p of pairs) {
    const child = byName.get(p.child)!;
    const table = byName.get(p.table)!;
    const present = new Set<string>();
    for await (const row of rows(p.child)) {
      const v = tupleOf(child, row, [p.child_column]);
      if (v !== null) present.add(v);
    }
    const keys: string[] = [];
    for await (const row of rows(p.table)) {
      const id = tupleOf(table, row, [p.key]);
      const flagged = row[cellIndex(table, p.column)] === p.value;
      if (flagged !== (id !== null && present.has(id))) keys.push(rowKey(table, row));
    }
    if (keys.length > 0) mismatches.push({ table: p.table, child: p.child, keys: keys.sort() });
  }
  orphans.sort((a, b) => compare(a.table, b.table) || compare(a.parent, b.parent));
  mismatches.sort((a, b) => compare(a.table, b.table) || compare(a.child, b.child));
  return { orphans, pairs: mismatches };
}

/** The tables a result involves: both ends of every orphan and pair. */
export function involvedTables(r: ConsistencyResult): string[] {
  return [...new Set([...r.orphans.flatMap((o) => [o.table, o.parent]), ...r.pairs.flatMap((p) => [p.table, p.child])])].sort();
}

/** Adds `o` to `list`, joining the keys of the same table and parent (a table with two references to one parent). */
export function merge(list: Orphans[], o: Orphans): void {
  const same = list.find((x) => x.table === o.table && x.parent === o.parent);
  if (same) same.keys = [...new Set([...same.keys, ...o.keys])].sort();
  else list.push({ ...o, keys: [...new Set(o.keys)].sort() });
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
