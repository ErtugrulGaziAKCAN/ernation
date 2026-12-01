import { describe, expect, it, vi } from 'vitest';
import type { PropertyDef, Schema } from '@ernation/shared';
import { ApiError, type DatabaseInfo } from '../src/api';
import { createDbStore, type LiveMessage } from '../src/database/db-store';
import { applyOptionEdit, configOf, modelOf, type OptionEdit, type OptionProp } from '../src/database/OptionsEditor';
import type { SchemaOp } from '../src/database/PropertyMenu';
import { createSchemaEdit, type SchemaBase } from '../src/database/schema-edit';

// Schema edits with a version precondition (P4-R81): two people adding an option at the same moment
// both keep theirs (the second save is refused as built on an old version and is rebuilt on the
// answer's schema); queued edits build on the newest schema known, so a failed re-read never makes
// the next one undo the last; queued saves are sent in order (colour arrows, N3).

const PROP: PropertyDef = { id: 's', name: 'Öncelik', type: 'select', config: { options: [{ id: 'x', name: 'X', color: 'default' }] } };

/** A database on the server: its schema and version; `update` replaces a property's config, as the worker does. */
function server() {
  const db = { schema: { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }, PROP], sub_items: null } as Schema, version: 1 };
  const patch = vi.fn(async (ops: SchemaOp[], ifVersion: number): Promise<SchemaBase> => {
    await Promise.resolve();
    if (ifVersion !== db.version) {
      throw new ApiError(409, 'conflict', 'schema_conflict', { version: db.version }, null, { current_schema: structuredClone(db.schema), schema_version: db.version });
    }
    for (const op of ops) {
      if (op.op !== 'update' || !op.config) continue;
      db.schema = { ...db.schema, properties: db.schema.properties.map((p) => (p.id === op.id ? ({ ...p, config: { ...p.config, ...op.config } } as PropertyDef) : p)) };
    }
    db.version++;
    return { schema: structuredClone(db.schema), version: db.version };
  });
  return { db, patch };
}

/** A window whose store holds `held` until `refresh` (which may fail) reads the server again. */
function client(srv: ReturnType<typeof server>, opts: { refreshFails?: boolean } = {}) {
  let held: SchemaBase = { schema: structuredClone(srv.db.schema), version: srv.db.version };
  const edit = createSchemaEdit({
    patch: (ops, v) => srv.patch(ops, v),
    store: () => held,
    refresh: async () => {
      if (opts.refreshFails) return;
      held = { schema: structuredClone(srv.db.schema), version: srv.db.version };
    },
  });
  const optionEdit = (e: OptionEdit) =>
    edit.enqueue(() =>
      edit.apply((schema) => {
        const p = schema.properties.find((q) => q.id === 's') as OptionProp;
        return [{ op: 'update', id: 's', config: configOf(applyOptionEdit(modelOf(p), e)) }];
      }),
    );
  return { edit, optionEdit };
}

const optionNames = (s: Schema) => (s.properties.find((p) => p.id === 's') as OptionProp).config.options.map((o) => o.name);
const add = (id: string): OptionEdit => ({ k: 'add', option: { id, name: id.toUpperCase(), color: 'default' }, group: null });

describe('schema edits', () => {
  it('two editors add options at the same time, and both survive', async () => {
    const srv = server();
    const a = client(srv);
    const b = client(srv);
    // Both built on version 1; b's save arrives second, is refused, and is rebuilt on a's result.
    await Promise.all([a.optionEdit(add('a')), b.optionEdit(add('b'))]);
    expect(optionNames(srv.db.schema)).toEqual(['X', 'A', 'B']);
    expect(srv.patch.mock.calls.map((c) => c[1])).toEqual([1, 1, 2]);
  });

  it('the queue never undoes its own earlier edit, even when a re-read fails', async () => {
    const srv = server();
    const a = client(srv, { refreshFails: true });
    await a.optionEdit(add('a'));
    // The store still holds version 1 without A: the next edit builds on the last save's answer.
    await a.optionEdit({ k: 'update', id: 'x', patch: { color: 'red' } });
    await a.optionEdit(add('b'));
    expect(optionNames(srv.db.schema)).toEqual(['X', 'A', 'B']);
    expect((srv.db.schema.properties[1] as OptionProp).config.options[0]!.color).toBe('red');
    expect(srv.patch.mock.calls.map((c) => c[1])).toEqual([1, 2, 3]);
  });

  it('queued saves are sent in order, each after the one before answered (N3)', async () => {
    const srv = server();
    const a = client(srv);
    const colors = ['blue', 'green', 'red'] as const;
    await Promise.all(colors.map((color) => a.edit.enqueue(() => a.edit.apply([{ op: 'update', id: 's', config: { color } } as SchemaOp]))));
    expect(srv.patch.mock.calls.map((c) => (c[0][0] as { config: { color: string } }).config.color)).toEqual([...colors]);
    expect(srv.patch.mock.calls.map((c) => c[1])).toEqual([1, 2, 3]);
    expect((srv.db.schema.properties[1]!.config as { color?: string }).color).toBe('red');
  });

  it('a third conflict in a row is the caller’s error; other refusals are not retried', async () => {
    const srv = server();
    const a = client(srv);
    srv.patch.mockImplementation(async () => {
      srv.db.version++;
      throw new ApiError(409, 'conflict', 'schema_conflict', null, null, { current_schema: srv.db.schema, schema_version: srv.db.version });
    });
    await expect(a.edit.apply([{ op: 'delete', id: 's' }])).rejects.toMatchObject({ code: 'schema_conflict' });
    expect(srv.patch).toHaveBeenCalledTimes(3);
    srv.patch.mockClear();
    srv.patch.mockImplementation(async () => {
      throw new ApiError(409, 'locked', 'page_locked');
    });
    await expect(a.edit.apply([{ op: 'delete', id: 's' }])).rejects.toMatchObject({ code: 'page_locked' });
    expect(srv.patch).toHaveBeenCalledTimes(1);
  });

  it('a schema notice of a newer schema_version: the schema is read first, so no conflict is provoked', async () => {
    const srv = server();
    let held: SchemaBase = { schema: structuredClone(srv.db.schema), version: srv.db.version };
    srv.db.version = 5; // someone changed the schema; the store's re-read has not come back yet
    const read = vi.fn(async () => ({ schema: structuredClone(srv.db.schema), version: srv.db.version }));
    const edit = createSchemaEdit({
      patch: (ops, v) => srv.patch(ops, v),
      store: () => held,
      refresh: async () => void (held = { schema: structuredClone(srv.db.schema), version: srv.db.version }),
      seen: () => 5,
      read,
    });
    await edit.apply([{ op: 'update', id: 's', config: { color: 'blue' } } as SchemaOp]);
    expect(read).toHaveBeenCalledOnce();
    expect(srv.patch.mock.calls.map((c) => c[1])).toEqual([5]);
  });

  it('a schema edit after someone else’s cell edit goes through without a pre-read or a 409 (P4-R82)', async () => {
    // The real store: a cell edit elsewhere is a `changed` notice and a re-query at a newer row
    // version; the schema_version it holds and has heard of stays.
    vi.useFakeTimers();
    try {
      const info = (v: number): DatabaseInfo => ({ id: 'db', title: 'Görevler', icon: null, level: 'full', locked: false, schema: server().db.schema, views: [{ id: 'v', name: '', type: 'table' }], version: v, schema_version: 3 });
      let rowVersion = 10;
      let onMessage: (m: LiveMessage) => void = () => {};
      const store = createDbStore('db', {
        query: vi.fn(async () => ({ version: rowVersion, total: 0, rows: [], next_cursor: null })),
        database: vi.fn(async () => info(rowVersion)),
        connect: (cb) => ((onMessage = cb), () => {}),
        now: () => 0,
        report: () => {},
      });
      store.start();
      await vi.advanceTimersByTimeAsync(0);
      rowVersion = 11;
      onMessage({ t: 'changed', v: 11 });
      await vi.advanceTimersByTimeAsync(400);
      const read = vi.fn();
      const patch = vi.fn(async (_ops: SchemaOp[], v: number) => ({ schema: info(12).schema, version: v + 1 }));
      const edit = createSchemaEdit({
        patch,
        store: () => {
          const i = store.getState().info!;
          return { schema: i.schema, version: i.schema_version };
        },
        refresh: () => store.refresh({ schema: true }),
        seen: () => store.getState().seenVersion,
        read,
      });
      const applied = edit.apply([{ op: 'update', id: 's', name: 'Önem' }]);
      await vi.advanceTimersByTimeAsync(0);
      await applied;
      expect(read).not.toHaveBeenCalled();
      expect(patch).toHaveBeenCalledOnce();
      expect(patch.mock.calls[0]![1]).toBe(3);
      store.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an edit that a conflict made void sends nothing and says so (N7)', async () => {
    const srv = server();
    const a = client(srv);
    // Someone deleted option X meanwhile: the recolour, rebuilt on the current options, changes nothing.
    srv.db.schema = { ...srv.db.schema, properties: srv.db.schema.properties.map((p) => (p.id === 's' ? ({ ...p, config: { options: [] } } as PropertyDef) : p)) };
    srv.db.version++;
    let voided = false;
    const out = await a.edit.apply((schema) => {
      const p = schema.properties.find((q) => q.id === 's') as OptionProp;
      const before = modelOf(p);
      const after = applyOptionEdit(before, { k: 'update', id: 'x', patch: { color: 'red' } });
      if (after === before) {
        voided = true;
        return null;
      }
      return [{ op: 'update', id: 's', config: configOf(after) }];
    });
    expect(out).toBeNull();
    expect(voided).toBe(true);
    // One refused attempt (built on the old options), none after the rebuild.
    expect(srv.patch).toHaveBeenCalledOnce();
  });
});
