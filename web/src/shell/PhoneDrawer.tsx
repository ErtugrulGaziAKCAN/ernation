import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { User } from '../api';
import { useT } from '../i18n';
import { useRoute } from '../router';
import { claim, isTopLayer, tabbables } from '../ui/layers';
import { tabWrap } from '../ui/menu-keys';
import { useOverlayHistory } from '../ui/overlay-history';
import { useSwipe } from '../ui/swipe';
import { useIsPhone } from '../ui/viewport';
import { closeDrawer, useDrawerOpen } from './drawer-store';
import { Sidebar } from './Sidebar';
import type { Model } from './tree-model';

// The sidebar on a phone: an off-canvas drawer from the left (≤ 767 px). Open: a dialog layer (data-layer,
// aria-modal) that takes focus (the active page's row, else the first control), keeps Tab inside, closes on
// Escape (only when it is the top layer: a sheet opened from it closes first), on a tap on the scrim, on a
// swipe to the left and on any route change after it mounted (a page pick, Home, a search result); focus goes back to the
// header's ☰ (data-drawer-opener). The page behind it is inert. Closed: inert and hidden (visibility), so Tab,
// screen readers and axe never reach it.

const OPENER = '[data-drawer-opener]';

export function PhoneDrawer(props: { user: User; model: Model; activePageId: string | null }) {
  const m = useT();
  const phone = useIsPhone();
  const open = useDrawerOpen();
  const route = useRoute();
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  useOverlayHistory(open && phone, closeDrawer); // Back closes it
  // A route change closes it; mounting does not. The drawer mounts once the tree has loaded, so a ☰ tapped
  // while the page was still loading opens it then, rather than being undone by the mount.
  const shownRoute = useRef(route);
  useEffect(() => {
    if (shownRoute.current === route) return;
    shownRoute.current = route;
    closeDrawer();
  }, [route]);
  // A window that grew past the phone range has no drawer.
  useEffect(() => {
    if (!phone) closeDrawer();
  }, [phone]);

  // Focus in on open, back to ☰ on close; the page behind is inert while it is open.
  useLayoutEffect(() => {
    const main = document.querySelector<HTMLElement>('.app-body > main');
    if (open && panel) {
      wasOpen.current = true;
      main?.setAttribute('inert', '');
      const active = panel.querySelector<HTMLElement>('.row.active, [aria-current="page"]');
      (active ?? tabbables(panel)[0] ?? panel).focus({ preventScroll: true });
    } else if (wasOpen.current) {
      wasOpen.current = false;
      main?.removeAttribute('inert');
      document.querySelector<HTMLElement>(OPENER)?.focus({ preventScroll: true });
    }
    return () => {
      main?.removeAttribute('inert');
    };
  }, [open, panel]);

  // Escape closes it while it is the top layer; Tab wraps inside it.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      const el = panel;
      if (!el || !isTopLayer(el)) return;
      if (e.key === 'Escape') {
        if (!claim(e)) return;
        e.stopPropagation();
        closeDrawer();
      } else if (e.key === 'Tab' && el.contains(document.activeElement)) {
        const controls = tabbables(el);
        const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
        if (to === null) return;
        e.preventDefault();
        (to < 0 ? el : controls[to]!).focus();
      }
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [open, panel]);

  useSwipe(panel, {
    axis: 'x',
    sign: -1,
    onMove: (d) => {
      if (!panel) return;
      panel.style.transition = 'none';
      panel.style.transform = d > 0 ? `translateX(${-d}px)` : '';
    },
    onEnd: (close) => {
      if (!panel) return;
      panel.style.transition = '';
      panel.style.transform = '';
      if (close) closeDrawer();
    },
  });

  if (!phone) return null;
  return (
    <>
      <div className={`drawer-scrim${open ? ' open' : ''}`} aria-hidden data-layer={open ? '' : undefined} onClick={closeDrawer} />
      <div
        ref={setPanel}
        className={`drawer${open ? ' open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={m.appName}
        data-layer={open ? '' : undefined}
        data-search-over=""
        inert={!open}
        tabIndex={-1}
      >
        <Sidebar user={props.user} model={props.model} activePageId={props.activePageId} variant="drawer" />
      </div>
    </>
  );
}
