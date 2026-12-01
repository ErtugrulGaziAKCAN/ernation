import { DATE_FORMATS, type DateConfig } from '@ernation/shared';
import { useId } from 'react';
import { useT } from '../i18n';

// A date's settings (Plan 4 Task 11, parity §2.10 "Tarih"): the date format (full, short, M/D/Y,
// D/M/Y, Y/M/D, relative) and the 12 or 24 hour clock. Created and last edited times take the same.

export function DateSettings({ config, onChange }: { config: DateConfig; onChange(next: Partial<DateConfig>): void }) {
  const d = useT().database.dateFormat;
  const id = useId();
  return (
    <div className="db-settings" data-testid="date-settings">
      <label className="db-setting" htmlFor={`${id}-format`}>
        <span className="field-label">{d.format}</span>
        <select id={`${id}-format`} className="text-input" value={config.date_format} onChange={(e) => onChange({ date_format: e.currentTarget.value as DateConfig['date_format'] })}>
          {DATE_FORMATS.map((f) => (
            <option key={f} value={f}>
              {d[f]}
            </option>
          ))}
        </select>
      </label>
      <label className="db-setting" htmlFor={`${id}-time`}>
        <span className="field-label">{d.time}</span>
        <select id={`${id}-time`} className="text-input" value={config.time_format} onChange={(e) => onChange({ time_format: e.currentTarget.value as DateConfig['time_format'] })}>
          <option value="12">{d.h12}</option>
          <option value="24">{d.h24}</option>
        </select>
      </label>
    </div>
  );
}
