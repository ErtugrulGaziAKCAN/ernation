import type { After, ParentRef } from '../api';
import { childrenOf, isWithin, parentKeyOf, parentRefOf, type Model } from './tree-model';

// Sidebar drag and drop, Notion style: the top quarter of a row drops before
// it, the bottom quarter after it (a blue line), the middle drops inside it
// (the row turns blue). Inside a database the page becomes its row; a row
// dragged out of a table (`rowDb`: its database, Plan 7 Task 4b) is in no tree
// and drops anywhere a page does but into its own database, where it already is.
// Pure functions, unit tested.

export type Zone = 'before' | 'inside' | 'after';

export function zoneAt(offsetY: number, height: number, canNest = true): Zone {
  if (!canNest) return offsetY < height / 2 ? 'before' : 'after';
  if (offsetY < height / 4) return 'before';
  if (offsetY > (height * 3) / 4) return 'after';
  return 'inside';
}

export type MoveTarget = { parent: ParentRef; after: After };

/**
 * The move API call for dropping page `dragged` (or, with `rowDb`, a row of that database) at
 * `zone` of page row `targetId`, or null when it is not allowed.
 */
export function dropOnPage(m: Model, dragged: string, targetId: string, zone: Zone, rowDb: string | null = null): MoveTarget | null {
  const target = m.byId.get(targetId);
  if (!target || (rowDb === null && !m.byId.has(dragged))) return null;
  // Not onto itself, not below itself (no cycle).
  if (isWithin(m, targetId, dragged)) return null;
  // Content of the open Notion import (Plan 8) neither moves nor takes pages, until the move ends.
  if (m.byId.get(dragged)?.imported || (rowDb !== null && m.byId.get(rowDb)?.imported)) return null;
  if (zone === 'inside') {
    if ((target.kind !== 'page' && target.kind !== 'database') || target.imported) return null;
    // A row is in its own database already.
    if (target.id === rowDb) return null;
    return { parent: { kind: 'page', id: targetId }, after: undefined };
  }
  const parent = parentRefOf(target);
  const key = parentKeyOf(target);
  if (!parent || !key) return null;
  if (parent.kind === 'page' && m.byId.get(parent.id)?.imported) return null;
  if (zone === 'after') return { parent, after: targetId };
  const siblings = childrenOf(m, key).filter((p) => p.id !== dragged);
  const i = siblings.findIndex((p) => p.id === targetId);
  return { parent, after: i > 0 ? siblings[i - 1]!.id : null };
}

/** Dropping a page (or, with `rowDb`, a row) on a teamspace row or the Private header: to the end of that space's top level. */
export function dropOnSpace(m: Model, dragged: string, parent: ParentRef, rowDb: string | null = null): MoveTarget | null {
  if (rowDb === null && !m.byId.has(dragged)) return null;
  // Content of the open Notion import (Plan 8) does not move until the move ends.
  if (m.byId.get(dragged)?.imported || (rowDb !== null && m.byId.get(rowDb)?.imported)) return null;
  return { parent, after: undefined };
}

/** Reordering inside Favorites: the favorite that the dragged one goes after (null: first). */
export function favoriteAfter(favorites: string[], dragged: string, targetId: string, zone: 'before' | 'after'): After {
  if (zone === 'after') return targetId === dragged ? undefined : targetId;
  const rest = favorites.filter((id) => id !== dragged);
  const i = rest.indexOf(targetId);
  return i > 0 ? rest[i - 1]! : null;
}

/**
 * The notice after a move (Plan 7 Task 4b): a page became a row, a row became a page, or a row went
 * into another database (its values are dropped there too, review round 1); null for a plain move.
 */
export function moveNotice(kind: string, wasRow: boolean): 'intoDatabase' | 'outOfDatabase' | 'rowToDatabase' | null {
  if (kind === 'row') return wasRow ? 'rowToDatabase' : 'intoDatabase';
  return wasRow ? 'outOfDatabase' : null;
}
