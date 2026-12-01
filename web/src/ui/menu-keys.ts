// Keyboard rules shared by menus and dialogs (WAI-ARIA menu and modal dialog
// patterns). Pure, unit tested (web/test/menu-keys.test.ts).

/** The item index a menu key moves to (arrows wrap; Home, End), or null when the key does not move. */
export function menuMove(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowDown') return index < 0 ? 0 : (index + 1) % count;
  if (key === 'ArrowUp') return index < 0 ? count - 1 : (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/**
 * Focus trap: the control index Tab (or Shift+Tab) must wrap to, or null when
 * the browser's own move stays inside. -1 index: focus is on the dialog itself;
 * with no controls the dialog keeps focus (-1).
 */
export function tabWrap(shift: boolean, index: number, count: number): number | null {
  if (count <= 0) return -1;
  if (index < 0) return shift ? count - 1 : 0;
  if (!shift && index === count - 1) return 0;
  if (shift && index === 0) return count - 1;
  return null;
}

/**
 * Radio group keys (WAI-ARIA radio group): the index an arrow moves the checked radio to (Right
 * and Down forward, Left and Up back, wrapping), or null for another key. The group is one tab
 * stop: the checked radio (else the first).
 */
export function radioMove(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  const at = index < 0 ? 0 : index;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (at + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}
