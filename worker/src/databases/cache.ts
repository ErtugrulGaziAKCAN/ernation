import type { QueryRow, Schema } from '@ernation/shared';
import type { View } from './schema-ops';

// The Workspace DO's in-memory copy of the databases it touched (spec §3). D1 stays the source of
// truth: migration 0018 moves `databases.version` on every row change and stamps the row with it
// (`pages.dbv`), so `ensure` reads one version row per database plus only the rows changed since
// the version it holds (a warm database with no change reads its version row and nothing else).

/** A row as the cache holds it: the query engine's row plus what reads and writes check. */
export type CachedRow = QueryRow & { acl_id: string; icon: string | null; props_edited_at: number | null };

export type DbCache = {
  id: string;
  page: { acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; locked: number; trashed_at: number | null; title: string };
  schema: Schema;
  views: View[];
  /** `databases.version` this copy reflects: every row with a higher `dbv` is newer than the copy. */
  version: number;
  /** What the stored computed values reflect (Task 6). */
  synced: { self: number; targets: Record<string, number> };
  next_unique_id: number;
  uid_prefix: string | null;
  /** Live rows by id (trashed rows are dropped). */
  rows: Map<string, CachedRow>;
};

type DbRowOut = {
  id: string; schema: string; views: string; version: number; synced: string; next_unique_id: number; uid_prefix: string | null;
  acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; locked: number; trashed_at: number | null; title: string;
};
type PageRowOut = {
  id: string; title: string; icon: string | null; position: string; created_at: number; created_by: string; edited_at: number; edited_by: string;
  unique_num: number | null; props: string | null; computed: string | null; acl_id: string; props_edited_at: number | null; trashed_at: number | null;
};

const parseObj = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
};

/** The row's parent in the sub-item tree: the first page of the schema's parent relation, else null. */
export function parentItemOf(schema: Schema, values: Record<string, unknown>): string | null {
  if (!schema.sub_items) return null;
  const v = values[schema.sub_items.parent];
  return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
}

function rowOf(r: PageRowOut, schema: Schema): CachedRow {
  const values = parseObj<Record<string, unknown>>(r.props, {});
  return {
    id: r.id, title: r.title, position: r.position, created_at: r.created_at, created_by: r.created_by, edited_at: r.edited_at,
    edited_by: r.edited_by, unique_num: r.unique_num, values, computed: parseObj(r.computed, {}), parent_item: parentItemOf(schema, values),
    acl_id: r.acl_id, icon: r.icon, props_edited_at: r.props_edited_at,
  };
}

const ROW_COLUMNS = `id, title, icon, position, created_at, created_by, edited_at, edited_by, unique_num, props, computed, acl_id, props_edited_at, trashed_at`;

export class DbCacheStore {
  private readonly dbs = new Map<string, DbCache>();

  constructor(private readonly d1: () => D1Database) {}

  get(id: string): DbCache | undefined {
    return this.dbs.get(id);
  }

  evict(id: string): void {
    this.dbs.delete(id);
  }

  /**
   * Brings the given databases up to date in one D1 batch: each one's `databases` row and page
   * columns, and its rows (every live row when not cached, else those with `dbv` above the cached
   * version; trashed ones are dropped). `changed`: per database, the ids of the rows read (Task 6
   * recomputes them). A database that is gone (purged, or not a database) leaves the cache.
   */
  async ensure(dbIds: string[]): Promise<{ changed: Map<string, Set<string>> }> {
    const ids = [...new Set(dbIds)];
    const changed = new Map<string, Set<string>>();
    if (ids.length === 0) return { changed };
    const db = this.d1();
    const since = ids.map((id) => this.dbs.get(id)?.version ?? -1);
    const results = await db.batch([
      db.prepare(
        `SELECT d.page_id AS id, d.schema, d.views, d.version, d.synced, d.next_unique_id, d.uid_prefix,
                p.acl_id, p.space_kind, p.space_id, p.locked, p.trashed_at, p.title
         FROM databases d JOIN pages p ON p.id = d.page_id AND p.kind = 'database' WHERE d.page_id IN (SELECT value FROM json_each(?1))`,
      ).bind(JSON.stringify(ids)),
      ...ids.map((id, i) =>
        db.prepare(`SELECT ${ROW_COLUMNS} FROM pages WHERE parent_id = ?1 AND kind = 'row' AND dbv > ?2${since[i]! < 0 ? ' AND trashed_at IS NULL' : ''}`)
          .bind(id, since[i]),
      ),
    ]);
    const found = new Map(((results[0]?.results ?? []) as DbRowOut[]).map((r) => [r.id, r]));
    ids.forEach((id, i) => {
      const d = found.get(id);
      if (!d) {
        this.dbs.delete(id);
        return;
      }
      const schema = parseObj<Schema>(d.schema, { properties: [], sub_items: null });
      const views = parseObj<View[]>(d.views, []);
      let entry = this.dbs.get(id);
      const fresh = !entry;
      if (!entry || since[i]! < 0) {
        entry = { id, page: pageOf(d), schema, views, version: d.version, synced: parseObj(d.synced, { self: 0, targets: {} }), next_unique_id: d.next_unique_id, uid_prefix: d.uid_prefix, rows: new Map() };
        this.dbs.set(id, entry);
      } else {
        const subItemsMoved = JSON.stringify(entry.schema.sub_items) !== JSON.stringify(schema.sub_items);
        Object.assign(entry, { page: pageOf(d), schema, views, version: d.version, synced: parseObj(d.synced, { self: 0, targets: {} }), next_unique_id: d.next_unique_id, uid_prefix: d.uid_prefix });
        if (subItemsMoved) for (const r of entry.rows.values()) r.parent_item = parentItemOf(schema, r.values);
      }
      const set = new Set<string>();
      for (const r of (results[i + 1]?.results ?? []) as PageRowOut[]) {
        set.add(r.id);
        if (r.trashed_at !== null) entry.rows.delete(r.id);
        else entry.rows.set(r.id, rowOf(r, schema));
      }
      if (set.size > 0 || fresh) changed.set(id, set);
    });
    return { changed };
  }
}

function pageOf(d: DbRowOut): DbCache['page'] {
  return { acl_id: d.acl_id, space_kind: d.space_kind, space_id: d.space_id, locked: d.locked, trashed_at: d.trashed_at, title: d.title };
}
