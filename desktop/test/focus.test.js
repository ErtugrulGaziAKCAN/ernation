'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bringToFront } = require('../src/focus');

// A system notification's click brings the app's window forward (Plan 6 Task 7, F28): the IPC
// handler of `window:focus` (main.js) runs bringToFront on the app's window.

function fakeWindow({ minimized = false, destroyed = false } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
  };
}

test('shows and focuses the window; a minimized one is restored first', () => {
  const win = fakeWindow();
  assert.equal(bringToFront(win), true);
  assert.deepEqual(win.calls, ['show', 'focus']);
  const min = fakeWindow({ minimized: true });
  bringToFront(min);
  assert.deepEqual(min.calls, ['restore', 'show', 'focus']);
});

test('no window (closed, or destroyed) does nothing', () => {
  assert.equal(bringToFront(null), false);
  const gone = fakeWindow({ destroyed: true });
  assert.equal(bringToFront(gone), false);
  assert.deepEqual(gone.calls, []);
});
