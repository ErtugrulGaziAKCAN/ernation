import {
  applyEditOps, planMarkdownEdit, planReplace, structureProblem,
  type Block, type BlockEditOp, type ContentEdit, type RefView,
} from '@ernation/shared';
import { copyFits } from './flush';

// The page room's plan of a content edit (Plan 7 Task 4): pure, so the bench runs it on a large page
// (worker/bench/room-cpu.mjs) and `PageRoom.editContent` applies it. Also the block helpers the
// room's `writeContent` shares with it.

/** Where an anchor or match edit (`editContent`, Plan 7 Task 4) goes and what it may see. */
export type EditContentOptions = {
  /** The page id, the room's name (as `WriteContentRequest.pageId`). */
  pageId: string;
  /** Refuse with `page_conflict` when the content changed after this time (ms). */
  ifUnchangedSince?: number;
  /** The workspace's origin (which `/p/` links are its pages) and the placeholder label's language. */
  origin: string;
  lang: 'tr' | 'en';
  /** Databases whose inline `<database>` block the edit may not write here (F13; as `WriteContentRequest.foreignRefs`). */
  foreignRefs?: string[];
};

export type EditContentResult =
  | { ok: true; edited_at: number; warnings: string[] }
  | { ok: false; status: number; code: string; params?: Record<string, string | number>; markdown?: string; editedAt?: number; retryAfter?: number };

export const editRefused = (status: number, code: string, params?: Record<string, string | number>): EditContentResult => ({ ok: false, status, code, ...(params ? { params } : {}) });

/**
 * The room's plan of an edit over its current blocks, as `writeContent` checks a write: the ops
 * (null for a whole-body replace), the body afterwards, and the warnings; or the refusal. Pure (the
 * bench runs it on a large page, worker/bench/room-cpu.mjs): `editContent` applies the plan.
 */
export function planContentEdit(
  current: Block[],
  edit: ContentEdit,
  view: RefView,
  foreignRefs?: string[],
): { ok: true; ops: BlockEditOp[] | null; result: Block[]; warnings: string[] } | Extract<EditContentResult, { ok: false }> {
  const foreign = new Set(Array.isArray(foreignRefs) ? foreignRefs : []);
  const status = (code: string) => (code === 'content_reference_changed' ? 409 : 400);
  let ops: BlockEditOp[] | null = null;
  let result: Block[];
  let warnings: string[] = [];
  if (edit.mode === 'replace') {
    const r = planReplace(current, edit.markdown, { view });
    if (!r.ok) return editRefused(status(r.code), r.code) as Extract<EditContentResult, { ok: false }>;
    result = foreign.size ? withoutRefs(r.blocks, foreign) : r.blocks;
  } else {
    const plan = planMarkdownEdit(current, edit, { view });
    if (!plan.ok) return editRefused(status(plan.code), plan.code, plan.params) as Extract<EditContentResult, { ok: false }>;
    warnings = plan.warnings;
    if (edit.mode === 'update') {
      ops = plan.ops;
      result = plan.blocks;
    } else {
      ops = plan.ops.map((op) => (op.op === 'insert' ? { ...op, blocks: freshIds(foreign.size ? withoutRefs(op.blocks, foreign) : op.blocks, current) } : op));
      result = applyEditOps(current, ops);
    }
  }
  if (structureProblem(result) !== null) return editRefused(400, 'invalid_content') as Extract<EditContentResult, { ok: false }>;
  if (!copyFits(result)) return editRefused(413, 'page_content_full') as Extract<EditContentResult, { ok: false }>;
  return { ok: true, ops, result, warnings };
}

/**
 * `blocks` without the ref blocks (`database` blocks with no `linkId`) of databases in `ids`, at
 * any depth (F13: an agent's write never creates the block of a database that is not a child of
 * the page); their children move up in their place.
 */
export function withoutRefs(blocks: Block[], ids: ReadonlySet<string>): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const children = withoutRefs(b.children ?? [], ids);
    if (b.type === 'database' && !b.props.linkId && ids.has(String(b.props.databaseId))) out.push(...children);
    else out.push({ ...b, children });
  }
  return out;
}

/** Every block id in `blocks` and below. */
function idsOf(blocks: Block[], into = new Set<string>()): Set<string> {
  const stack = [...blocks];
  while (stack.length > 0) {
    const b = stack.pop()!;
    into.add(b.id);
    stack.push(...b.children);
  }
  return into;
}

/** `added` with new ids for blocks whose id the page already has (BlockNote ids are unique per document). */
export function freshIds(added: Block[], existing: Block[]): Block[] {
  const taken = idsOf(existing);
  if (taken.size === 0) return added;
  const renew = (b: Block): Block => ({ ...b, id: taken.has(b.id) ? crypto.randomUUID() : b.id, children: b.children.map(renew) });
  return added.map(renew);
}

