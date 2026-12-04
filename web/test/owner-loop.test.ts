import { describe, expect, it } from 'vitest';
import { NO_PROGRESS_CALLS, runUntilDone } from '../src/settings/owner-loop';

// The owner's resumable actions in Settings › Notion'dan taşıma (discard, room reset, chunk reconcile;
// P8-R101/R105): called until done; three calls in a row that move nothing stop with a clear error
// (a stuck room or shard would spend the free plan's daily requests in minutes); a call that says the
// day's budget is spent (`paused`) ends the loop without an error, to resume the next day.

type Answer = { done: boolean; moved: number; paused?: boolean };
function steps(answers: Answer[]) {
  let calls = 0;
  const seen: Answer[] = [];
  const step = async () => {
    const a = answers[Math.min(calls, answers.length - 1)]!;
    calls++;
    return a;
  };
  return { step, calls: () => calls, progress: (r: Answer) => void seen.push(r), seen };
}

describe('runUntilDone', () => {
  it(`stops after ${NO_PROGRESS_CALLS} calls in a row without progress, with the stuck message, and never calls again`, async () => {
    const s = steps([{ done: false, moved: 5 }, { done: false, moved: 0 }]);
    await expect(runUntilDone({ step: s.step, progress: s.progress, moved: (r) => r.moved > 0, stuck: 'takıldı' })).rejects.toThrow('takıldı');
    expect(s.calls()).toBe(1 + NO_PROGRESS_CALLS);
    expect(s.seen).toHaveLength(1 + NO_PROGRESS_CALLS);
  });

  it('a call that moves starts the count again', async () => {
    const still = { done: false, moved: 0 };
    const s = steps([still, still, { done: false, moved: 1 }, still, still, { done: true, moved: 0 }]);
    expect(await runUntilDone({ step: s.step, progress: s.progress, moved: (r) => r.moved > 0, stuck: 'takıldı' })).toEqual({ done: true, moved: 0 });
    expect(s.calls()).toBe(6);
  });

  it('a paused answer (the day’s budget spent) ends it without an error', async () => {
    const s = steps([{ done: false, moved: 3 }, { done: false, moved: 0, paused: true }, { done: true, moved: 0 }]);
    expect(await runUntilDone({ step: s.step, progress: s.progress, moved: (r) => r.moved > 0, stuck: 'takıldı' })).toMatchObject({ paused: true });
    expect(s.calls()).toBe(2);
  });
});
