import { Copy } from 'lucide-react';
import { useId } from 'react';
import { useT } from '../i18n';
import { toast } from '../ui/toast';

// A read-only value (an invite link, a new access token) with a copy button.

export function CopyField(props: { label: string; value: string; copyLabel: string; copied: string; note?: string; testId?: string }) {
  const m = useT();
  const { label, value, copyLabel, copied, note, testId } = props;
  const id = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast(copied);
    } catch {
      // Never put the value (an invite link, an access token) in a toast: select it for a manual copy.
      document.getElementById(id)?.focus();
      toast(m.settings.copyFailed);
    }
  };
  return (
    <div className="settings-copy" data-testid={testId}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <div className="settings-copy-row">
        <input id={id} className="text-input settings-copy-input" readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className="secondary-button small" onClick={() => void copy()}>
          <Copy size={14} />
          {copyLabel}
        </button>
      </div>
      {note && <p className="settings-row-hint">{note}</p>}
    </div>
  );
}
