import { READ_ONLY_TYPES, type PropertyDef } from '@ernation/shared';
import { useSyncExternalStore } from 'react';

// What the page's comment UI outside the body shares with the editor chunk (Plan 6 Task 5), per
// page id, without loading BlockNote: the page view and the row's properties hand in where the
// editor may draw (the discussion's place under the title or the properties, one place per
// property), the row's schema (property names and order for the panel) and the title's "Yorum
// ekle"; the editor hands back the open thread count (the "Yorumlar" buttons of the topbar and the
// peek), whether this reader may comment and whether its threads sit in the margin. The threads
// themselves stay the room's, read by the editor only.

/** The comments panel's width (theme.css --comments-panel-width): a side peek makes room for it. */
export const COMMENTS_PANEL_WIDTH = 400;

export type PropertySlot = { el: HTMLElement; hasValue: boolean };
export type CommentPage = {
  /** Where the page discussion is drawn (PageView: under the title, or under a row's properties). */
  discussion: HTMLElement | null;
  /** Each commentable property shown on the row page: its place for the comment button, and whether it holds a value. */
  properties: ReadonlyMap<string, PropertySlot>;
  /** The row's properties in schema order (names for the panel's quote line); null on a page. */
  schema: readonly { id: string; name: string }[] | null;
  /** The page's open comment threads; null until its editor has read them. */
  open: number | null;
  /** Open text and block threads are drawn beside the text (CommentMargin): the floating thread is not used. */
  margin: boolean;
  /** This reader may start a thread here (the editor's comment right): the title's "Yorum ekle" shows. */
  commentable: boolean;
  /** The title's "Yorum ekle" was pressed: the discussion shows its composer. */
  composing: boolean;
};

const EMPTY: CommentPage = { discussion: null, properties: new Map(), schema: null, open: null, margin: false, commentable: false, composing: false };
const pages = new Map<string, CommentPage>();
const listeners = new Set<() => void>();
const get = (id: string) => pages.get(id) ?? EMPTY;
function patch(id: string, next: Partial<CommentPage>) {
  const before = get(id);
  if (Object.entries(next).every(([k, v]) => Object.is(before[k as keyof CommentPage], v))) return;
  pages.set(id, { ...before, ...next });
  for (const l of [...listeners]) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const commentPage = (id: string): CommentPage => get(id);
export const useCommentPage = (id: string | null): CommentPage => useSyncExternalStore(subscribe, () => (id ? get(id) : EMPTY), () => EMPTY);

export const setDiscussionSlot = (id: string, el: HTMLElement | null) => patch(id, { discussion: el });
export const setRowSchema = (id: string, schema: CommentPage['schema']) => patch(id, { schema });
export const setOpenCount = (id: string, open: number | null) => patch(id, { open });
export const setMarginShown = (id: string, margin: boolean) => patch(id, { margin });
export const setCommentable = (id: string, commentable: boolean) => patch(id, { commentable });
/** "Yorum ekle" under the title (true) or the composer put away (false). */
export const setComposing = (id: string, composing: boolean) => patch(id, { composing });

/** A property's place for its comment button (null: gone). */
export function setPropertySlot(id: string, property: string, slot: PropertySlot | null) {
  const before = get(id).properties;
  const was = before.get(property);
  if (slot ? was?.el === slot.el && was.hasValue === slot.hasValue : !was) return;
  const next = new Map(before);
  if (slot) next.set(property, slot);
  else next.delete(property);
  patch(id, { properties: next });
}

/** Whether a property takes comments (the room's rule: not the title, nothing computed). */
export const propertyTakesComments = (p: Pick<PropertyDef, 'type'>) => p.type !== 'title' && !READ_ONLY_TYPES.has(p.type);

/** Whether a row value counts as set for a comment on it (the room's rule: not empty, not an empty list). */
export const hasCommentValue = (v: unknown) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0);
