import type { ThreadData } from '@blocknote/core/comments';

// The comments panel's model (Plan 6 Task 5): the order a page's threads are listed in, and the
// panel's "Açık" / "Çözülmüş" tabs and "Kişi" filter. Pure: the panel reads the room's threads,
// the editor's positions and the row's schema, and hands them in.

type Meta = { anchor?: string; block?: string; property?: string; reaction_only?: boolean };
const metaOf = (t: ThreadData) => (t.metadata ?? {}) as Meta;

export type OrderContext = {
  /** A thread's place in the document: a text thread's mark start, a block thread's block start (ProseMirror positions). */
  positions: Map<string, number>;
  /** The page's block ids in document order: a block thread whose block is not here lost its context. */
  blockOrder: string[];
  /** The row's property ids in schema order (empty on a page): a property thread whose property is not here lost its context. */
  schemaOrder: string[];
};

/**
 * Whether a thread lost what it was on (grouped under "Bağlamı silinmiş" with its saved quote):
 * a text thread whose marked text is gone (no position), a block thread whose block is gone, a
 * property thread whose property left the schema. A page thread never does.
 */
export function isOrphaned(t: ThreadData, ctx: OrderContext): boolean {
  const m = metaOf(t);
  if (m.anchor === 'page') return false;
  const { blocks, schema } = setsOf(ctx);
  if (m.anchor === 'property') return !m.property || !schema.has(m.property);
  if (m.anchor === 'block') return !m.block || !blocks.has(m.block);
  return !ctx.positions.has(t.id);
}

/** The context's block and property ids as sets (made once per context: lookups stay O(1) on a long page). */
const sets = new WeakMap<OrderContext, { blocks: Set<string>; schema: Set<string>; blockAt: Map<string, number> }>();
function setsOf(ctx: OrderContext) {
  let s = sets.get(ctx);
  if (!s) {
    s = { blocks: new Set(ctx.blockOrder), schema: new Set(ctx.schemaOrder), blockAt: new Map(ctx.blockOrder.map((id, i) => [id, i])) };
    sets.set(ctx, s);
  }
  return s;
}

const time = (t: ThreadData) => t.createdAt.getTime();

/**
 * The panel's order: page threads first, newest first; then property threads in schema order; then
 * text and block threads in document order (a block thread without a position by its block's place
 * among the blocks, after the positioned ones); orphaned threads last, oldest first. A new array.
 */
export function orderThreads(threads: ThreadData[], ctx: OrderContext): ThreadData[] {
  const page: ThreadData[] = [];
  const property: ThreadData[] = [];
  const body: ThreadData[] = [];
  const orphans: ThreadData[] = [];
  for (const t of threads) {
    if (isOrphaned(t, ctx)) orphans.push(t);
    else if (metaOf(t).anchor === 'page') page.push(t);
    else if (metaOf(t).anchor === 'property') property.push(t);
    else body.push(t);
  }
  page.sort((a, b) => time(b) - time(a));
  const { blockAt } = setsOf(ctx);
  const schemaIndex = new Map(ctx.schemaOrder.map((id, i) => [id, i]));
  const schemaAt = (t: ThreadData) => schemaIndex.get(metaOf(t).property ?? '') ?? -1;
  property.sort((a, b) => schemaAt(a) - schemaAt(b) || time(a) - time(b));
  // Positioned threads by position; a block thread without one after them, by its block's place.
  const bodyKey = (t: ThreadData): [number, number] => {
    const at = ctx.positions.get(t.id);
    return at !== undefined ? [0, at] : [1, blockAt.get(metaOf(t).block ?? '') ?? -1];
  };
  body.sort((a, b) => {
    const [ka, pa] = bodyKey(a);
    const [kb, pb] = bodyKey(b);
    return ka - kb || pa - pb || time(a) - time(b);
  });
  orphans.sort((a, b) => time(a) - time(b));
  return [...page, ...property, ...body, ...orphans];
}

/** A text reaction's thread (F41): drawn as a chip, never listed as a comment thread. */
export const isReactionThread = (t: ThreadData) => metaOf(t).reaction_only === true;

/**
 * The threads one tab of the panel lists: open or resolved ones, and with `author` only those
 * with a comment by that person (any comment, not only the first). Deleted threads and text
 * reactions are dropped. Keeps the given order.
 */
export function filterThreads(threads: ThreadData[], f: { status: 'open' | 'resolved'; author: string | null }): ThreadData[] {
  return threads.filter((t) => {
    if (t.deletedAt || isReactionThread(t)) return false;
    if (t.resolved !== (f.status === 'resolved')) return false;
    return f.author === null || t.comments.some((c) => c.userId === f.author);
  });
}

/** The open comment threads of a page (the "Yorumlar" button's count). */
export const openThreads = (threads: Iterable<ThreadData>): ThreadData[] => filterThreads([...threads], { status: 'open', author: null });

/** The people who wrote on this page's threads (the "Kişi" filter), by name, from the comments' author stamps (F24). */
export function threadAuthors(threads: Iterable<ThreadData>): { id: string; name: string }[] {
  const out = new Map<string, string>();
  for (const t of threads) {
    if (t.deletedAt || isReactionThread(t)) continue;
    for (const c of t.comments) {
      const author = (c.metadata as { author?: { id?: unknown; name?: unknown } } | undefined)?.author;
      if (!out.has(c.userId)) out.set(c.userId, typeof author?.name === 'string' && author.id === c.userId ? author.name : '');
    }
  }
  return [...out].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}
