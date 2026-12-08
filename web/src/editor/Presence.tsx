import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { messages, useT, type Messages } from '../i18n';
import { Avatar } from '../ui/Avatar';
import { Popover } from '../ui/Popover';
import { toast } from '../ui/toast';
import type { Room } from './room';

// Who else is on the page (Plan 3 Task 11). The room stamps every awareness state with its
// connection's account (`user.uid`, `user.name`; worker/src/rooms/page-room.ts), so nobody can
// show up under another name, a person in two tabs is one person and this browser's own account
// is left out. The topbar shows up to 5 of them, then "+N"; the tooltip says whether the person
// edited in the last 60 s. Each client sets `editedAt`, the time of its own last edit, in its
// state (the room passes it through; it carries no identity). Other people's cursors are drawn
// by the editor (y-prosemirror, PageEditor's renderCursor marks each with its account): a small
// avatar sits at the right edge of the block a cursor is in, and a click on a topbar avatar
// scrolls to that block and flashes it. This module loads with the shell (the topbar uses it):
// it imports nothing of the editor's (no BlockNote, no Yjs).

/** "Editing" lasts this long after a person's last edit. */
export const EDITING_MS = 60_000;
/** Avatars in the topbar before "+N". */
export const MAX_AVATARS = 5;
/** A client writes its edit time at most this often (an awareness message per write). */
const STAMP_MS = 10_000;

export type PresencePerson = {
  uid: string;
  name: string;
  editing: boolean;
  /** While editing, when that ends (this browser's clock); else null. */
  until: number | null;
};

/** Per client: the last `editedAt` value seen and when this browser saw it change. */
export type Seen = Map<number, { editedAt: number; at: number }>;

/** The account the room stamped on a state, and its edit time; null for a state without one. */
function stampedOf(state: unknown): { uid: string; name: string; editedAt: number | null } | null {
  if (!state || typeof state !== 'object') return null;
  const { user, editedAt } = state as { user?: unknown; editedAt?: unknown };
  if (!user || typeof user !== 'object') return null;
  const { uid, name } = user as { uid?: unknown; name?: unknown };
  if (typeof uid !== 'string' || !uid || typeof name !== 'string') return null;
  return { uid, name, editedAt: typeof editedAt === 'number' && Number.isFinite(editedAt) ? editedAt : null };
}

/**
 * The other people in the room, one entry per account in the order they came. An edit counts
 * from when this browser saw a new `editedAt` (the first one seen counts from its own time, never
 * later than now), so a client's wrong clock cannot keep it "editing". `seen` keeps that per
 * client between calls; clients that left are dropped from it.
 */
export function peopleInRoom(states: ReadonlyMap<number, unknown>, self: { clientId: number; uid: string }, now: number, seen: Seen): PresencePerson[] {
  for (const id of [...seen.keys()]) if (!states.has(id)) seen.delete(id);
  const people = new Map<string, PresencePerson>();
  for (const [clientId, state] of states) {
    const s = stampedOf(state);
    if (!s) continue;
    let until: number | null = null;
    if (s.editedAt !== null) {
      const prev = seen.get(clientId);
      if (!prev || prev.editedAt !== s.editedAt) seen.set(clientId, { editedAt: s.editedAt, at: prev ? now : Math.min(now, s.editedAt) });
      until = seen.get(clientId)!.at + EDITING_MS;
    }
    if (clientId === self.clientId || s.uid === self.uid) continue;
    const editing = until !== null && now < until;
    const known = people.get(s.uid);
    if (!known) people.set(s.uid, { uid: s.uid, name: s.name, editing, until: editing ? until : null });
    else if (editing && (!known.editing || until! > known.until!)) Object.assign(known, { editing: true, until });
  }
  return [...people.values()];
}

/** The avatars the topbar shows, and the people behind "+N". */
export function splitAvatars<T>(people: T[]): { shown: T[]; more: T[] } {
  return { shown: people.slice(0, MAX_AVATARS), more: people.slice(MAX_AVATARS) };
}

const labelOf = (m: Messages, p: { name: string; editing: boolean }) => (p.editing ? m.presence.editing(p.name) : m.presence.viewing(p.name));

// ---- The page's presence, from its live editor to the topbar ----

export type PagePresence = { people: PresencePerson[]; reveal(uid: string): void };

const pages = new Map<string, PagePresence>();
const listeners = new Set<() => void>();

/** The live editor hands the page's presence to the topbar (null: the editor closed). */
export function publishPresence(pageId: string, value: PagePresence | null) {
  if (value) pages.set(pageId, value);
  else pages.delete(pageId);
  for (const l of [...listeners]) l();
}

/** The page's presence as published now. */
export const pagePresence = (pageId: string): PagePresence | null => pages.get(pageId) ?? null;

function usePagePresence(pageId: string): PagePresence | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pages.get(pageId) ?? null,
    () => null,
  );
}

/** The topbar's avatars of the other people on the page. */
export function Presence({ pageId }: { pageId: string }) {
  const m = useT();
  const presence = usePagePresence(pageId);
  const [list, setList] = useState<HTMLElement | null>(null);
  if (!presence || presence.people.length === 0) return null;
  const { shown, more } = splitAvatars(presence.people);
  return (
    <div className="presence" role="group" aria-label={m.presence.label} data-testid="presence">
      {shown.map((p) => {
        const label = labelOf(m, p);
        return (
          <button key={p.uid} type="button" className="presence-avatar" aria-label={label} title={label} onClick={() => presence.reveal(p.uid)}>
            <Avatar id={p.uid} name={p.name} small />
          </button>
        );
      })}
      {more.length > 0 && (
        <button
          type="button"
          className="presence-more"
          aria-label={m.presence.moreLabel(more.length)}
          title={more.map((p) => labelOf(m, p)).join(', ')}
          aria-haspopup="dialog"
          aria-expanded={!!list}
          onClick={(e) => setList(list ? null : e.currentTarget)}
        >
          {m.presence.more(more.length)}
        </button>
      )}
      {list && more.length > 0 && (
        <Popover anchor={list} placement="bottom-end" label={m.presence.others} sheet="none" onClose={() => setList(null)}>
          <ul className="presence-list" data-testid="presence-more-list">
            {more.map((p) => (
              <li key={p.uid}>
                <button
                  type="button"
                  className="presence-list-row"
                  aria-label={labelOf(m, p)}
                  onClick={() => {
                    setList(null);
                    presence.reveal(p.uid);
                  }}
                >
                  <Avatar id={p.uid} name={p.name} small />
                  <span className="presence-list-name">{p.name}</span>
                  <span className="presence-list-status">{p.editing ? m.presence.editingShort : m.presence.viewingShort}</span>
                </button>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </div>
  );
}

/** Avatars the phone header stacks in its one button before "+N". */
export const PHONE_AVATARS = 2;

/**
 * The phone header's presence (shell/PhoneTopbar.tsx): the other people as one touch-sized button of up to
 * two overlapping avatars and "+N"; a tap opens a sheet listing everyone, and a pick there shows that
 * person's place on the page, as a desktop avatar does.
 */
export function PhonePresence({ pageId }: { pageId: string }) {
  const m = useT();
  const presence = usePagePresence(pageId);
  const [list, setList] = useState<HTMLElement | null>(null);
  if (!presence || presence.people.length === 0) return null;
  const people = presence.people;
  const shown = people.slice(0, PHONE_AVATARS);
  const more = people.length - shown.length;
  return (
    <>
      <button
        type="button"
        className="phone-presence"
        data-testid="presence"
        aria-label={m.presence.phoneButton(people.length)}
        aria-haspopup="dialog"
        aria-expanded={!!list}
        onClick={(e) => setList(list ? null : e.currentTarget)}
      >
        {shown.map((p) => (
          <span key={p.uid} className="phone-presence-avatar">
            <Avatar id={p.uid} name={p.name} small />
          </span>
        ))}
        {more > 0 && <span className="phone-presence-more">{m.presence.more(more)}</span>}
      </button>
      {list && (
        <Popover anchor={list} placement="bottom-end" label={m.presence.label} onClose={() => setList(null)}>
          <ul className="presence-list" data-testid="presence-list">
            {people.map((p) => (
              <li key={p.uid}>
                <button
                  type="button"
                  className="presence-list-row"
                  aria-label={labelOf(m, p)}
                  onClick={() => {
                    setList(null);
                    presence.reveal(p.uid);
                  }}
                >
                  <Avatar id={p.uid} name={p.name} small />
                  <span className="presence-list-name">{p.name}</span>
                  <span className="presence-list-status">{p.editing ? m.presence.editingShort : m.presence.viewingShort}</span>
                </button>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </>
  );
}

// ---- In the live editor (PageEditor.tsx) ----

/** Other people's cursors as the editor draws them (PageEditor's renderCursor marks each with its account). */
const CURSOR = '.bn-collaboration-cursor__base[data-uid]';

/** Another person's cursor in a block: where its avatar goes (relative to the editor's frame). */
export type BlockMark = { key: string; uid: string; name: string; editing: boolean; top: number; left: number };

const sameMarks = (a: BlockMark[], b: BlockMark[]) =>
  a.length === b.length && a.every((x, i) => x.key === b[i]!.key && x.top === b[i]!.top && x.left === b[i]!.left && x.editing === b[i]!.editing && x.name === b[i]!.name);

/**
 * The room's presence for the page's live editor: writes this client's edit time, publishes the
 * other people to the topbar (with `reveal`, which flashes the block of their cursor) and returns
 * the avatars at the blocks their cursors are in. `body` is the editor's ProseMirror element and
 * `frame` the positioned element the avatars are placed in.
 */
export function useRoomPresence(args: {
  pageId: string;
  room: Pick<Room, 'doc' | 'provider'>;
  selfUid: string;
  body: HTMLElement | null;
  frame: HTMLElement | null;
  flash: (blockId: string) => void;
}): BlockMark[] {
  const { pageId, room, selfUid, body, frame } = args;
  const flash = useRef(args.flash);
  flash.current = args.flash;
  const [people, setPeople] = useState<PresencePerson[]>([]);
  const [marks, setMarks] = useState<BlockMark[]>([]);

  // This client's own edits: `editedAt` in its state (at most every 10 s).
  useEffect(() => {
    const { doc, provider } = room;
    let stamped = 0;
    const onUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === provider) return; // the room's updates are other people's edits
      const now = Date.now();
      if (now - stamped < STAMP_MS) return;
      stamped = now;
      provider.awareness.setLocalStateField('editedAt', now);
    };
    doc.on('update', onUpdate);
    return () => doc.off('update', onUpdate);
  }, [room]);

  // The other people, again on every awareness change and when someone's "editing" runs out.
  useEffect(() => {
    const { awareness } = room.provider;
    const seen: Seen = new Map();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      clearTimeout(timer);
      const now = Date.now();
      const next = peopleInRoom(awareness.getStates(), { clientId: awareness.clientID, uid: selfUid }, now, seen);
      setPeople((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      const ends = next.flatMap((p) => (p.until !== null ? [p.until] : []));
      if (ends.length > 0) timer = setTimeout(read, Math.max(0, Math.min(...ends) - now) + 50);
    };
    read();
    awareness.on('change', read);
    return () => {
      clearTimeout(timer);
      awareness.off('change', read);
    };
  }, [room, selfUid]);

  // The topbar reads them; `reveal` finds the person's cursor in the page, or says it is not there
  // (a person who has not clicked into the page yet, or while the version history hides cursors).
  useEffect(() => {
    const reveal = (uid: string) => {
      const cursor = body?.querySelector(`.bn-collaboration-cursor__base[data-uid="${CSS.escape(uid)}"]`);
      const id = cursor?.closest('.bn-block[data-id]')?.getAttribute('data-id');
      if (id) return flash.current(id);
      const name = people.find((p) => p.uid === uid)?.name;
      if (name !== undefined) toast(messages().presence.noCursor(name));
    };
    publishPresence(pageId, { people, reveal });
  }, [pageId, people, body]);
  useEffect(() => () => publishPresence(pageId, null), [pageId]);

  // The avatars beside the blocks of other people's cursors, placed again whenever the page's
  // layout may have moved (its content, its size, the cursors): at most once an animation frame,
  // and only while another person's cursor is in the page. Typing alone reads no layout.
  useLayoutEffect(() => {
    if (!body || !frame || people.length === 0) {
      setMarks((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const others = new Set(people.map((p) => p.uid));
    const anyCursor = () => [...body.querySelectorAll<HTMLElement>(CURSOR)].some((c) => others.has(c.dataset.uid!));
    /** Avatars may be on screen (from before this run too), so a page without cursors clears them. */
    let showing = true;
    let frameId = 0;
    const place = () => {
      frameId = 0;
      const origin = frame.getBoundingClientRect();
      const byUid = new Map(people.map((p) => [p.uid, p]));
      const next: BlockMark[] = [];
      const placed = new Set<string>();
      const right = new Map<string, number>();
      for (const cursor of body.querySelectorAll<HTMLElement>(CURSOR)) {
        const person = byUid.get(cursor.dataset.uid!);
        const block = cursor.closest('.bn-block[data-id]');
        // The block's own content comes before its children's in the DOM.
        const content = block?.querySelector('.bn-block-content');
        if (!person || !block || !content) continue;
        const key = `${person.uid}:${block.getAttribute('data-id')}`;
        if (placed.has(key)) continue;
        placed.add(key);
        const box = content.getBoundingClientRect();
        const blockKey = block.getAttribute('data-id')!;
        // Several people in one block sit side by side.
        const n = right.get(blockKey) ?? 0;
        right.set(blockKey, n + 1);
        next.push({ key, uid: person.uid, name: person.name, editing: person.editing, top: Math.round(box.top - origin.top), left: Math.round(box.right - origin.left) + 4 + n * 24 });
      }
      showing = next.length > 0;
      setMarks((prev) => (sameMarks(prev, next) ? prev : next));
    };
    const schedule = () => {
      if (frameId) return;
      if (!anyCursor()) {
        // Nobody else's cursor: nothing to place (the last avatars go).
        if (showing) {
          showing = false;
          setMarks((prev) => (prev.length === 0 ? prev : []));
        }
        return;
      }
      frameId = requestAnimationFrame(place);
    };
    schedule();
    const mutations = new MutationObserver(schedule);
    mutations.observe(body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style'] });
    const sizes = new ResizeObserver(schedule);
    sizes.observe(body);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frameId);
      mutations.disconnect();
      sizes.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [body, frame, people]);

  return marks;
}

/** The avatars at the right edge of the blocks other people's cursors are in: they let clicks and drags through. */
export function BlockPresence({ marks }: { marks: BlockMark[] }) {
  const m = useT();
  return (
    <div className="block-presence" data-testid="block-presence">
      {marks.map((mark) => {
        const label = labelOf(m, mark);
        return (
          <span key={mark.key} className="block-presence-avatar" role="img" aria-label={label} title={label} style={{ top: mark.top, left: mark.left }}>
            <Avatar id={mark.uid} name={mark.name} small />
          </span>
        );
      })}
    </div>
  );
}
