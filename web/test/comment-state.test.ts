import { PROPERTY_TYPES, READ_ONLY_TYPES } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { hasCommentValue, propertyTakesComments } from '../src/comments/comment-state';

// Which properties take comments (Plan 6 Task 5, review round 1, finding 9). The room's rule
// (worker/src/comments/thread-ops.ts PROPERTY_OK): not title, formula, rollup or unique_id, and a
// value stored in the row (not null, not '', not []). The client offers less, never more: the other
// computed types (created/edited time and by) have no stored value, so the room refuses them too.

const SERVER_REFUSES = new Set(['title', 'formula', 'rollup', 'unique_id']);

describe('propertyTakesComments', () => {
  it('offers a comment on every stored type and on no computed one or the title', () => {
    for (const type of PROPERTY_TYPES) {
      const offered = propertyTakesComments({ type });
      expect(offered, type).toBe(type !== 'title' && !READ_ONLY_TYPES.has(type));
      // Never a type the room refuses.
      if (SERVER_REFUSES.has(type)) expect(offered, type).toBe(false);
    }
    expect(propertyTakesComments({ type: 'status' })).toBe(true);
    expect(propertyTakesComments({ type: 'relation' })).toBe(true);
    expect(propertyTakesComments({ type: 'created_time' })).toBe(false);
  });
});

describe('hasCommentValue', () => {
  it('counts a value as the room does', () => {
    const table: [unknown, boolean][] = [
      [null, false],
      [undefined, false],
      ['', false],
      [[], false],
      ['acik', true],
      [0, true],
      [false, true],
      [['u-1'], true],
      [{ start: '2026-12-01', end: null }, true],
      [[{ type: 'text', text: 'x' }], true],
    ];
    for (const [value, want] of table) expect(hasCommentValue(value), JSON.stringify(value)).toBe(want);
  });
});
