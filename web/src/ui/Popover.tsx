import { Check, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { claim, inLaterLayer, isTopLayer, tabbables } from './layers';
import { menuMove, tabWrap } from './menu-keys';
import { useOverlayHistory } from './overlay-history';
import { useSwipe } from './swipe';
import { useIsPhone } from './viewport';
import './layers.css';
import './sheet.css';

// A floating panel anchored to an element or a rectangle (menus, pickers).
// Closes on Escape and on a press outside it (only the topmost layer: a menu
// opened from this popover closes first, and pressing in it keeps this open).
// A press on its anchor is not "outside": the anchor's own click toggles it.
// Focus: a menu focuses its checked (else first) item and moves with the
// arrows, Home and End (Enter/Space select, Tab closes); any other popover
// (a dialog: settings, pickers) focuses itself unless a control in it took
// focus, and keeps Tab and Shift+Tab inside it, wrapping (a focus trap, as
// Modal). On close (Escape included), focus goes back to the anchor element
// when it was inside the popover.
// On a phone (≤ 767 px) the same content is a bottom sheet (`sheet`: 'auto', the default; 'full'
// fills the screen; 'none' keeps the anchored popover): the portal holds a layer with a backdrop and
// the panel, and the layer is what focus, Tab, the arrows and Escape work on. The backdrop is inside
// the layer, so a tap on it is not an outside press for the sheet below it (inLaterLayer) and only
// the top sheet closes.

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
  /** On a phone: a bottom sheet ('auto'), a full-screen one ('full') or the anchored popover ('none'). */
  sheet?: 'auto' | 'full' | 'none';
  children: ReactNode;
}) {
  const { anchor, onClose, placement = 'bottom-start', width, role = 'dialog', label, className, sheet = 'auto', children } = props;
  const m = useT();
  const phone = useIsPhone() && sheet !== 'none';
  useOverlayHistory(phone, onClose); // a sheet: Back closes it
  const ref = useRef<HTMLDivElement>(null);
  const [head, setHead] = useState<HTMLElement | null>(null);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  useSwipe(head, {
    axis: 'y',
    sign: 1,
    onMove: (d) => {
      if (panel) panel.style.transform = d > 0 ? `translateY(${d}px)` : '';
    },
    onEnd: (close) => {
      if (panel) panel.style.transform = '';
      if (close) onClose();
    },
  });
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Placed again whenever its size changes: a list that loads after opening (Çöp kutusu) must not
  // grow past the bottom of the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || phone) return;
    const place = () => {
      const r = rectOf(anchor);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let left = placement === 'bottom-end' ? r.right - w : placement === 'right-start' ? r.right + 4 : r.left;
      let top = placement === 'right-start' ? r.top : r.bottom + 4;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      if (top + h > window.innerHeight - 8) top = Math.max(8, (placement === 'right-start' ? window.innerHeight : r.top) - h - 4);
      setPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(place);
    watch.observe(el);
    return () => watch.disconnect();
  }, [anchor, placement, phone]);

  // Focus in on open, back to the anchor on close (layout effects: the popover is still in the page at cleanup).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!el.contains(document.activeElement)) {
      const items = menuItems(el);
      const target = role === 'menu' ? (items.find((i) => i.getAttribute('aria-checked') === 'true') ?? items[0]) : undefined;
      (target ?? el).focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      const focusWasHere = !active || active === document.body || el.contains(active);
      if (focusWasHere && anchor instanceof HTMLElement && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
    // Once per opening.
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keys of a layer opened from this one bubble here through React's tree: they are that layer's.
    if (!ref.current || !ref.current.contains(e.target as Node)) return;
    if (role !== 'menu') {
      if (e.key !== 'Tab' || e.defaultPrevented) return;
      const controls = tabbables(ref.current);
      const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
      if (to === null) return;
      e.preventDefault();
      (to < 0 ? ref.current : controls[to]!).focus();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      onClose();
      return;
    }
    const items = menuItems(ref.current);
    const next = menuMove(e.key, items.indexOf(document.activeElement as HTMLElement), items.length);
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus();
  };

  useLayoutEffect(() => {
    const down = (e: PointerEvent) => {
      const el = ref.current;
      if (!el || el.contains(e.target as Node) || inLaterLayer(el, e.target)) return;
      if (anchor instanceof HTMLElement && anchor.contains(e.target as Node)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current && isTopLayer(ref.current) && claim(e)) {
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
  }, [onClose, anchor]);

  if (phone) {
    return createPortal(
      <div ref={ref} data-layer="" tabIndex={-1} onKeyDown={onKeyDown} className="sheet-layer">
        <div className="sheet-backdrop" aria-hidden onClick={onClose} />
        <div ref={setPanel} className={`popover sheet${sheet === 'full' ? ' full' : ''} ${className ?? ''}`}>
          <div ref={setHead} className="sheet-head">
            <span className="sheet-grab" aria-hidden />
            <span className="sheet-title">{label}</span>
            <button type="button" className="icon-button sheet-close" aria-label={m.phone.close} onClick={onClose}>
              <X size={18} />
            </button>
          </div>
          <div role={role} aria-label={label} className="sheet-body">
            {children}
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={ref}
      data-layer=""
      role={role}
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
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

/** The enabled menu items of a menu, in order. */
function menuItems(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter((i) => !(i as HTMLButtonElement).disabled);
}

export const MenuDivider = () => <div className="menu-divider" role="separator" />;
