import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copyEpoch, EPOCH_WAIT_MS, hasNotice, isStale, loadCopy, noticeDropped, storeCopyEpoch, takeNotice } from '../src/editor/room-epoch';
import { parseRoomMessage } from '../src/editor/room';
import { memoryStorage } from './memory-storage';

// The rooms epoch (Plan 8 Task 5, F24): a device copy made under another epoch is deleted
// before it opens (and so before any sync), with a notice; the room says its epoch in its hello.

const NAME = 'ern-page-u-p';

function setup(hello: string | null, exists = true) {
  const steps: string[] = [];
  const run = () =>
    loadCopy({
      name: NAME,
      hello: Promise.resolve(hello),
      exists: async () => exists,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    }).then(() => steps);
  return { steps, run };
}

describe('the rooms epoch of a device copy', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
  });

  it('a stored copy with another epoch is discarded before sync and the notice shows', async () => {
    storeCopyEpoch(NAME, '1');
    const { run } = setup('2');
    // The copy goes first, the (empty) copy opens after it: nothing old can reach the room.
    expect(await run()).toEqual(['drop', 'notice', 'open']);
    expect(copyEpoch(NAME)).toBe('2');
  });

  it('a copy with the same epoch syncs', async () => {
    storeCopyEpoch(NAME, '3');
    expect(await setup('3').run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('3');
  });

  it("a copy with no stored epoch counts as '0'", async () => {
    expect(copyEpoch(NAME)).toBe('0');
    expect(await setup('0').run()).toEqual(['open']);
    vi.stubGlobal('localStorage', memoryStorage());
    expect(await setup('1').run()).toEqual(['drop', 'notice', 'open']);
  });

  it('no notice for a page that has no copy on this device', async () => {
    expect(await setup('2', false).run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('2');
  });

  it('without a hello (offline) the copy opens and keeps what it has', async () => {
    storeCopyEpoch(NAME, '1');
    expect(await setup(null).run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('1');
  });

  it('the wait for the hello ends after EPOCH_WAIT_MS', async () => {
    vi.useFakeTimers();
    const steps: string[] = [];
    const done = loadCopy({
      name: NAME,
      hello: new Promise(() => {}),
      exists: async () => true,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    });
    await vi.advanceTimersByTimeAsync(EPOCH_WAIT_MS);
    await done;
    expect(steps).toEqual(['open']);
    vi.useRealTimers();
  });

  it('a hello that comes after the copy opened tells a stale copy from a current one', () => {
    storeCopyEpoch(NAME, '5');
    expect([isStale(NAME, '5'), isStale(NAME, '6')]).toEqual([false, true]);
    expect(parseRoomMessage('{"type":"hello"}')).toBeNull();
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":4}')).toBeNull();
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":"4"}')).toEqual({ type: 'hello', roomsEpoch: '4' });
  });

  it('the notice waits for an editor even when the room that dropped the copy closed first', () => {
    noticeDropped(NAME);
    expect(hasNotice(NAME)).toBe(true);
    expect(takeNotice(NAME)).toBe(true);
    expect(hasNotice(NAME)).toBe(false);
  });
});
