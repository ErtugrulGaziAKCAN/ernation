import { describe, expect, it } from 'vitest';
import { EDITING_MS, peopleInRoom, splitAvatars, type Seen } from '../src/editor/Presence';

// Who else is in a page's room (Plan 3 Task 11), from the room's awareness states. The room
// stamps every state with its connection's account (`user.uid`, `user.name`), so a person in
// two tabs is one person, and this browser's own account is never listed. `editedAt` is the
// time of the person's last edit by their own clock: "editing" means an edit seen in the last
// 60 s by this browser's clock, so a wrong clock on either side cannot keep someone editing.

const state = (uid: string, name: string, extra: Record<string, unknown> = {}) => ({ user: { uid, name, color: 'blue' }, ...extra });
const SELF = { clientId: 1, uid: 'ben' };

describe('peopleInRoom', () => {
  it('one entry per account, in the order they came, without this account', () => {
    const states = new Map<number, unknown>([
      [1, state('ben', 'Ben')],
      [2, state('ayse', 'Ayşe')],
      [3, state('ben', 'Ben')], // my other tab
      [4, state('can', 'Can')],
      [5, state('ayse', 'Ayşe')], // Ayşe's second tab
    ]);
    const people = peopleInRoom(states, SELF, 1_000_000, new Map());
    expect(people.map((p) => [p.uid, p.name])).toEqual([
      ['ayse', 'Ayşe'],
      ['can', 'Can'],
    ]);
  });

  it('skips states the room did not stamp (no account) and empty ones', () => {
    const states = new Map<number, unknown>([
      [2, null],
      [3, { cursor: null }],
      [4, { user: { name: 'Adı var' } }],
      [5, { user: { uid: 42, name: 'Sayı' } }],
      [6, state('can', 'Can')],
    ]);
    expect(peopleInRoom(states, SELF, 0, new Map()).map((p) => p.uid)).toEqual(['can']);
  });

  it('editing for 60 s after an edit, then viewing', () => {
    const now = 5_000_000;
    const seen: Seen = new Map();
    const states = new Map<number, unknown>([
      [2, state('ayse', 'Ayşe', { editedAt: now - 10_000 })],
      [3, state('can', 'Can', { editedAt: now - EDITING_MS - 1 })],
      [4, state('deniz', 'Deniz')],
    ]);
    const people = peopleInRoom(states, SELF, now, seen);
    expect(people.map((p) => [p.uid, p.editing])).toEqual([
      ['ayse', true],
      ['can', false],
      ['deniz', false],
    ]);
    // Ayşe stops: 60 s after the edit she is viewing.
    expect(peopleInRoom(states, SELF, now + EDITING_MS - 10_000 - 1, seen)[0]!.editing).toBe(true);
    expect(peopleInRoom(states, SELF, now + EDITING_MS - 10_000, seen)[0]!.editing).toBe(false);
    // `until` says when the label changes next (the topbar re-renders then).
    expect(peopleInRoom(states, SELF, now, seen)[0]!.until).toBe(now - 10_000 + EDITING_MS);
  });

  it("a person editing in any of their tabs is editing", () => {
    const now = 9_000_000;
    const states = new Map<number, unknown>([
      [2, state('ayse', 'Ayşe')],
      [3, state('ayse', 'Ayşe', { editedAt: now - 1_000 })],
    ]);
    expect(peopleInRoom(states, SELF, now, new Map())[0]!.editing).toBe(true);
  });

  it("a new edit counts from when this browser saw it, whatever the other clock says", () => {
    const seen: Seen = new Map();
    const t0 = 10_000_000;
    // Their clock is an hour behind: their first edit looks old.
    let states = new Map<number, unknown>([[2, state('ayse', 'Ayşe', { editedAt: t0 - 3_600_000 })]]);
    expect(peopleInRoom(states, SELF, t0, seen)[0]!.editing).toBe(false);
    // A later edit (a new value) is seen now: editing for 60 s from now.
    states = new Map<number, unknown>([[2, state('ayse', 'Ayşe', { editedAt: t0 - 3_590_000 })]]);
    expect(peopleInRoom(states, SELF, t0 + 1_000, seen)[0]!.editing).toBe(true);
    expect(peopleInRoom(states, SELF, t0 + 1_000 + EDITING_MS, seen)[0]!.editing).toBe(false);
    // Their clock is ahead: the edit counts as now, not for longer.
    const ahead: Seen = new Map();
    states = new Map<number, unknown>([[3, state('can', 'Can', { editedAt: t0 + 3_600_000 })]]);
    expect(peopleInRoom(states, SELF, t0, ahead)[0]!.editing).toBe(true);
    expect(peopleInRoom(states, SELF, t0 + EDITING_MS, ahead)[0]!.editing).toBe(false);
  });

  it('forgets clients that left', () => {
    const seen: Seen = new Map();
    peopleInRoom(new Map<number, unknown>([[2, state('ayse', 'Ayşe', { editedAt: 5 })]]), SELF, 10, seen);
    expect(seen.has(2)).toBe(true);
    peopleInRoom(new Map<number, unknown>(), SELF, 20, seen);
    expect(seen.has(2)).toBe(false);
  });
});

describe('splitAvatars', () => {
  it('up to 5 avatars, then "+N"', () => {
    const people = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((uid) => ({ uid, name: uid.toUpperCase(), editing: false, until: null }));
    expect(splitAvatars(people.slice(0, 5))).toEqual({ shown: people.slice(0, 5), more: [] });
    expect(splitAvatars(people)).toEqual({ shown: people.slice(0, 5), more: people.slice(5) });
    expect(splitAvatars([])).toEqual({ shown: [], more: [] });
  });
});
