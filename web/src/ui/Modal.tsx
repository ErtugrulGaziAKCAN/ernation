import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { inLaterLayer, isTopLayer } from './layers';
import { tabWrap } from './menu-keys';
import './layers.css';
import './modal.css';

// A centred window over a dimmed page (teamspace settings, browse, create;
// `bare`: no title bar, only a close button in the corner, for the settings window).
// Escape and a press on the backdrop close it while it is the topmost layer;
// focus moves into it when it opens, Tab and Shift+Tab wrap inside it (it is
// aria-modal), and focus goes back where it was when it closes.

export function Modal(props: { label: string; onClose: () => void; className?: string; title?: ReactNode; bare?: boolean; children: ReactNode }) {
  const m = useT();
  const { label, onClose, className, title, bare, children } = props;
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, textarea, select, button:not(.modal-close), [tabindex="0"]');
    (first ?? ref.current?.querySelector<HTMLElement>('[role="dialog"]'))?.focus();
    const key = (e: KeyboardEvent) => {
      const layer = ref.current;
      if (!layer || !isTopLayer(layer)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        close.current();
      } else if (e.key === 'Tab') {
        const dialog = layer.querySelector<HTMLElement>('[role="dialog"]')!;
        const controls = focusables(dialog);
        const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
        if (to === null) return;
        e.preventDefault();
        (to < 0 ? dialog : controls[to]!).focus();
      }
    };
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      before?.focus?.();
    };
  }, []); // once per opening

  return createPortal(
    <div
      ref={ref}
      data-layer=""
      className="modal-backdrop"
      tabIndex={-1}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && ref.current && !inLaterLayer(ref.current, e.target)) onClose();
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={`modal ${bare ? 'bare ' : ''}${className ?? ''}`}>
        {bare ? (
          <button type="button" className="icon-button modal-close floating" aria-label={m.teamspace.close} onClick={onClose}>
            <X size={18} />
          </button>
        ) : (
          <header className="modal-head">
            <div className="modal-title">{title ?? label}</div>
            <button type="button" className="icon-button modal-close" aria-label={m.teamspace.close} onClick={onClose}>
              <X size={18} />
            </button>
          </header>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** The controls Tab reaches inside `el`, in order (hidden ones left out). */
function focusables(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((c) => c.offsetParent !== null || c === document.activeElement);
}
