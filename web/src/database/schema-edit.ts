import type { Schema } from '@ernation/shared';
import { ApiError } from '../api';
import type { SchemaOp } from './PropertyMenu';

// How the property menus write a database's schema (Plan 4 Task 11, P4-R79, P4-R81). Every PATCH
// says which databases.version it was built on (`if_schema_version`); when someone changed the
// database in between, the server answers 409 schema_conflict with the current schema and
// version, and the edit is built again on those and sent again (at most twice more). An edit is
// built on the newest schema this window knows: the store's, or the last save's answer when the
// store has not caught up (a failed re-read never makes an edit undo an earlier one), read again
// first when the store heard of a newer version (rows written since move it too), so a conflict
// is left for edits that really cross. Edits that
// must not overtake each other (option changes, colour arrows) run one after another (`enqueue`).
// Once a save answered, the store is read again until it holds that version; a re-read that fails
// is the store's own stale notice, never this edit's error.

export const MAX_SCHEMA_RETRIES = 2;

export type SchemaBase = { schema: Schema; version: number };
/** Ops, or how to build them on a schema; a builder that answers null has nothing to send. */
export type SchemaEditBuild = SchemaOp[] | ((schema: Schema) => SchemaOp[] | null);

export type SchemaEditDeps = {
  /** PATCH /api/databases/:id/schema with `if_schema_version`. */
  patch(ops: SchemaOp[], ifVersion: number): Promise<SchemaBase>;
  /** The schema and version the store holds now (null before its first read). */
  store(): SchemaBase | null;
  /** Reads the schema and rows again; reports its own failure. */
  refresh(): Promise<void>;
  /** The newest version heard of (queries, live notices); above the base's, the base is read first. */
  seen?(): number;
  /** GET /api/databases/:id: the schema and version now. */
  read?(): Promise<SchemaBase>;
};

export type SchemaEdit = {
  /** The newest schema and version this window knows. */
  newest(): SchemaBase | null;
  /** Sends the ops (rebuilt on a conflict); resolves with the new schema once the store holds it, or null when there was nothing to send. Throws the server's refusal. */
  apply(build: SchemaEditBuild): Promise<Schema | null>;
  /** Runs `fn` after every edit queued before it has answered. */
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
};

const conflictBase = (e: unknown): SchemaBase | null => {
  if (!(e instanceof ApiError) || e.code !== 'schema_conflict' || !e.body) return null;
  const schema = e.body.current_schema as Schema | undefined;
  const version = e.body.version;
  return schema && Array.isArray(schema.properties) && typeof version === 'number' ? { schema, version } : null;
};

export function createSchemaEdit(deps: SchemaEditDeps): SchemaEdit {
  let last: SchemaBase | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const newest = (): SchemaBase | null => {
    const held = deps.store();
    if (!held) return last;
    return last && last.version > held.version ? last : held;
  };

  async function apply(build: SchemaEditBuild): Promise<Schema | null> {
    let base = newest();
    if (!base) throw new Error('schema not loaded');
    // The database moved since the schema was read (a row write moves its version too): read it
    // now rather than send a version the server is sure to refuse.
    if (deps.read && (deps.seen?.() ?? 0) > base.version) {
      try {
        base = await deps.read();
        if (!last || base.version > last.version) last = base;
      } catch {
        // the PATCH below answers for itself
      }
    }
    for (let attempt = 0; ; attempt++) {
      const ops = typeof build === 'function' ? build(base.schema) : build;
      if (!ops || ops.length === 0) return null;
      let saved: SchemaBase;
      try {
        saved = await deps.patch(ops, base.version);
      } catch (e) {
        const current = conflictBase(e);
        if (current && attempt < MAX_SCHEMA_RETRIES) {
          base = current;
          if (!last || current.version > last.version) last = current;
          continue;
        }
        throw e;
      }
      if (!last || saved.version > last.version) last = saved;
      for (let i = 0; i < 3 && (deps.store()?.version ?? 0) < saved.version; i++) {
        try {
          await deps.refresh();
        } catch {
          break;
        }
      }
      return saved.schema;
    }
  }

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  return { newest, apply, enqueue };
}
