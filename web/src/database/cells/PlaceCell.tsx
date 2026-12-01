import type { PlaceValue } from '@ernation/shared';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { parseNumber, useDraft } from './TextCell';
import { CellButton, type EditProps } from './CellButton';

// A place (parity §2.10 Konum): its name and address, latitude and longitude optional (no
// geocoding service: cost 0). Written when the editor closes; all empty clears the value.

type Draft = { name: string; address: string; lat: string; lng: string };

const draftOf = (v: unknown): Draft => {
  const p = (v && typeof v === 'object' ? v : {}) as Partial<PlaceValue>;
  return { name: p.name ?? '', address: p.address ?? '', lat: p.lat == null ? '' : String(p.lat), lng: p.lng == null ? '' : String(p.lng) };
};

/** The value a draft writes: null when empty, undefined when a coordinate is not a number in range. */
export function placeOf(d: Draft): PlaceValue | null | undefined {
  const lat = parseNumber(d.lat.trim());
  const lng = parseNumber(d.lng.trim());
  if (lat === undefined || lng === undefined || (lat !== null && Math.abs(lat) > 90) || (lng !== null && Math.abs(lng) > 180)) return undefined;
  const v = { name: d.name.trim(), address: d.address.trim(), lat, lng };
  return v.name || v.address || v.lat !== null || v.lng !== null ? v : null;
}

export function PlaceCell({ value, ...props }: EditProps & { value: unknown }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => !anchor && setAnchor(el)} />
      {anchor && <PlaceEditor value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}

function PlaceEditor({ value, label, anchor, onWrite, onClose }: { value: unknown; label: string; anchor: HTMLElement; onWrite(v: unknown): void; onClose(): void }) {
  const m = useT();
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(value));
  const opened = useRef(placeOf(draftOf(value)));
  const latest = useRef(draft);
  latest.current = draft;
  const pending = useDraft();
  const closed = useRef(false);
  const save = () => {
    const next = placeOf(latest.current);
    if (next !== undefined && JSON.stringify(next) !== JSON.stringify(opened.current)) onWrite(next);
  };
  const close = () => {
    if (closed.current) return;
    closed.current = true;
    pending.release();
    save();
    onClose();
  };
  // Gone with the page while open: the typed place is saved all the same.
  useLayoutEffect(() => {
    closed.current = false;
    return () => {
      if (closed.current) return;
      closed.current = true;
      pending.release();
      save();
    };
  }, []);
  const field = (k: keyof Draft, text: string, mode?: 'decimal') => (
    <label className="db-field" htmlFor={`${id}-${k}`}>
      <span className="field-label">{text}</span>
      <input
        id={`${id}-${k}`}
        className="text-input"
        value={draft[k]}
        inputMode={mode}
        // The first field takes the caret when the editor opens.
        autoFocus={k === 'name'}
        onChange={(e) => {
          const v = e.currentTarget.value;
          pending.touch();
          setDraft((d) => ({ ...d, [k]: v }));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            close();
          }
        }}
      />
    </label>
  );
  return (
    <Popover anchor={anchor} onClose={close} label={label} className="db-popover db-place" width={300}>
      {field('name', m.database.place.name)}
      {field('address', m.database.place.address)}
      <div className="db-place-coords">
        {field('lat', m.database.place.lat, 'decimal')}
        {field('lng', m.database.place.lng, 'decimal')}
      </div>
    </Popover>
  );
}
