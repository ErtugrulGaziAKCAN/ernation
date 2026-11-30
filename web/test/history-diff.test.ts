import type { Block } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { diffBlocks } from '../src/history/diff';

// "Değişiklikleri göster" (Plan 3 Task 10): the block-level comparison of a version with the one
// before it, by block id (BlockNote keeps ids across edits and restores).

const p = (id: string, text: string, children: Block[] = []): Block =>
  ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children }) as Block;

describe('diffBlocks', () => {
  it('marks new ids added, changed own content changed, and missing blocks removed before the next one kept', () => {
    const older = [p('a', 'Bir'), p('b', 'İki', [p('b1', 'Alt')]), p('c', 'Üç'), p('d', 'Dört')];
    const shown = [p('a', 'Bir'), p('b', 'İki', [p('b1', 'Alt değişti')]), p('n', 'Yeni'), p('d', 'Dört')];
    const diff = diffBlocks(shown, older);
    expect([...diff.added]).toEqual(['n']);
    // A child's change is the child's, not its parent's.
    expect([...diff.changed]).toEqual(['b1']);
    expect(diff.removed).toEqual([{ id: 'c', text: 'Üç', before: 'd' }]);
  });

  it('a block removed at the end goes after everything', () => {
    expect(diffBlocks([p('a', 'Bir')], [p('a', 'Bir'), p('z', 'Son')]).removed).toEqual([{ id: 'z', text: 'Son', before: null }]);
  });
});
