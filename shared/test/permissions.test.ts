import { describe, expect, it } from 'vitest';
import { atLeast, effectiveLevel, LEVELS } from '../src/permissions';

describe('permissions', () => {
  it('lists the levels from none to full', () => {
    expect(LEVELS).toEqual(['none', 'view', 'comment', 'edit_content', 'edit', 'full']);
  });
  it('effectiveLevel returns the widest matching level', () => {
    expect(effectiveLevel([{ principal: 'w', level: 'view' }, { principal: 'u:1', level: 'edit' }], ['u:1', 'w'])).toBe('edit');
    expect(effectiveLevel([{ principal: 'w', level: 'full' }, { principal: 'u:1', level: 'view' }], ['u:1', 'w'])).toBe('full');
  });
  it('effectiveLevel returns none when nothing matches', () => {
    expect(effectiveLevel([{ principal: 'u:2', level: 'full' }, { principal: 'tm:x', level: 'edit' }], ['u:1', 'w'])).toBe('none');
    expect(effectiveLevel([], ['u:1'])).toBe('none');
  });
  it('atLeast compares by rank', () => {
    expect(atLeast('edit', 'comment')).toBe(true);
    expect(atLeast('view', 'comment')).toBe(false);
    expect(atLeast('full', 'full')).toBe(true);
    expect(atLeast('none', 'view')).toBe(false);
  });
});
