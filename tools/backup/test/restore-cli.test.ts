import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/cli';
import { resetRoomsChoice, RESTORE_USAGE } from '../src/restore-cli';

// Plan 9 Task 6 (review F6): the rooms reset is the restore's default; skipping it needs an explicit flag.

describe('resetRoomsChoice', () => {
  it('is on without any flag, with --reset-rooms, and off only with --no-reset-rooms', () => {
    expect(resetRoomsChoice({})).toBe(true);
    expect(resetRoomsChoice({ 'reset-rooms': true })).toBe(true);
    expect(resetRoomsChoice({ 'no-reset-rooms': true })).toBe(false);
  });

  it('both flags together are a setting error', () => {
    expect(() => resetRoomsChoice({ 'reset-rooms': true, 'no-reset-rooms': true })).toThrow(ConfigError);
  });

  it('the usage names the opt-out, not an opt-in', () => {
    expect(RESTORE_USAGE).toContain('--no-reset-rooms');
    expect(RESTORE_USAGE).not.toMatch(/restore .*\[--reset-rooms\]/);
  });
});
