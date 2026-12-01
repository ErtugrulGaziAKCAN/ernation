import { describe, expect, it } from 'vitest';
import { MAX_READ, relationParts } from '../src/database/RelationView';

// A relation shown as a table (Plan 5 Task 9, review I2): only the ids the table asked for and did
// not get back count as pages the reader cannot open; ids past the first read show as chips.

const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `r${from + i}`);

describe('relation table parts', () => {
  it('more than 100 related rows: the first 100 are read, the rest show as chips and never count as hidden', () => {
    const all = ids(130);
    const answered = new Set(ids(100));
    const out = relationParts(all, answered, 2);
    expect(out.requested).toEqual(ids(MAX_READ));
    expect(out.rest).toEqual(ids(30, 100));
    // Only the 2 the server masked: rows 101–130 were never asked for.
    expect(out.hidden).toBe(2);
  });

  it('a requested row left out of the answer counts as hidden', () => {
    const answered = new Set(['r0', 'r2']);
    expect(relationParts(ids(3), answered, 0)).toEqual({ requested: ids(3), rest: [], hidden: 1 });
    // Before the answer nothing is counted yet.
    expect(relationParts(ids(3), null, 1).hidden).toBe(1);
  });
});
