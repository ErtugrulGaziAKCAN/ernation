import { describe, expect, it } from 'vitest';
import { formatBytes } from '../src/settings/WorkspaceGeneral';

describe('formatBytes (Ayarlar › Çalışma alanı storage lines)', () => {
  it('decimal MB below a GB and GB above, in the UI locale', () => {
    expect(formatBytes(12_345_678, 'tr-TR')).toBe('12,3 MB');
    expect(formatBytes(500_000_000, 'en-US')).toBe('500 MB');
    expect(formatBytes(4 * 1024 ** 3, 'tr-TR')).toBe('4,29 GB');
    expect(formatBytes(0, 'en-US')).toBe('0 MB');
  });
});
