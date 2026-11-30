import { useId, type KeyboardEvent, type ReactNode } from 'react';

// The tab row of a picker (icon, cover and the editor's file panel): ARIA tabs, one of them in
// the Tab order, ← / → / Home / End move between them and select. The panel under it is the
// `tabpanel` the selected tab controls.

export function TabStrip<K extends string>(props: { label: string; tabs: { key: K; label: string }[]; value: K; onChange: (key: K) => void; children: ReactNode }) {
  const { label, tabs, value, onChange, children } = props;
  const id = useId();
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.key === value);
    const next =
      e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    onChange(tabs[next]!.key);
    requestAnimationFrame(() => document.getElementById(`${id}-${tabs[next]!.key}`)?.focus());
  };
  return (
    <>
      <div className="picker-tabs" role="tablist" aria-label={label} onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}`}
            type="button"
            role="tab"
            aria-selected={t.key === value}
            aria-controls={`${id}-panel`}
            tabIndex={t.key === value ? 0 : -1}
            className={`picker-tab${t.key === value ? ' active' : ''}`}
            onClick={() => onChange(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${value}`} className="picker-panel">
        {children}
      </div>
    </>
  );
}
