import { parseDateValue, TEMPLATE_NOW, TEMPLATE_TODAY, type DateValue } from '@ernation/shared';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { viewerZone } from '../db-store';
import { useDraft } from './TextCell';

// A date property's picker: the start (and, with "Bitiş tarihi", the end) as the browser's own
// date or date-and-time fields, "Saati ekle", the time zone of a time, "Bugün" and "Temizle".
// The value is written when the picker closes (Temizle at once). A time is edited as written
// (P5-R75): the wall time in its zone, or a floating time (no zone) as it is.

const pad = (n: number) => String(n).padStart(2, '0');
/** `YYYY-MM-DD` and `HH:mm` of instant `ms` in zone `tz`. */
export function wallTime(ms: number, tz: string): { day: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(ms)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  return { day: `${String(parts.year).padStart(4, '0')}-${pad(parts.month!)}-${pad(parts.day!)}`, time: `${pad(parts.hour! % 24)}:${pad(parts.minute!)}` };
}

type Draft = { start: string; end: string | null; time: boolean; tz: string | null };

function draftOf(v: unknown): Draft | null {
  const d = parseDateValue(v);
  if (!d) return null;
  const time = d.start.includes('T');
  return { start: d.start, end: d.end, time, tz: time ? d.tz : null };
}

const valueOf = (d: Draft | null): DateValue | null => (d && d.start ? { start: d.start, end: d.end || null, tz: d.time ? d.tz : null } : null);

const withTime = (s: string, on: boolean) => (on ? (s.includes('T') ? s : `${s}T00:00`) : s.split('T')[0]!);

let zones: string[] | null = null;
const allZones = () => (zones ??= (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? []);

export function DatePicker({
  value,
  label,
  anchor,
  template,
  onWrite,
  onClose,
}: {
  value: unknown;
  label: string;
  anchor: HTMLElement;
  /** A template's page: "Bugün" and "Şimdi" write their tokens (Plan 6 Task 8). */
  template?: boolean;
  onWrite(v: DateValue | null): void;
  onClose(): void;
}) {
  const m = useT();
  const d = m.database.date;
  const id = useId();
  const initial = useMemo(() => draftOf(value), [value]);
  const [draft, setDraft] = useState<Draft>(() => initial ?? { start: '', end: null, time: false, tz: null });
  // "No zone" first: a floating time (P5-R75) shows it, never the reader's zone (re-review N2).
  const zoneList = useMemo(() => [...new Set([...(draft.tz ? [draft.tz] : []), viewerZone(), 'UTC', ...allZones()])], [draft.tz]);
  const pending = useDraft();
  const latest = useRef(draft);
  latest.current = draft;
  const closed = useRef(false);
  const set = (patch: Partial<Draft>) => {
    pending.touch();
    setDraft((x) => ({ ...x, ...patch }));
  };
  /** Writes the picked value when it differs from the value the picker opened with. */
  const save = () => {
    const next = valueOf(latest.current);
    if (JSON.stringify(next) !== JSON.stringify(valueOf(initial))) onWrite(next);
  };
  const close = () => {
    if (closed.current) return;
    closed.current = true;
    pending.release();
    save();
    onClose();
  };
  // Gone with the page while open (a tab closed, back): the picked value is saved all the same.
  useLayoutEffect(() => {
    closed.current = false;
    return () => {
      if (closed.current) return;
      closed.current = true;
      pending.release();
      save();
    };
  }, []);
  const type = draft.time ? 'datetime-local' : 'date';
  const today = () => {
    const w = wallTime(Date.now(), draft.tz ?? viewerZone());
    set({ start: draft.time ? `${w.day}T${w.time}` : w.day });
  };

  return (
    <Popover anchor={anchor} onClose={close} label={label} className="db-popover db-date-picker" width={280}>
      <div className="db-date-fields">
        <label className="db-field" htmlFor={`${id}-start`}>
          <span className="field-label">{d.start}</span>
          <input id={`${id}-start`} className="text-input" type={type} value={draft.start} onChange={(e) => set({ start: e.currentTarget.value })} />
        </label>
        {draft.end !== null && (
          <label className="db-field" htmlFor={`${id}-end`}>
            <span className="field-label">{d.end}</span>
            <input id={`${id}-end`} className="text-input" type={type} value={draft.end} onChange={(e) => set({ end: e.currentTarget.value })} />
          </label>
        )}
      </div>
      <div className="menu-divider" role="separator" />
      <label className="db-toggle">
        <span>{d.end}</span>
        <input type="checkbox" role="switch" checked={draft.end !== null} onChange={(e) => set({ end: e.currentTarget.checked ? draft.start : null })} />
      </label>
      <label className="db-toggle">
        <span>{d.includeTime}</span>
        <input
          type="checkbox"
          role="switch"
          checked={draft.time}
          onChange={(e) => {
            const on = e.currentTarget.checked;
            set({ time: on, tz: on ? (draft.tz ?? viewerZone()) : null, start: draft.start && withTime(draft.start, on), end: draft.end && withTime(draft.end, on) });
          }}
        />
      </label>
      {draft.time && (
        <label className="db-field db-zone" htmlFor={`${id}-tz`}>
          <span className="field-label">{d.timeZone}</span>
          <select id={`${id}-tz`} className="text-input" data-testid="db-date-zone" value={draft.tz ?? ''} onChange={(e) => set({ tz: e.currentTarget.value || null })}>
            <option value="">{d.floating}</option>
            {zoneList.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="menu-divider" role="separator" />
      <div className="db-date-actions">
        {template ? (
          ([[TEMPLATE_TODAY, m.templates.today, m.templates.todayHint], [TEMPLATE_NOW, m.templates.now, m.templates.todayHint]] as const).map(([token, text, hint]) => (
            <button
              key={token}
              type="button"
              className="menu-item"
              title={hint}
              data-testid={`db-date-${token.slice(1)}`}
              onClick={() => {
                closed.current = true;
                pending.release();
                onWrite({ start: token, end: null, tz: null });
                onClose();
              }}
            >
              {text}
            </button>
          ))
        ) : (
          <button type="button" className="menu-item" onClick={today}>
            {d.today}
          </button>
        )}
        <button
          type="button"
          className="menu-item"
          onClick={() => {
            closed.current = true;
            pending.release();
            if (initial) onWrite(null);
            onClose();
          }}
        >
          {d.clear}
        </button>
      </div>
    </Popover>
  );
}
