import type { PageRefPage } from './logic';

// The titles of pages a reader's sidebar tree does not hold (database rows and the pages under
// them; P5b-R46). A body names pages by id only (P5b-R45), and the tree is the source of titles
// and icons; an id the tree lacks is asked from POST /api/pages/titles, which answers only the
// pages this reader may see, so an omitted id is "Erişilemeyen sayfa" (hidden == missing).
//
// DOM-free, unit tested (web/test/ref-titles.test.ts). Ids wanted within REF_DELAY_MS go out as
// batches of REF_BATCH (the route's cap); an answer is kept for the whole session view and asked
// again by `refresh` (the tree's change poll calls it when the log moved, so renames and new access
// arrive) with the old answer shown until the new one is in. Wanted ids are capped (REF_KEEP: the
// oldest are forgotten) so a long session cannot grow it without bound.

/** Ids one batch asks for (the route's cap). */
export const REF_BATCH = 50;
/** How long wants are collected into one batch. */
export const REF_DELAY_MS = 25;
/** Ids kept (and asked again by `refresh`) at most. */
export const REF_KEEP = 500;

/** The shape of every public page id; the route answers 400 for the whole batch when one id is not. */
const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Wraps the route call: a body can name an id that is no page id (a hand-written or imported
 * reference). Such an id names no page, so it is never sent (it would fail the whole batch of 50,
 * leaving the valid ids loading) and is simply absent from the answer: "Erişilemeyen sayfa".
 */
export function askablePagesOnly(fetchTitles: (ids: string[]) => Promise<RefPage[]>): (ids: string[]) => Promise<RefPage[]> {
  return (ids) => {
    const valid = ids.filter((id) => PAGE_ID.test(id));
    return valid.length === 0 ? Promise.resolve([]) : fetchTitles(valid);
  };
}

export type RefPage = PageRefPage;
/** An id's answer: the page, or null when the route left it out. An id not in the map is not answered yet. */
export type RefAnswers = ReadonlyMap<string, RefPage | null>;

export type RefTitles = {
  /** Asks for the title of `id` unless it is known or on its way. */
  want(id: string): void;
  snapshot(): RefAnswers;
  subscribe(cb: () => void): () => void;
  /** Asks every known id again; resolves when the answers are in (never rejects). */
  refresh(): Promise<void>;
  reset(): void;
};

export function createRefTitles(deps: { fetchTitles(ids: string[]): Promise<RefPage[]> }): RefTitles {
  let answers: RefAnswers = new Map();
  /** Every id wanted, oldest first. */
  let asked = new Set<string>();
  let queue = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const listeners = new Set<() => void>();

  const publish = (next: Map<string, RefPage | null>) => {
    answers = next;
    for (const l of listeners) l();
  };

  /** Asks `ids` in batches; each batch's answer replaces its ids' answers (a failed batch changes nothing). */
  async function ask(ids: string[]): Promise<void> {
    const mine = generation;
    for (let i = 0; i < ids.length; i += REF_BATCH) {
      const batch = ids.slice(i, i + REF_BATCH);
      let pages: RefPage[];
      try {
        pages = await deps.fetchTitles(batch);
      } catch {
        continue;
      }
      if (mine !== generation) return;
      const found = new Map(pages.map((p) => [p.id, p]));
      const next = new Map(answers);
      for (const id of batch) next.set(id, found.get(id) ?? null);
      publish(next);
    }
  }

  function flush() {
    timer = undefined;
    const ids = [...queue];
    queue = new Set();
    void ask(ids);
  }

  return {
    want(id) {
      if (!id || asked.has(id)) return;
      asked.add(id);
      if (asked.size > REF_KEEP) {
        const old = asked.values().next().value as string;
        asked.delete(old);
        const next = new Map(answers);
        next.delete(old);
        answers = next;
      }
      queue.add(id);
      timer ??= setTimeout(flush, REF_DELAY_MS);
    },
    snapshot: () => answers,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async refresh() {
      if (asked.size === 0) return;
      // Ids still waiting for their first ask go out with the rest.
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      queue = new Set();
      await ask([...asked]);
    },
    reset() {
      generation++;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      asked = new Set();
      queue = new Set();
      publish(new Map());
    },
  };
}
