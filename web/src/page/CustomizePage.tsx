import { useId } from 'react';
import type { BacklinksMode, CommentsInline, CommentsTop, PageDetail } from '../api';
import { useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { savePage } from './page-state';
import './backlinks.css';

// "⋯ › Sayfayı özelleştir" (`edit`; parity §2.5): how the page shows what sits around its body,
// for everyone. Plan 6 Task 5 brings the comment options: "Sayfa tartışmaları" (Göster / Kapalı: the
// page threads under the title; the panel lists them either way) and "Satır içi yorumlar" (Metnin
// yanında / Yalnız simge: threads beside the text, or a count bubble per block); Task 6 "Geri
// bağlantılar" (Genişletilmiş / Açılır pencerede / Kapalı). A change writes no `changes` row (as the
// font) and reaches open editors through the room's `meta` message (F39).

const TOP: CommentsTop[] = ['show', 'off'];
const INLINE: CommentsInline[] = ['margin', 'minimal'];
const MODES: BacklinksMode[] = ['expanded', 'popover', 'off'];

export function CustomizePage({ detail, onClose }: { detail: PageDetail; onClose: () => void }) {
  const m = useT();
  const mc = m.customize;
  const id = useId();
  const top = detail.comments_top ?? 'show';
  const inline = detail.comments_inline ?? 'margin';
  const mode = detail.backlinks?.mode ?? 'popover';
  return (
    <Modal label={m.topbar.customize} onClose={onClose} className="narrow customize-page">
      <div className="modal-body" data-testid="customize-page">
        <label className="customize-row" htmlFor={`${id}-comments-top`}>
          <span className="customize-label">{mc.discussions}</span>
          <select
            id={`${id}-comments-top`}
            className="text-input customize-select"
            value={top}
            data-testid="customize-comments-top"
            onChange={(e) => void savePage(detail.id, { comments_top: e.currentTarget.value as CommentsTop })}
          >
            {TOP.map((v) => (
              <option key={v} value={v}>
                {v === 'show' ? mc.show : mc.off}
              </option>
            ))}
          </select>
        </label>
        <label className="customize-row" htmlFor={`${id}-comments-inline`}>
          <span className="customize-label">{mc.inline}</span>
          <select
            id={`${id}-comments-inline`}
            className="text-input customize-select"
            value={inline}
            data-testid="customize-comments-inline"
            onChange={(e) => void savePage(detail.id, { comments_inline: e.currentTarget.value as CommentsInline })}
          >
            {INLINE.map((v) => (
              <option key={v} value={v}>
                {v === 'margin' ? mc.margin : mc.minimal}
              </option>
            ))}
          </select>
        </label>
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
