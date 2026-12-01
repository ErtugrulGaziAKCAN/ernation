import { addDays, addMonthsTo, weekDays } from '@ernation/shared';
import type { Platform } from '../../editor/shortcuts';

// The calendar grid's keyboard (Plan 5 Task 13, O): one day of the grid is focusable (roving
// tabindex); the arrows move it by a day or a week, Home and End to the week's edges, PageUp and
// PageDown by a month (a week in week mode), `t` to today. On a day, Enter focuses its first event
// and Shift+Enter or `n` creates a row there; on an event, Enter opens it, ⌘/Ctrl+Shift+arrows move
// it by a day or a week and ⌘/Ctrl+Alt+→/← extend or shrink its end by a day; Esc goes back to the day.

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

export type EventAction = { kind: 'open' } | { kind: 'leave' } | { kind: 'move'; days: number } | { kind: 'extend'; days: number };

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/** What a key does on a focused event. */
export function eventAction(e: KeyLike, platform: Platform): EventAction | null {
  const m = modsOf(e, platform);
  if (m.other) return null;
  if (e.key === 'Escape' && !m.mod && !m.shift && !m.alt) return { kind: 'leave' };
  if (e.key === 'Enter' && !m.mod && !m.shift && !m.alt) return { kind: 'open' };
  const step = STEPS[e.key];
  if (step === undefined || !m.mod) return null;
  if (m.shift && !m.alt) return { kind: 'move', days: step };
  if (m.alt && !m.shift && Math.abs(step) === 1) return { kind: 'extend', days: step };
  return null;
}
