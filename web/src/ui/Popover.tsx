import { Check } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { inLaterLayer, isTopLayer } from './layers';

// A floating panel anchored to an element or a rectangle (menus, pickers).
// Closes on Escape and on a press outside it (only the topmost layer: a menu
// opened from this popover closes first, and pressing in it keeps this open).

export type Anchor = HTMLElement | DOMRect | { x: number; y: number };
type Placement = 'bottom-start' | 'bottom-end' | 'right-start';

function rectOf(a: Anchor): DOMRect {
  if (a instanceof HTMLElement) return a.getBoundingClientRect();
  if (a instanceof DOMRect) return a;
  return new DOMRect(a.x, a.y, 0, 0);
}

export function Popover(props: {
  anchor: Anchor;
  onClose: () => void;
  placement?: Placement;
  width?: number;
  role?: string;
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const { anchor, onClose, placement = 'bottom-start', width, role = 'dialog', label, className, children } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = rectOf(anchor);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = placement === 'bottom-end' ? r.right - w : placement === 'right-start' ? r.right + 4 : r.left;
    let top = placement === 'right-start' ? r.top : r.bottom + 4;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    if (top + h > window.innerHeight - 8) top = Math.max(8, (placement === 'right-start' ? window.innerHeight : r.top) - h - 4);
    setPos({ left, top });
  }, [anchor, placement]);

  useLayoutEffect(() => {
    const down = (e: PointerEvent) => {
      const el = ref.current;
      if (el && !el.contains(e.target as Node) && !inLaterLayer(el, e.target)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current && isTopLayer(ref.current)) {
        e.stopPropagation();
        onClose();
      }
    };
    // Registered on the next tick so the press that opened the popover does not close it.
    const t = setTimeout(() => document.addEventListener('pointerdown', down, true));
    document.addEventListener('keydown', key, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      data-layer=""
      role={role}
      aria-label={label}
      className={`popover ${className ?? ''}`}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function MenuItem(props: {
  icon?: ReactNode;
  label: string;
  onSelect: () => void;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  kind?: 'item' | 'checkbox' | 'radio';
}) {
  const { icon, label, onSelect, hint, danger, disabled, checked, kind = 'item' } = props;
  const role = kind === 'checkbox' ? 'menuitemcheckbox' : kind === 'radio' ? 'menuitemradio' : 'menuitem';
  return (
    <button
      type="button"
      role={role}
      aria-checked={kind === 'item' ? undefined : !!checked}
      className={`menu-item${danger ? ' danger' : ''}`}
      disabled={disabled}
      onClick={onSelect}
    >
      <span className="menu-icon">{icon}</span>
      <span className="menu-label">{label}</span>
      {hint && <span className="menu-hint">{hint}</span>}
      {kind !== 'item' && <span className="menu-check">{checked && <Check size={16} />}</span>}
    </button>
  );
}

export const MenuDivider = () => <div className="menu-divider" role="separator" />;
