import { useId } from 'react';
import type { BacklinksMode, PageDetail } from '../api';
import { useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { savePage } from './page-state';
import './backlinks.css';

// "⋯ › Sayfayı özelleştir" (`edit`; parity §2.5): how the page shows what sits around its body,
// for everyone. Plan 6 Task 6 brings "Geri bağlantılar" (Genişletilmiş / Açılır pencerede / Kapalı);
// Task 5 adds the comment options beside it. A change writes no `changes` row (as the font) and
// reaches open editors through the room's `meta` message (F39).

const MODES: BacklinksMode[] = ['expanded', 'popover', 'off'];

export function CustomizePage({ detail, onClose }: { detail: PageDetail; onClose: () => void }) {
  const m = useT();
  const id = useId();
  const mode = detail.backlinks?.mode ?? 'popover';
  return (
    <Modal label={m.topbar.customize} onClose={onClose} className="narrow customize-page">
      <div className="modal-body" data-testid="customize-page">
        <label className="customize-row" htmlFor={`${id}-backlinks`}>
          <span className="customize-label">{m.backlinks.title}</span>
          <select
            id={`${id}-backlinks`}
            className="text-input customize-select"
            value={mode}
            data-testid="customize-backlinks"
            onChange={(e) => void savePage(detail.id, { backlinks: e.currentTarget.value as BacklinksMode })}
          >
            {MODES.map((v) => (
              <option key={v} value={v}>
                {m.backlinks.modes[v]}
              </option>
            ))}
          </select>
        </label>
      </div>
    </Modal>
  );
}
