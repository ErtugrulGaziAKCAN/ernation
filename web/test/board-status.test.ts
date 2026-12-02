import type { PropertyDef, Schema } from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';
import { boardStatusOps, ensureBoardGroup } from '../src/database/AddProperty';
import type { DbEdit } from '../src/database/PropertyMenu';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// A new Board on a database with nothing to group by (Plan 6 Task 13, the smoke's finding 4): as in
// Notion, a "Status" property with the three default options, one per group, is added and the
// board groups by it; one the board can group by (status, select, multi-select, people) is used as
// it is, and nothing is added.

const prop = (id: string, name: string, type: PropertyDef['type'], config: object = {}) => ({ id, name, type, config }) as unknown as PropertyDef;
const schema = (...props: PropertyDef[]): Schema => ({ properties: [prop('title', 'Ad', 'title'), ...props] }) as unknown as Schema;

describe('boardStatusOps', () => {
  it('adds "Durum" / "Status" with the default options in their groups when nothing can group the board', () => {
    const ops = boardStatusOps(schema(prop('n', 'Not', 'rich_text'), prop('d', 'Tarih', 'date')), tr)!;
    expect(ops).toHaveLength(1);
    const add = ops[0] as { op: string; property: { name: string; type: string; config: { options: { id: string; name: string }[]; groups: { id: string; option_ids: string[] }[]; default: string } } };
    expect(add.op).toBe('add');
    expect(add.property.name).toBe('Durum');
    expect(add.property.type).toBe('status');
    const c = add.property.config;
    expect(c.options.map((o) => o.name)).toEqual(['Başlanmadı', 'Sürüyor', 'Tamamlandı']);
    expect(c.groups.map((g) => g.id)).toEqual(['to_do', 'in_progress', 'complete']);
    expect(c.groups.map((g) => g.option_ids)).toEqual(c.options.map((o) => [o.id]));
    expect(c.default).toBe(c.options[0]!.id);
    expect((boardStatusOps(schema(), en)![0] as { property: { name: string } }).property.name).toBe('Status');
  });

  it('numbers the name when a property already has it', () => {
    const ops = boardStatusOps(schema(prop('x', 'Durum', 'rich_text')), tr)!;
    expect((ops[0] as { property: { name: string } }).property.name).toBe('Durum 2');
  });

  it('adds nothing when a status, select, multi-select or people property is there', () => {
    for (const type of ['status', 'select', 'multi_select', 'people'] as const) expect(boardStatusOps(schema(prop('g', 'G', type)), tr)).toBeNull();
  });
});

describe('ensureBoardGroup', () => {
  const editOf = (s: Schema, after: Schema | null): DbEdit & { apply: ReturnType<typeof vi.fn> } =>
    ({ id: 'db', title: 'T', schema: s, latest: () => s, apply: vi.fn(async (build: (s: Schema) => unknown) => (build(s) === null ? null : after)), enqueue: vi.fn(), countRows: vi.fn() }) as never;

  it('returns the property a board already groups by, writing nothing', async () => {
    const s = schema(prop('sel', 'Tür', 'select'));
    const edit = editOf(s, null);
    expect(await ensureBoardGroup(edit, tr)).toBe('sel');
    expect(edit.apply).not.toHaveBeenCalled();
  });

  it('adds the status through the schema writer (its rights, lock and conflict checks) and returns its id', async () => {
    const before = schema(prop('n', 'Not', 'rich_text'));
    const after = schema(prop('n', 'Not', 'rich_text'), prop('st', 'Durum', 'status'));
    const edit = editOf(before, after);
    expect(await ensureBoardGroup(edit, tr)).toBe('st');
    expect(edit.apply).toHaveBeenCalledTimes(1);
  });

  it('without the right to change the schema (no writer) it adds nothing: the board says it is not grouped', async () => {
    expect(await ensureBoardGroup(null, tr)).toBeNull();
  });
});
