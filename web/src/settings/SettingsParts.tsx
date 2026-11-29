import type { ReactNode } from 'react';

// Building blocks shared by the settings sections.

/** A section heading with a divider, like Notion's settings pages. */
export function SettingsHeading({ children }: { children: ReactNode }) {
  return <h2 className="settings-heading">{children}</h2>;
}

/** One setting: a label and a hint on the left, the control on the right. */
export function SettingRow({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        {htmlFor ? (
          <label className="settings-row-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="settings-row-label">{label}</span>
        )}
        {hint && <span className="settings-row-hint">{hint}</span>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}
