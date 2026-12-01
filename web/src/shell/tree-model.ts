import type { ParentRef, Teamspace, Tree, TreePage } from '../api';

// Read-only helpers over GET /api/tree: who is under whom, the path to a page,
// where a page lives. Pure functions, unit tested.

export type Model = {
  teamspaces: Teamspace[];
  byId: Map<string, TreePage>;
  /** Sidebar children (database rows left out), sorted by position, under a key from `childKey`. */
  children: Map<string, TreePage[]>;
  favorites: string[];
  shared: string[];
};

export const teamspaceKey = (id: string) => `ts:${id}`;
export const privateKey = (userId: string) => `pv:${userId}`;

/** The children-map key a page sits under, or null when its parent is hidden from the caller. */
export function parentKeyOf(p: TreePage): string | null {
  if (!p.parent_id || !p.parent_kind) return null;
  if (p.parent_kind === 'teamspace') return teamspaceKey(p.parent_id);
  if (p.parent_kind === 'private') return privateKey(p.parent_id);
  return p.parent_id;
}

const byPosition = (a: TreePage, b: TreePage) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1);

/**
 * The pages whose path reaches the top: a page whose parent page is not in the tree (a page under
 * a database row, which /api/tree leaves out, P4-R35) is dropped with its descendants. A page
 * whose parent is hidden from the caller has no parent id and stays (Notion's "Shared").
 */
function rooted(pages: TreePage[]): Map<string, TreePage> {
  const all = new Map(pages.map((p) => [p.id, p]));
  const ok = new Map<string, boolean>();
  const reaches = (start: TreePage): boolean => {
    const path: string[] = [];
    let p: TreePage | undefined = start;
    let result = true;
    while (p) {
      const known = ok.get(p.id);
      if (known !== undefined) {
        result = known;
        break;
      }
      if (path.includes(p.id)) break; // a cycle: never from the server; keep what is there
      path.push(p.id);
      if ((p.parent_kind !== 'page' && p.parent_kind !== 'database') || !p.parent_id) break;
      const parent = all.get(p.parent_id);
      if (!parent) {
        result = false;
        break;
      }
      p = parent;
    }
    for (const id of path) ok.set(id, result);
    return result;
  };
  const out = new Map<string, TreePage>();
  for (const p of pages) if (reaches(p)) out.set(p.id, p);
  return out;
}

export function buildModel(tree: Tree): Model {
  const byId = rooted(tree.pages);
  const children = new Map<string, TreePage[]>();
  for (const p of byId.values()) {
    if (p.kind === 'row') continue;
    const key = parentKeyOf(p);
    if (!key) continue;
    const list = children.get(key);
    if (list) list.push(p);
    else children.set(key, [p]);
  }
  for (const list of children.values()) list.sort(byPosition);
  return { teamspaces: tree.teamspaces, byId, children, favorites: tree.favorites.filter((id) => byId.has(id)), shared: tree.shared.filter((id) => byId.has(id)) };
}

export const childrenOf = (m: Model, key: string): TreePage[] => m.children.get(key) ?? [];

/** The visible pages above `id`, top first (the page itself left out). */
export function ancestors(m: Model, id: string): TreePage[] {
  const out: TreePage[] = [];
  const seen = new Set<string>([id]);
  let p = m.byId.get(id);
  while (p && (p.parent_kind === 'page' || p.parent_kind === 'database') && p.parent_id && !seen.has(p.parent_id)) {
    seen.add(p.parent_id);
    p = m.byId.get(p.parent_id);
    if (p) out.unshift(p);
  }
  return out;
}

/** True when `id` is `ancestorId` or sits anywhere below it. */
export function isWithin(m: Model, id: string, ancestorId: string): boolean {
  if (id === ancestorId) return true;
  return ancestors(m, id).some((a) => a.id === ancestorId);
}

/** Where the top of a page's visible path hangs: a teamspace, the caller's private section, or "shared with me". */
export type Root = { kind: 'teamspace'; id: string } | { kind: 'private' } | { kind: 'shared' };
export function rootOf(m: Model, id: string): Root {
  const top = ancestors(m, id)[0] ?? m.byId.get(id);
  if (top?.parent_kind === 'teamspace' && top.parent_id) return { kind: 'teamspace', id: top.parent_id };
  if (top?.parent_kind === 'private') return { kind: 'private' };
  return { kind: 'shared' };
}

/** The parent a move/create API call names for a page's current parent, or null when it is hidden. */
export function parentRefOf(p: TreePage): ParentRef | null {
  if (!p.parent_id || !p.parent_kind) return null;
  if (p.parent_kind === 'database') return null;
  return { kind: p.parent_kind, id: p.parent_id };
}

/** Pages a user may write under: `edit` or `full`. */
export const canEdit = (p: TreePage | undefined) => p?.level === 'edit' || p?.level === 'full';
/** The page body: `edit_content` and above (spec §9). */
export const canEditContent = (p: TreePage | undefined) => canEdit(p) || p?.level === 'edit_content';
/** Move, trash: `full`. */
export const canManage = (p: TreePage | undefined) => p?.level === 'full';
