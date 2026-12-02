import type { KeyboardEvent } from 'react';

// Keyboard use of the sidebar tree (WAI-ARIA tree pattern): ↑/↓ move between
// visible items, → opens a closed item or goes to its first child, ← closes an
// open item or goes to its parent, Home/End jump, Enter opens. ⌘D / Ctrl+D
// duplicates the focused page (`duplicate`, P4-R37): only here, never a shell
// shortcut, so the editor keeps its own ⌘D and the browser's bookmark dialog
// does not open. A held ⌘D duplicates once: key repeats are kept from the
// browser and do nothing (P4-R83 I3; each copy is a server write of up to
// ~10,000 rows). Shift+F10 and the context-menu key open the row's page menu
// (`menu`), as a right-click does (Plan 6 Task 13).

const items = (from: HTMLElement) => [...(from.closest('[data-testid="sidebar"]')?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])];

/** The treeitem of the tree node that holds this one, if any. */
function parentItem(item: HTMLElement): HTMLElement | null {
  const node = item.parentElement?.parentElement?.closest('.tree-node');
  return node?.querySelector<HTMLElement>(':scope > [role="treeitem"]') ?? null;
}

export function onTreeKey(
  e: KeyboardEvent<HTMLElement>,
  expanded: boolean,
  setExpanded: (open: boolean) => void,
  open?: () => void,
  duplicate?: () => void,
  menu?: () => void,
) {
  if (e.target !== e.currentTarget) return; // keys inside the row's buttons keep their own meaning
  if (menu && (e.key === 'ContextMenu' || (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F10'))) {
    e.preventDefault();
    menu();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
    if (!duplicate) return;
    if (!e.repeat) duplicate();
    e.preventDefault();
    return;
  }
  const item = e.currentTarget;
  const all = items(item);
  const i = all.indexOf(item);
  const focus = (el: HTMLElement | null | undefined) => el?.focus();
  switch (e.key) {
    case 'ArrowDown':
      focus(all[i + 1]);
      break;
    case 'ArrowUp':
      focus(all[i - 1]);
      break;
    case 'Home':
      focus(all[0]);
      break;
    case 'End':
      focus(all[all.length - 1]);
      break;
    case 'ArrowRight':
      if (!expanded) setExpanded(true);
      else if (all[i + 1] && parentItem(all[i + 1]!) === item) focus(all[i + 1]);
      break;
    case 'ArrowLeft':
      if (expanded) setExpanded(false);
      else focus(parentItem(item));
      break;
    case 'Enter':
      if (!open) return;
      open();
      break;
    default:
      return;
  }
  e.preventDefault();
}
