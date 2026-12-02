import { displayText, type PropertyDef } from '@ernation/shared';
import type { DbRow } from '../../api';
import type { Platform } from '../../editor/shortcuts';
import { valueOf, type CellCtx } from '../cells';
import { parseText } from '../cells/TextCell';

// The table's keyboard (Plan 5 Task 5, F20), as Notion's grid: the cells' controls (`data-nav`) are
// one roving tab stop; `gridMove` walks them (Plan 4's arrows, Home and End, plus Tab / Shift+Tab
// and ⌘/Ctrl+↑/↓); `keyAction` decides what any other key does on a cell; `pasteValue` turns pasted
// text into a cell's value (⌘/Ctrl+V, review M3). Table.tsx wires them.

/** A grid control's place: its entry (a row in two groups is two entries, P5-R63), its property, its index among the cell's controls. */
export function navKey(n: HTMLElement): string {
  const cell = n.closest<HTMLElement>('[data-property]');
  const index = cell ? [...cell.querySelectorAll('[data-nav]')].indexOf(n) : 0;
  const tr = n.closest<HTMLElement>('tr');
  return `${tr?.dataset.key ?? tr?.dataset.row}|${cell?.dataset.property}|${index}`;
}

/** The rows of `body` the keyboard walks: those with a control (not group headers, placeholders or spacers). */
const navRows = (body: HTMLElement) => [...body.children].filter((tr) => tr.querySelector('[data-nav]'));

/**
 * The control a key moves to from `from` in the rows of `body`, or null: arrows, Home and End
 * (Plan 4), Tab / Shift+Tab (`shift`) to the next / previous control across rows, ⌘/Ctrl+↑/↓
 * (`mod`) to the first / last row drawn.
 */
export function gridMove(body: HTMLElement, from: HTMLElement, key: string, mods: { shift?: boolean; mod?: boolean } = {}): HTMLElement | null {
  const cell = from.closest('td, th');
  const tr = cell?.parentElement;
  if (!cell || !tr) return null;
  const navsIn = (c: Element | undefined) => (c ? [...c.querySelectorAll<HTMLElement>('[data-nav]')] : []);
  const cells = [...tr.children];
  const col = cells.indexOf(cell);
  const own = navsIn(cell);
  const sub = own.indexOf(from);
  const first = (list: Element[]) => list.map((c) => navsIn(c)[0]).find(Boolean) ?? null;
  const last = (list: Element[]) => list.map((c) => navsIn(c).at(-1)).find(Boolean) ?? null;
  const rows = navRows(body);
  const at = rows.indexOf(tr);
  switch (key) {
    case 'ArrowRight':
      return own[sub + 1] ?? first(cells.slice(col + 1));
    case 'ArrowLeft':
      return sub > 0 ? own[sub - 1]! : last(cells.slice(0, col).reverse());
    case 'ArrowDown':
    case 'ArrowUp': {
      const down = key === 'ArrowDown';
      const to = mods.mod ? (down ? rows.at(-1) : rows[0]) : rows[at + (down ? 1 : -1)];
      if (!to || to === tr) return null;
      const there = navsIn(to.children[col]);
      return there[Math.min(sub, there.length - 1)] ?? null;
    }
    case 'Tab':
      if (!mods.shift) return own[sub + 1] ?? first(cells.slice(col + 1)) ?? first([...(rows[at + 1]?.children ?? [])]);
      return (sub > 0 ? own[sub - 1]! : null) ?? last(cells.slice(0, col).reverse()) ?? last([...(rows[at - 1]?.children ?? [])].reverse());
    case 'Home':
      return first(cells);
    case 'End':
      return last([...cells].reverse());
    default:
      return null;
  }
}

export type KeyAction = 'open' | 'edit' | 'type' | 'clear' | 'copy' | 'leave';
type KeyLike = { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

/**
 * What a key does on a cell control (`target`, a `data-nav`), besides moving: Space on the title
 * opens the row ('open'), on another cell its editor ('edit', the button's own press; a checkbox
 * toggles itself); Enter edits; a character starts editing with it ('type'); Backspace/Delete
 * clears ('clear', not the title; a checkbox unchecks); ⌘C on a Mac, Ctrl+C elsewhere copies;
 * Escape leaves the cell. Only a cell's value control (`db-cell-value`) edits; a read-only value
 * opens (the title) or copies only.
 */
export function keyAction(target: HTMLElement, e: KeyLike, platform: Platform): KeyAction | null {
  const cell = target.closest('td, th');
  if (!cell || !target.matches('[data-nav]')) return null;
  if (e.key === 'Escape') return 'leave';
  const value = target.matches('[data-testid="db-cell-value"]');
  if (!value) return null;
  const mod = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') return 'copy';
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  const title = cell.matches('th[scope="row"]');
  const button = target.tagName === 'BUTTON';
  const checkbox = target.matches('input[type="checkbox"]');
  if (e.key === ' ') return title ? 'open' : button ? 'edit' : null;
  if (checkbox) return e.key === 'Backspace' || e.key === 'Delete' ? 'clear' : null;
  if (!button) return null;
  if (e.key === 'Enter') return 'edit';
  if (e.key === 'Backspace' || e.key === 'Delete') return title ? null : 'clear';
  if (e.key.length === 1) return 'type';
  return null;
}

/** The text a cell copies: what it shows (masked values show nothing). */
export function cellText(prop: PropertyDef, row: DbRow, ctx: CellCtx): string {
  if (prop.type === 'title') return row.title;
  if (prop.type === 'unique_id') return row.unique_id ?? '';
  return displayText(prop, valueOf(prop, row), ctx);
}

const fold = (s: string) => s.trim().toLocaleLowerCase('tr');
const TRUE = new Set(['true', 'yes', 'evet', '1', 'x', '✓', '✔']);
const FALSE = new Set(['false', 'no', 'hay\u0131r', '0', '']);

/**
 * The value pasted text gives a cell (Notion parity: ⌘/Ctrl+V on a selected cell), or undefined when
 * it gives none: text, numbers, links, e-mails and phones as their field parses them; a select or
 * status by an option's name; a multi-select by comma-separated option names (names no option has
 * are left out, never created; text naming none gives nothing); a checkbox by yes/no words. Other
 * types take no paste. Empty text clears a select or multi-select.
 */
export function pasteValue(prop: PropertyDef, text: string): unknown {
  const line = text.replace(/\r?\n$/, '');
  switch (prop.type) {
    case 'title':
    case 'rich_text':
    case 'number':
    case 'url':
    case 'email':
    case 'phone':
      return parseText(prop, line);
    case 'select':
    case 'status': {
      if (line.trim() === '') return null;
      return prop.config.options.find((o) => fold(o.name) === fold(line))?.id;
    }
    case 'multi_select': {
      if (line.trim() === '') return [];
      const ids = line
        .split(',')
        .map((n) => prop.config.options.find((o) => fold(o.name) === fold(n))?.id)
        .filter((id): id is string => !!id);
      // Text that names no option changes nothing (it never clears the cell, re-review M-r2).
      return ids.length ? [...new Set(ids)] : undefined;
    }
    case 'checkbox': {
      const t = fold(line);
      return TRUE.has(t) ? true : FALSE.has(t) ? false : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * A character typed on a cell whose editor is a picker (select, status, people, relation): once
 * the picker is drawn, its search field starts with it (Notion, review M5).
 */
export function seedPickerSearch(text: string): void {
  requestAnimationFrame(() => {
    const layers = document.querySelectorAll('[data-layer]');
    const input = layers[layers.length - 1]?.querySelector<HTMLInputElement>('input.db-search');
    if (!input || input.value !== '') return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
