import { describe, expect, it } from 'vitest';
import { cleanLabel, MAX_TITLE, stripInvisible } from '../src';

// The label rule the Worker (titles, names, labels) and the database model share.
describe('labels', () => {
  it('drops control and format characters but keeps the emoji joiner', () => {
    expect(stripInvisible('a\u0000b​c‮d­e')).toBe('abcde');
    expect(stripInvisible('👩‍💻')).toBe('👩‍💻');
  });

  it('cleanLabel trims, refuses empty and counts code points', () => {
    expect(cleanLabel('  Çalışma alanı 🚀 ', 20)).toBe('Çalışma alanı 🚀');
    expect(cleanLabel(' ​ ', 20)).toBeNull();
    expect(cleanLabel('🚀'.repeat(3), 3)).toBe('🚀🚀🚀');
    expect(cleanLabel('🚀'.repeat(4), 3)).toBeNull();
    expect(cleanLabel(42, 3)).toBeNull();
    expect(MAX_TITLE).toBe(2000);
  });
});
