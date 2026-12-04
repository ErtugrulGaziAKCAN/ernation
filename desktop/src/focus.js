'use strict';

// A system notification's click (Plan 6 Task 7, F28): the page asks through the bridge
// (`focusWindow`, IPC `window:focus`) and the app's window comes to the front — restored when it
// was minimized, shown when it was hidden, then focused.

/** Brings `win` forward; false when there is no window (closed: macOS keeps running without one). */
function bringToFront(win) {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
}

module.exports = { bringToFront };
