import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseInventory, readInventory } from '../src/inventory';
import { IDS, inventory } from './fixtures/workspace';

// Plan 8 Task 7: the inventory the controller writes into the run folder is validated once on read.

const RUNS = join(import.meta.dirname, '..', '.runs');
let tmp: string;
beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  tmp = await mkdtemp(join(RUNS, 'inventory-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? 'no code';
  }
  return 'no error';
}

const raw = () => JSON.parse(JSON.stringify(inventory())) as Record<string, any>;

describe('readInventory', () => {
  it('reads the fixture inventory from the run folder', async () => {
    const path = join(tmp, 'inventory.json');
    await writeFile(path, JSON.stringify(inventory()));
    expect(readInventory(path)).toEqual(inventory());
    expect(codeOf(() => readInventory(join(tmp, 'none.json')))).toBe('inventory_missing');
    await writeFile(path, '{ not json');
    expect(codeOf(() => readInventory(path))).toBe('inventory_invalid');
  });

  it('a root listed twice is refused', () => {
    const inv = raw();
    // The same id, written without dashes and in capitals.
    inv.roots.push({ ...inv.roots[0], id: IDS.root.replace(/-/g, '').toUpperCase() });
    expect(codeOf(() => parseInventory(inv))).toBe('inventory_invalid');
  });

  it('an unknown share level is refused', () => {
    const inv = raw();
    inv.roots[0].shares = [{ notion_user: IDS.bora, level: 'owner' }];
    expect(codeOf(() => parseInventory(inv))).toBe('inventory_invalid');
    inv.roots[0].shares = [{ notion_user: IDS.bora, level: 'edit_content' }];
    expect(parseInventory(inv).roots[0]!.shares).toEqual([{ notion_user: IDS.bora, level: 'edit_content' }]);
  });

  it('a teamspace without a target is refused', () => {
    const inv = raw();
    delete inv.teamspaces[0].target;
    expect(codeOf(() => parseInventory(inv))).toBe('inventory_invalid');
  });

  it('a space override is kept', () => {
    const inv = raw();
    inv.roots[1].space_override = { kind: 'teamspace', teamspace: IDS.teamspace };
    expect(parseInventory(inv).roots[1]).toMatchObject({ space: { kind: 'private', owner: IDS.ayse }, space_override: { kind: 'teamspace', teamspace: IDS.teamspace } });
  });

  it('refuses an unknown key, a bad id and a space naming an unlisted teamspace; normalises ids', () => {
    expect(codeOf(() => parseInventory({ ...raw(), extra: 1 }))).toBe('inventory_invalid');
    const badId = raw();
    badId.roots[0].owner = 'ayse';
    expect(codeOf(() => parseInventory(badId))).toBe('inventory_invalid');
    const dangling = raw();
    dangling.roots[0].space = { kind: 'teamspace', teamspace: IDS.database };
    expect(codeOf(() => parseInventory(dangling))).toBe('inventory_invalid');
    const upper = raw();
    upper.overrides = { [IDS.linkedView.replace(/-/g, '').toUpperCase()]: { type: 'drop' } };
    upper.templates = [IDS.database.toUpperCase()];
    const parsed = parseInventory(upper);
    expect(parsed.overrides).toEqual({ [IDS.linkedView]: { type: 'drop' } });
    expect(parsed.templates).toEqual([IDS.database]);
  });
});
