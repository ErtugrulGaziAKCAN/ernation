// Which Notion database objects become ErNation databases (Plan 8). A Notion linked database — another
// database object over a data source whose own database (the data source's parent) is in the extract
// — is no database of its own: its block becomes a linked view of that database (Task 11, 8928787).
// A root of the inventory is never treated so (Task 11b, 2c17289). Preflight selects with this, so its
// counts, prefixes and formula lines match what the load and verify see (review round 1, finding 5).
// TODO(Plan 8 integration): buildRecords' own copy of this rule (Task 11's branch) should call this.
import { uuidOf } from '@ernation/shared/src/notion/ids';
import type { NotionDatabase } from '../notion/types';
import type { NotionDataSource } from '../transform/context';

const norm = (id: string) => uuidOf(id) ?? id;

/** Linked database object id → the data source it shows. */
export function linkedDatabaseCopies(
  databases: ReadonlyMap<string, NotionDatabase>,
  dataSources: ReadonlyMap<string, NotionDataSource>,
  rootIds: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const db of databases.values()) {
    const refs = db.data_sources ?? [];
    if (refs.length !== 1 || rootIds.has(db.id)) continue;
    const ds = dataSources.get(refs[0]!.id) ?? dataSources.get(norm(refs[0]!.id));
    const ownRaw = (ds?.parent as { database_id?: unknown } | undefined)?.database_id;
    const own = typeof ownRaw === 'string' ? norm(ownRaw) : null;
    if (!ds || own === null || own === db.id) continue;
    const owner = databases.get(own);
    if (owner && (owner.data_sources ?? []).some((r) => norm(r.id) === ds.id)) out.set(db.id, ds.id);
  }
  return out;
}

/**
 * ErNation database id → its data source (parent rewritten to that id), for every database object of
 * the extract that is not in Notion's trash and not a linked copy: one per data source (P8-R88; the
 * first keeps the database's id, the others take their data source's). `dbOfDs`: data source → id.
 */
export function liveDatabases(
  databases: ReadonlyMap<string, NotionDatabase>,
  dataSources: ReadonlyMap<string, NotionDataSource>,
  rootIds: ReadonlySet<string>,
): { dbs: Map<string, { ds: NotionDataSource }>; dbOfDs: Map<string, string>; linked: Map<string, string> } {
  const linked = linkedDatabaseCopies(databases, dataSources, rootIds);
  const dbs = new Map<string, { ds: NotionDataSource }>();
  const dbOfDs = new Map<string, string>();
  for (const db of databases.values()) {
    if (db.in_trash || linked.has(db.id)) continue;
    (db.data_sources ?? []).forEach((ref, i) => {
      const ds = dataSources.get(ref.id) ?? dataSources.get(norm(ref.id));
      if (!ds) return;
      const ern = i === 0 ? db.id : norm(ref.id);
      dbs.set(ern, { ds: { ...ds, parent: { type: 'database_id', database_id: ern } } });
      dbOfDs.set(ds.id, ern);
    });
  }
  return { dbs, dbOfDs, linked };
}
