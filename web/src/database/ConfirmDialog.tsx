import { useState, type ReactNode } from 'react';
import { errorText, useT } from '../i18n';
import { Modal } from '../ui/Modal';

// The database menus' confirm window (Plan 4 Task 11): a property's delete or type change, an
// option's delete. The question, optional fields, "Vazgeç" and the action; the action's refusal
// stays in the window in the user's words, and nothing closes until the action answered.

export function ConfirmDialog(props: {
  label: string;
  text: string;
  action: string;
  danger?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  onCancel(): void;
  onConfirm(): Promise<void>;
}) {
  const m = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal label={props.label} onClose={() => !busy && props.onCancel()} className="narrow">
      <div className="modal-body" data-testid="property-confirm">
        <p className="modal-text">{props.text}</p>
        {props.children}
        {error && (
          <p className="form-error db-menu-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={props.onCancel}>
            {m.database.menu.cancel}
          </button>
          <button
            type="button"
            className={`primary-button${props.danger ? ' db-danger' : ''}`}
            disabled={busy || props.disabled}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await props.onConfirm();
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {props.action}
          </button>
        </div>
      </div>
    </Modal>
  );
}
