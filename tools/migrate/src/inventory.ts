// The inventory (Plan 8 Task 7): what the REST API cannot say about the workspace, gathered once by
// the controller through the Notion MCP (read-only) and kept in the private run folder as
// `<run>/inventory.json`. Teamspace targets (F26), root owners and spaces (F27), the space override
// for the cross-space relation (F28, option a), shares, favourites, databases with templates (F48:
// declared only here), block overrides, view definitions when REST has no views (F20), date formats
// (F53) and full-width pages. Validated once on read; ids are normalised to Notion's dashed form.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError } from './config';

export const INVENTORY_FILE = 'inventory.json';

export const SHARE_LEVELS = ['full_access', 'edit', 'edit_content', 'comment', 'view'] as const;

/** A Notion (or ErNation) UUID, with or without dashes, normalised to lowercase dashed. */
const id = z.string().transform((s, ctx) => {
  const v = uuidOf(s);
  if (v === null) {
    ctx.addIssue({ code: 'custom', message: 'bir kimlik (UUID) olmalı' });
    return z.NEVER;
  }
  return v;
});

const teamspaceTarget = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('existing'), teamspace: id }),
  z.strictObject({ mode: z.literal('new'), is_default: z.boolean() }),
]);

const teamspace = z.strictObject({
  notion_id: id,
  name: z.string().min(1),
  access: z.enum(['open', 'closed', 'private']),
  is_default: z.boolean(),
  members: z.array(z.strictObject({ notion_user: id, role: z.enum(['owner', 'member']) })),
  target: teamspaceTarget,
});

const teamspaceSpace = z.strictObject({ kind: z.literal('teamspace'), teamspace: id });

const root = z.strictObject({
  id,
  kind: z.enum(['page', 'database']),
  owner: id,
  space: z.discriminatedUnion('kind', [teamspaceSpace, z.strictObject({ kind: z.literal('private'), owner: id })]),
  space_override: teamspaceSpace.optional(),
  shares: z.array(z.strictObject({ notion_user: id, level: z.enum(SHARE_LEVELS) })).optional(),
});

const viewDefinition = z.record(z.string(), z.unknown());

const override = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('linked_view'), data_source_id: id, view: viewDefinition.optional() }),
  z.strictObject({ type: z.literal('bookmark'), url: z.string().min(1) }),
  z.strictObject({ type: z.literal('drop') }),
]);

const inventorySchema = z.strictObject({
  teamspaces: z.array(teamspace),
  roots: z.array(root),
  favorites: z.array(z.strictObject({ notion_user: id, page: id })),
  templates: z.array(id),
  overrides: z.record(z.string(), override),
  views: z.record(z.string(), z.array(viewDefinition)).optional(),
  date_formats: z.record(z.string(), z.string()).optional(),
  full_width: z.array(id),
});

export type Inventory = z.infer<typeof inventorySchema>;
export type InventoryOverride = Inventory['overrides'][string];

/** Reads and validates `path`; refuses a root listed twice, an unknown share level and a teamspace without a target. */
export function readInventory(path: string): Inventory {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new MigrateError('inventory_missing', `Envanter dosyası yok: ${INVENTORY_FILE} çalıştırma klasörüne konmalı.`);
    }
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid('JSON okunamadı');
  }
  return parseInventory(raw);
}

export function parseInventory(raw: unknown): Inventory {
  const r = inventorySchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0]!;
    throw invalid(`${issue.path.join('.') || '(kök)'}: ${issue.message}`);
  }
  const inv = r.data;
  const seen = new Set<string>();
  for (const root of inv.roots) {
    if (seen.has(root.id)) throw invalid(`kök ${root.id} iki kez listelenmiş`);
    seen.add(root.id);
  }
  const teamspaces = new Set<string>();
  for (const t of inv.teamspaces) {
    if (teamspaces.has(t.notion_id)) throw invalid(`teamspace ${t.notion_id} iki kez listelenmiş`);
    teamspaces.add(t.notion_id);
  }
  for (const root of inv.roots) {
    for (const space of [root.space, root.space_override]) {
      if (space?.kind === 'teamspace' && !teamspaces.has(space.teamspace)) {
        throw invalid(`kök ${root.id} listede olmayan teamspace ${space.teamspace} kullanıyor`);
      }
    }
  }
  const overrides: Inventory['overrides'] = {};
  for (const [key, value] of Object.entries(inv.overrides)) {
    const blockId = uuidOf(key);
    if (blockId === null) throw invalid(`overrides.${key}: bir blok kimliği olmalı`);
    overrides[blockId] = value;
  }
  inv.overrides = overrides;
  if (inv.views) {
    const views: Record<string, Record<string, unknown>[]> = {};
    for (const [key, value] of Object.entries(inv.views)) {
      const viewId = uuidOf(key);
      if (viewId === null) throw invalid(`views.${key}: bir veritabanı ya da blok kimliği olmalı`);
      views[viewId] = value;
    }
    inv.views = views;
  }
  return inv;
}

function invalid(what: string): MigrateError {
  return new MigrateError('inventory_invalid', `${INVENTORY_FILE} geçersiz: ${what}.`);
}
