import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import type { Level } from '../api';
import { useT } from '../i18n';
import { Popover } from '../ui/Popover';
import './share.css';

// The level dropdown of the share menu and the teamspace permissions: the
// current level on a small button; a menu of Notion's levels, each with a
// one-line description under it.

export function LevelPicker(props: {
  value: Level;
  choices: { level: Level; disabled: boolean }[];
  onChange: (level: Level) => void;
  /** Accessible name of the button, e.g. "Ayşe için izin seviyesi". */
  label: string;
  disabled?: boolean;
}) {
  const m = useT();
  const { value, choices, onChange, label, disabled } = props;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="level-button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        disabled={disabled}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="level-button-text">{m.levels[value]}</span>
        {!disabled && <ChevronDown size={14} />}
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} role="menu" label={m.share.levelMenu} placement="bottom-end" className="level-menu">
          {choices.map((c) => (
            <button
              key={c.level}
              type="button"
              role="menuitemradio"
              aria-checked={c.level === value}
              className="level-item"
              disabled={c.disabled}
              onClick={() => {
                setAnchor(null);
                if (c.level !== value) onChange(c.level);
              }}
            >
              <span className="level-item-text">
                <span className="level-item-label">{m.levels[c.level]}</span>
                <span className="level-item-hint">{m.levelHints[c.level]}</span>
              </span>
              <span className="level-item-check">{c.level === value && <Check size={16} />}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}
