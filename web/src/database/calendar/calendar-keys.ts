import { addDays, addMonthsTo, daysBetween, weekDays } from '@ernation/shared';
import type { Platform } from '../../editor/shortcuts';

// The calendar grid's keyboard (Plan 5 Task 13, O): one day of the grid is focusable (roving
// tabindex); the arrows move it by a day or a week, Home and End to the week's edges, PageUp and
// PageDown by a month (a week in week mode), `t` to today. On a day, Enter focuses its first event
// and Shift+Enter or `n` creates a row there; on an event, Enter opens it, ⌘/Ctrl+Shift+arrows move
// it by a day or a week and Shift+→/← extend or shrink its end by a day (⌘⌥←/→ switch the browser's
// tabs on a Mac, review M11; Alt+Shift is Windows' keyboard layout switch, P5-R83 M5: an event is a
// button, so Shift+arrows select no text); ↑/↓ go to the day's other events and its "+{n} daha";
// Esc goes back to the day.

export type KeyLike = { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };
export type DayMods = { shift?: boolean; mod?: boolean; alt?: boolean };

/** The day a key moves the focus to from `day`, or null when the key does not move it. */
export function nextDay(
  day: string,
  key: string,
  mods: DayMods,
  weekStart: 'monday' | 'sunday',
  opts: { mode?: 'month' | 'week'; today?: string } = {},
): string | null {
  if (mods.shift || mods.mod || mods.alt) return null;
  switch (key) {
    case 'ArrowLeft': return addDays(day, -1);
    case 'ArrowRight': return addDays(day, 1);
    case 'ArrowUp': return addDays(day, -7);
    case 'ArrowDown': return addDays(day, 7);
    case 'Home': return weekDays(day, weekStart)[0] ?? null;
    case 'End': return weekDays(day, weekStart)[6] ?? null;
    case 'PageUp': return opts.mode === 'week' ? addDays(day, -7) : addMonthsTo(day, -1);
    case 'PageDown': return opts.mode === 'week' ? addDays(day, 7) : addMonthsTo(day, 1);
    case 't':
    case 'T': return opts.today ?? null;
    default: return null;
  }
}

/** The modifiers of a key as the grid reads them (⌘ on a Mac, Ctrl elsewhere; the other one is no modifier of ours). */
export function modsOf(e: KeyLike, platform: Platform): DayMods & { other: boolean } {
  const mod = platform === 'mac' ? e.metaKey : e.ctrlKey;
  const other = platform === 'mac' ? e.ctrlKey : e.metaKey;
  return { mod, shift: e.shiftKey, alt: e.altKey, other };
}

/** What a key does on a focused day besides moving: focus its first event, or create a row on it. */
export function dayAction(e: KeyLike): 'first-event' | 'create' | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === 'Enter') return e.shiftKey ? 'create' : 'first-event';
  if (e.key === 'n' || e.key === 'N') return 'create';
  return null;
}

export type EventAction = { kind: 'open' } | { kind: 'leave' } | { kind: 'move'; days: number } | { kind: 'extend'; days: number } | { kind: 'step'; by: 1 | -1 };

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/** What a key does on a focused event. */
export function eventAction(e: KeyLike, platform: Platform): EventAction | null {
  const m = modsOf(e, platform);
  if (m.other) return null;
  if (e.key === 'Escape' && !m.mod && !m.shift && !m.alt) return { kind: 'leave' };
  if (e.key === 'Enter' && !m.mod && !m.shift && !m.alt) return { kind: 'open' };
  const step = STEPS[e.key];
  if (step === undefined) return null;
  if (!m.mod && !m.shift && !m.alt && Math.abs(step) === 7) return { kind: 'step', by: step > 0 ? 1 : -1 };
  if (m.mod && m.shift && !m.alt) return { kind: 'move', days: step };
  if (!m.mod && !m.alt && m.shift && Math.abs(step) === 1) return { kind: 'extend', days: step };
  return null;
}

/** The move and extend chords as an event's tooltip and `aria-keyshortcuts` name them. */
export function eventKeys(platform: Platform): { move: string; extend: string; aria: string } {
  const mod = platform === 'mac' ? '⌘⇧' : 'Ctrl+Shift+';
  const ariaMod = platform === 'mac' ? 'Meta+Shift' : 'Control+Shift';
  const arrows = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
  return {
    move: `${mod}←/→/↑/↓`,
    extend: platform === 'mac' ? '⇧←/→' : 'Shift+←/→',
    aria: [...arrows.map((a) => `${ariaMod}+${a}`), 'Shift+ArrowLeft', 'Shift+ArrowRight'].join(' '),
  };
}

const isWeekend = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};

/**
 * The day a key lands on when weekends are hidden (review M1): a hidden Saturday or Sunday gives
 * way to the nearest shown day in the key's own direction, inward for Home (forward) and End
 * (back), back for PageUp/PageDown and `t` (the same week, unless that leaves the month).
 */
export function shownDay(day: string, from: string, key: string, showWeekends: boolean): string {
  if (showWeekends || !isWeekend(day)) return day;
  let step: 1 | -1;
  if (key === 'Home') step = 1;
  else if (key === 'End' || key === 'PageUp' || key === 'PageDown' || key === 't' || key === 'T') step = -1;
  else step = daysBetween(from, day) < 0 ? -1 : 1;
  let d = day;
  for (let i = 0; i < 3 && isWeekend(d); i++) d = addDays(d, step);
  // A page key that left the month (its 1st was a Saturday) goes forward instead.
  if (step === -1 && (key === 'PageUp' || key === 'PageDown') && d.slice(0, 7) !== day.slice(0, 7)) {
    d = day;
    for (let i = 0; i < 3 && isWeekend(d); i++) d = addDays(d, 1);
  }
  return d;
}
