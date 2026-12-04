import { describe, expect, it } from 'vitest';
import { pickAddressDb, pickSmallDb, pickSmallTree } from './planner-audit-targets';

const db = (id: string, n: number, prefix: string | null = null) => ({ id, n, prefix });

describe('planner audit target selection on workspaces unlike the fixture', () => {
  it('an address database is found among all databases, and none is reported when no database has a prefix', () => {
    expect(pickAddressDb([db('a', 9000), db('b', 40, 'TCH'), db('c', 10, 'XYZ')])?.id).toBe('b');
    expect(pickAddressDb([db('a', 9000), db('b', 40)])).toBeNull();
    // A prefixed database with no rows has no address to resolve.
    expect(pickAddressDb([db('a', 0, 'AAA')])).toBeNull();
  });

  it('a small database falls back to the smallest other one when none has 20 to 700 rows', () => {
    expect(pickSmallDb([db('big', 9000), db('s', 30), db('t', 5)], 'big', 20, 700)?.id).toBe('s');
    expect(pickSmallDb([db('big', 9000), db('t', 5), db('u', 9)], 'big', 20, 700)?.id).toBe('t');
    expect(pickSmallDb([db('big', 9000), db('x', 1500)], 'big', 20, 700)?.id).toBe('x');
    expect(pickSmallDb([db('big', 9000)], 'big', 20, 700)).toBeNull();
  });

  it('a small subtree falls back from 5..200 pages to the largest of 2..200, then to the smallest page', () => {
    const t = (id: string, n: number) => ({ id, n });
    expect(pickSmallTree([t('a', 300), t('b', 8), t('c', 6)], 200, '')?.id).toBe('c');
    expect(pickSmallTree([t('a', 300), t('b', 4), t('c', 3), t('d', 1)], 200, '')?.id).toBe('b');
    expect(pickSmallTree([t('a', 300), t('d', 1), t('e', 1)], 200, '')?.id).toBe('d');
    expect(pickSmallTree([t('a', 300), t('p', 6)], 200, 'p')?.id).toBe('a');
    expect(pickSmallTree([], 200, '')).toBeNull();
  });
});
