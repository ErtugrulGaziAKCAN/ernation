import { describe, expect, it } from 'vitest';
import { CommentTime, commentTimeText } from '../src/comments/comment-time';
import { formatDate } from '../src/i18n';

// A comment shows its time of day next to its date (BlockNote shows the day alone, "6 Ara").

describe('commentTimeText', () => {
  const at = new Date(2026, 11, 7, 14, 5).getTime();
  it('is the day, the month and the time of day this year; the year too for an older one', () => {
    expect(commentTimeText(at, new Date(2026, 11, 8).getTime())).toBe(formatDate(at, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
    expect(commentTimeText(at, new Date(2026, 11, 8).getTime())).toMatch(/14:05|2:05/);
    expect(commentTimeText(at, new Date(2027, 0, 2).getTime())).toContain('2026');
  });
  it('is what BlockNote gets from a comment date', () => {
    const d = new CommentTime(at);
    expect(d.getTime()).toBe(at);
    expect(d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })).toBe(commentTimeText(at));
  });
});
