import { useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { useLeaveRequest } from './leave-guard';

// The leave guard's question (F2): stay on the page, or leave it (its edits keep waiting on this
// device and are sent when the connection is back). Escape and the backdrop stay.

export function LeaveConfirm() {
  const m = useT();
  const request = useLeaveRequest();
  if (!request) return null;
  return (
    <Modal label={m.unsynced.title} onClose={() => request.resolve(false)} className="narrow">
      <div className="modal-body" data-testid="leave-confirm">
        <p className="modal-text">{m.unsynced.text}</p>
        <div className="modal-actions">
          <button type="button" className="secondary-button" onClick={() => request.resolve(false)}>
            {m.unsynced.stay}
          </button>
          <button type="button" className="primary-button" onClick={() => request.resolve(true)}>
            {m.unsynced.leave}
          </button>
        </div>
      </div>
    </Modal>
  );
}
