import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { claim } from '../../ui/layers';

// The in-view search of the toolbar (Plan 5 Task 3, parity "Veritabanı içi arama"): a magnifier
// that opens a field ("Bu görünümde ara…"); the store reads the rows again 250 ms after the last
// keystroke and the toolbar shows how many rows match. Escape clears the text, then closes the
// field; it stays open while it holds text.

export function SearchBox(props: { value: string; count: number | null; onChange(q: string): void }) {
  const m = useT();
  const mv = m.database.views;
  const [open, setOpen] = useState(props.value !== '');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <button type="button" className="icon-button db-tool" aria-label={mv.search} title={mv.search} data-testid="db-search-open" onClick={() => setOpen(true)}>
        <Search size={16} aria-hidden />
      </button>
    );
  }
  return (
    <div className="db-search-box" role="search">
      <Search size={16} aria-hidden className="db-search-icon" />
      <input
        ref={input}
        type="text"
        className="db-search-input"
        value={props.value}
        placeholder={mv.searchPlaceholder}
        aria-label={mv.search}
        maxLength={200}
        data-testid="db-search"
        onChange={(e) => props.onChange(e.target.value)}
        onBlur={() => props.value === '' && setOpen(false)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !claim(e.nativeEvent)) return;
          e.preventDefault();
          if (props.value !== '') props.onChange('');
          else setOpen(false);
        }}
      />
      {props.value !== '' && (
        <>
          {props.count !== null && (
            <span className="db-search-count" role="status" data-testid="db-search-count">
              {mv.searchCount(props.count)}
            </span>
          )}
          <button
            type="button"
            className="icon-button db-search-clear"
            aria-label={mv.clearSearch}
            title={mv.clearSearch}
            onClick={() => {
              props.onChange('');
              input.current?.focus();
            }}
          >
            <X size={14} aria-hidden />
          </button>
        </>
      )}
    </div>
  );
}
