import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { tr } from '../i18n/tr';
import { inLaterLayer, isTopLayer } from './layers';
import './modal.css';

// A centred window over a dimmed page (teamspace settings, browse, create).
// Escape and a press on the backdrop close it while it is the topmost layer;
// focus moves into it when it opens and back where it was when it closes.

export function Modal(props: { label: string; onClose: () => void; className?: string; title?: ReactNode; children: ReactNode }) {
  const { label, onClose, className, title, children } = props;
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, textarea, select, button:not(.modal-close), [tabindex="0"]');
    (first ?? ref.current)?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current && isTopLayer(ref.current)) {
        e.stopPropagation();
        close.current();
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
      <div role="dialog" aria-modal="true" aria-label={label} className={`modal ${className ?? ''}`}>
        <header className="modal-head">
          <div className="modal-title">{title ?? label}</div>
          <button type="button" className="icon-button modal-close" aria-label={tr.teamspace.close} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}
