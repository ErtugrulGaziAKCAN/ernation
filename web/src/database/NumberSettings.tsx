import { NOTION_CURRENCIES, OPTION_COLORS, type NumberConfig, type OptionColor } from '@ernation/shared';
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { radioMove } from '../ui/menu-keys';
import { useLocale, useT, type Messages } from '../i18n';

// A number's settings (Plan 4 Task 11, parity §2.10 "Sayı", "çubuk ve halka gösterimi"): the
// format (number, with thousands separators, percent, or one of Notion's currencies, named by
// Intl.DisplayNames in the reader's language), decimal places ("Varsayılan" keeps the format's own),
// and how it shows: a number, a bar or a ring, with its colour and the value that fills it.

const DECIMALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/**
 * The arrow keys of a radio group of colours (one tab stop: the checked one): the arrow picks the
 * next or previous colour, wrapping, and focus follows it.
 */
export function colorKeys(e: KeyboardEvent<HTMLElement>, current: OptionColor, pick: (c: OptionColor) => void): void {
  const to = radioMove(e.key, OPTION_COLORS.indexOf(current), OPTION_COLORS.length);
  if (to === null) return;
  e.preventDefault();
  pick(OPTION_COLORS[to]!);
  e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
}

/** An option colour's name: the 9 named colours, and "Varsayılan" for `default`. */
export const colorName = (m: Messages, c: OptionColor) => (c === 'default' ? m.database.options.default : m.colors[c]);

export function NumberSettings({ config, onChange }: { config: NumberConfig; onChange(next: Partial<NumberConfig>): void }) {
  const m = useT();
  const n = m.database.number;
  const locale = useLocale();
  const id = useId();
  const currencies = useMemo(() => {
    let names: Intl.DisplayNames | null = null;
    try {
      names = new Intl.DisplayNames([locale], { type: 'currency' });
    } catch {
      names = null;
    }
    // A code Intl has no name for (BTC) is named after Notion's key ("Bitcoin").
    const nameOf = (key: string, code: string) => {
      const name = names?.of(code);
      return name && name !== code ? name : key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');
    };
    const list = Object.entries(NOTION_CURRENCIES).map(([key, code]) => ({ key, label: `${nameOf(key, code)} (${code})` }));
    return list.sort((a, b) => a.label.localeCompare(b.label, locale));
  }, [locale]);
  const [divide, setDivide] = useState(String(config.divide_by));
  useEffect(() => setDivide(String(config.divide_by)), [config.divide_by]);
  const commitDivide = () => {
    const v = Number(divide.replace(',', '.'));
    if (Number.isFinite(v) && v > 0 && v !== config.divide_by) onChange({ divide_by: v });
    else setDivide(String(config.divide_by));
  };
  const shown = config.show_as !== 'number';
  return (
    <div className="db-settings" data-testid="number-settings">
      <label className="db-setting" htmlFor={`${id}-format`}>
        <span className="field-label">{n.format}</span>
        <select id={`${id}-format`} className="text-input" value={config.format} onChange={(e) => onChange({ format: e.currentTarget.value })}>
          <option value="number">{n.formats.number}</option>
          <option value="number_with_commas">{n.formats.number_with_commas}</option>
          <option value="percent">{n.formats.percent}</option>
          {currencies.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <label className="db-setting" htmlFor={`${id}-decimals`}>
        <span className="field-label">{n.decimals}</span>
        <select
          id={`${id}-decimals`}
          className="text-input"
          value={config.decimals === null ? '' : String(config.decimals)}
          onChange={(e) => onChange({ decimals: e.currentTarget.value === '' ? null : Number(e.currentTarget.value) })}
        >
          <option value="">{m.database.options.default}</option>
          {DECIMALS.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </label>
      <label className="db-setting" htmlFor={`${id}-show`}>
        <span className="field-label">{n.showAs}</span>
        <select id={`${id}-show`} className="text-input" value={config.show_as} onChange={(e) => onChange({ show_as: e.currentTarget.value as NumberConfig['show_as'] })}>
          <option value="number">{n.number}</option>
          <option value="bar">{n.bar}</option>
          <option value="ring">{n.ring}</option>
        </select>
      </label>
      {shown && (
        <>
          <div className="db-setting">
            <span className="field-label" id={`${id}-color`}>
              {n.color}
            </span>
            <div className="db-swatches" role="radiogroup" aria-labelledby={`${id}-color`} onKeyDown={(e) => colorKeys(e, config.color, (color) => onChange({ color }))}>
              {OPTION_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={config.color === c}
                  tabIndex={config.color === c ? 0 : -1}
                  aria-label={colorName(m, c)}
                  title={colorName(m, c)}
                  className={`db-swatch tag-${c}${config.color === c ? ' selected' : ''}`}
                  onClick={() => onChange({ color: c })}
                />
              ))}
            </div>
          </div>
          <label className="db-setting" htmlFor={`${id}-divide`}>
            <span className="field-label">{n.divideBy}</span>
            <input
              id={`${id}-divide`}
              className="text-input"
              inputMode="decimal"
              value={divide}
              onChange={(e) => setDivide(e.currentTarget.value)}
              onBlur={commitDivide}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                commitDivide();
              }}
            />
          </label>
        </>
      )}
    </div>
  );
}
