import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

// The checks the sweep runs on every screen in every matrix cell (besides the
// console and ≥ 400 watch in sweep.spec.ts):
// - text: a text box wider than its box (scrollWidth > clientWidth + 1)
//   without `text-overflow: ellipsis`, text cut vertically by its own
//   `overflow: hidden`, and text cut by an ancestor with overflow hidden/clip.
//   An ellipsis is intentional only where the screen allows it (`allowEllipsis`
//   selectors, screens.ts); those are listed as notes, any other one fails.
// - overlap: two interactive elements whose boxes intersect where one covers
//   the other at its centre (or by more than 30 % of the smaller one). A card's
//   own row menu button ("⋯", `data-row-more`) over its card is by design.
// - reachable: every visible, enabled button / link / control is the topmost
//   element at its centre (elementFromPoint), unless an overlay opened after it
//   (a popover or a modal: [data-layer]) covers it on purpose. A control its own
//   scroller has moved under a sticky part of that scroller (a table's frozen
//   columns, Plan 5 Task 5) is scrolled out of view, as one scrolled past an edge.
// - axe: @axe-core/playwright with the rules in AXE_RULES; zero violations.

/**
 * `open`: the screen could not be reached (its steps in screens.ts failed), or the
 * checks measured nothing on it (no text, no controls: a blank page is no pass).
 * `theme`: the page is not in the cell's theme.
 */
export type CheckName = 'open' | 'theme' | 'console' | 'http' | 'text' | 'overlap' | 'reachable' | 'axe';
export const CHECKS: CheckName[] = ['open', 'theme', 'console', 'http', 'text', 'overlap', 'reachable', 'axe'];

/**
 * The page's theme as it renders: <html data-theme> where the app sets it, and the
 * body background's lightness everywhere (the server-rendered consent page has no
 * data-theme; it follows prefers-color-scheme).
 */
export async function themeFindings(page: Page, want: 'light' | 'dark'): Promise<Finding[]> {
  const { attr, bg, luminance } = await page.evaluate(() => {
    const bg = getComputedStyle(document.body).backgroundColor;
    const [r, g, b] = (bg.match(/[\d.]+/g) ?? ['0', '0', '0']).map(Number).map((c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return { attr: document.documentElement.dataset.theme ?? null, bg, luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b };
  });
  const out: Finding[] = [];
  if (attr !== null && attr !== want) out.push({ check: 'theme', detail: `<html data-theme="${attr}"> in a ${want} cell` });
  const dark = luminance < 0.2;
  const transparent = /rgba\(.*,\s*0\)$/.test(bg);
  if (transparent || dark !== (want === 'dark')) out.push({ check: 'theme', detail: `body background ${bg} in a ${want} cell` });
  return out;
}
export type Finding = { check: CheckName; detail: string };

/**
 * The open check's detail of a screen that threw: the error's first line, plus the line that says why
 * when Playwright puts it further down ("Error: strict mode violation: …" under "expect(locator)…
 * failed"), so the summary names an ambiguous locator instead of reading like a text mismatch.
 */
export function openFailureDetail(message: string): string {
  const lines = message.replace(/\u001b\[[0-9;]*m/g, '').split('\n');
  const why = lines.slice(1).find((l) => l.startsWith('Error: '));
  return why ? `${lines[0]}: ${why.slice('Error: '.length)}` : lines[0]!;
}
export type Note = { target: string; text: string };

/**
 * Colour contrast and the basic structure rules. Nothing is excluded: every
 * rule here runs on the whole page. `duplicate-id` is deprecated in axe 4.x but
 * still runs when named; `duplicate-id-aria` is its maintained part.
 */
export const AXE_RULES = [
  'color-contrast',
  'button-name',
  'link-name',
  'label',
  'input-button-name',
  'select-name',
  'image-alt',
  'svg-img-alt',
  'role-img-alt',
  'list',
  'listitem',
  'definition-list',
  'dlitem',
  'duplicate-id',
  'duplicate-id-aria',
  'aria-allowed-attr',
  'aria-allowed-role',
  'aria-command-name',
  'aria-conditional-attr',
  'aria-deprecated-role',
  'aria-dialog-name',
  'aria-hidden-body',
  'aria-hidden-focus',
  'aria-input-field-name',
  'aria-meter-name',
  'aria-progressbar-name',
  'aria-prohibited-attr',
  'aria-required-attr',
  'aria-required-children',
  'aria-required-parent',
  'aria-roles',
  'aria-tab-name',
  'aria-toggle-field-name',
  'aria-tooltip-name',
  'aria-treeitem-name',
  'aria-valid-attr',
  'aria-valid-attr-value',
  'nested-interactive',
  'form-field-multiple-labels',
  'tabindex',
  'html-has-lang',
  'html-lang-valid',
  'valid-lang',
  'document-title',
];

export async function axeFindings(page: Page): Promise<Finding[]> {
  const { violations } = await new AxeBuilder({ page }).withRules(AXE_RULES).analyze();
  return violations.flatMap((v) =>
    v.nodes.map((n) => ({
      check: 'axe' as const,
      detail: `${v.id}: ${n.target.join(' ')} — ${(n.failureSummary ?? v.help).replace(/\s+/g, ' ').trim()}`,
    })),
  );
}

/** Text, overlap and reachability, measured in the page. */
export async function domFindings(
  page: Page,
  allowEllipsis: string[],
): Promise<{ findings: Finding[]; ellipsis: Note[]; counted: { text: number; interactive: number; offscreen: number; underOverlay: number } }> {
  return page.evaluate((allowEllipsis) => {
    const findings: { check: 'text' | 'overlap' | 'reachable'; detail: string }[] = [];
    const ellipsis: { target: string; text: string }[] = [];
    const counted = { text: 0, interactive: 0, offscreen: 0, underOverlay: 0 };
    const TOL = 1;

    const describe = (el: Element): string => {
      const parts: string[] = [];
      let e: Element | null = el;
      for (let i = 0; e && i < 3; i++, e = e.parentElement) {
        const h = e as HTMLElement;
        let s = e.tagName.toLowerCase();
        if (h.dataset?.testid) s += `[data-testid=${h.dataset.testid}]`;
        else if (e.classList.length) s += `.${[...e.classList].slice(0, 2).join('.')}`;
        parts.unshift(s);
      }
      const label = el.getAttribute('aria-label') || (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
      return `${parts.join(' > ')}${label ? ` "${label}"` : ''}`;
    };
    const style = (el: Element) => getComputedStyle(el);
    const shown = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      if (style(el).visibility !== 'visible') return false;
      for (let e: Element | null = el; e; e = e.parentElement) if (Number(style(e).opacity) === 0) return false;
      return true;
    };
    const clips = (v: string) => v === 'hidden' || v === 'clip';
    const docScrollsX = document.documentElement.scrollWidth > innerWidth + TOL;
    const docScrollsY = document.documentElement.scrollHeight > innerHeight + TOL;
    const scrolls = (v: string) => v === 'auto' || v === 'scroll';

    // ---- text ----
    const hosts = new Set<HTMLElement>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent?.trim()) continue;
      let host = n.parentElement;
      if (!host || host.closest('script, style, noscript, template, option, select, textarea, svg')) continue;
      while (host && ['inline', 'contents'].includes(style(host).display)) host = host.parentElement;
      if (host) hosts.add(host);
    }
    const textRect = (host: HTMLElement) => {
      const range = document.createRange();
      range.selectNodeContents(host);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) return null;
      return {
        left: Math.min(...rects.map((r) => r.left)),
        right: Math.max(...rects.map((r) => r.right)),
        top: Math.min(...rects.map((r) => r.top)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
      };
    };
    for (const host of hosts) {
      if (!shown(host)) continue;
      counted.text++;
      const cs = style(host);
      const box = host.getBoundingClientRect();
      const text = (host.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const t = textRect(host);
      let reported = false;
      const cut = (how: string) => {
        if (allowEllipsis.some((sel) => host.matches(sel))) ellipsis.push({ target: describe(host), text });
        else {
          findings.push({ check: 'text', detail: `${how} where no ellipsis is allowed: ${describe(host)}` });
          reported = true;
        }
      };
      if (host.scrollWidth > host.clientWidth + TOL && t && (t.right > box.right + TOL || t.left < box.left - TOL)) {
        if (cs.textOverflow === 'ellipsis' && clips(cs.overflowX)) cut('cut with an ellipsis');
        else if (!scrolls(cs.overflowX)) {
          findings.push({ check: 'text', detail: `overflows its box by ${Math.round(host.scrollWidth - host.clientWidth)} px: ${describe(host)}` });
          reported = true;
        }
      }
      if (!reported && clips(cs.overflowY) && host.scrollHeight > host.clientHeight + TOL && t && t.bottom > box.bottom + TOL) {
        if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') cut('clamped to lines');
        else {
          findings.push({ check: 'text', detail: `cut at the bottom by its own overflow: ${describe(host)}` });
          reported = true;
        }
      }
      if (reported || !t) continue;
      // Ancestors that clip; an ellipsis box must itself fit. A scroll container ends the walk on its axis.
      const own = cs.textOverflow === 'ellipsis' && clips(cs.overflowX) ? box : t;
      let x = true;
      let y = true;
      for (let a = host.parentElement; a && (x || y) && a !== document.documentElement; a = a.parentElement) {
        const as = style(a);
        const r = a.getBoundingClientRect();
        const bl = parseFloat(as.borderLeftWidth);
        const bt = parseFloat(as.borderTopWidth);
        const inner = { left: r.left + bl, right: r.left + bl + a.clientWidth, top: r.top + bt, bottom: r.top + bt + a.clientHeight };
        if (x && clips(as.overflowX) && (own.right > inner.right + TOL || own.left < inner.left - TOL)) {
          findings.push({ check: 'text', detail: `cut at the side by ${describe(a)}: ${describe(host)}` });
          break;
        }
        if (y && clips(as.overflowY) && (own.bottom > inner.bottom + TOL || own.top < inner.top - TOL)) {
          findings.push({ check: 'text', detail: `cut at the top/bottom by ${describe(a)}: ${describe(host)}` });
          break;
        }
        if (scrolls(as.overflowX)) x = false;
        if (scrolls(as.overflowY)) y = false;
        if (a === document.body && ((x && (own.right > innerWidth + TOL || own.left < -TOL) && !docScrollsX) || (y && (own.bottom > innerHeight + TOL || own.top < -TOL) && !docScrollsY))) {
          // Nothing scrolls it into view: a fixed panel or popover running past the window edge.
          findings.push({ check: 'text', detail: `runs past the edge of the window: ${describe(host)}` });
        }
      }
    }
    // Panels that do not scroll with the page (popovers, menus, windows, toasts) must fit in the window.
    const panels = [...document.querySelectorAll('body *')].filter((el) => style(el).position === 'fixed' || el.matches('[data-layer] [role="dialog"]'));
    for (const el of panels) {
      if (!shown(el)) continue;
      const r = el.getBoundingClientRect();
      const past = [
        r.bottom > innerHeight + TOL && `bottom by ${Math.round(r.bottom - innerHeight)} px`,
        r.right > innerWidth + TOL && `right by ${Math.round(r.right - innerWidth)} px`,
        r.top < -TOL && `top by ${Math.round(-r.top)} px`,
        r.left < -TOL && `left by ${Math.round(-r.left)} px`,
      ].filter(Boolean);
      if (past.length) findings.push({ check: 'text', detail: `${describe(el)} runs past the window (${past.join(', ')})` });
    }
    if (document.documentElement.scrollWidth > innerWidth + TOL) {
      findings.push({ check: 'text', detail: `the page scrolls sideways (${document.documentElement.scrollWidth} px wide at ${innerWidth} px)` });
    }

    // ---- interactive elements ----
    const INTERACTIVE = [
      'button', 'a[href]', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="menuitemradio"]', '[role="menuitemcheckbox"]',
      '[role="option"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]', '[role="treeitem"]',
      '[tabindex]:not([tabindex="-1"])', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    ].join(', ');
    const enabled = (el: Element) => !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true' && style(el).pointerEvents !== 'none';
    const controls = [...document.querySelectorAll(INTERACTIVE)].filter((el) => shown(el) && enabled(el));
    const layerOf = (el: Element) => el.closest('[data-layer]');
    /** True when layer `b` opened after layer `a` (no layer = the page itself, under every layer). */
    const later = (a: Element | null, b: Element | null) => !!b && b !== a && (!a || !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
    /**
     * The visible part of `el`: its box cut by every clipping or scrolling ancestor and the window;
     * and what hides its centre, if anything: the first of those (inside out) the centre falls
     * outside of. A scroll container (or the page, when it scrolls) can bring it back; a plain
     * clip or the edge of a window that does not scroll cannot.
     */
    const visibleRect = (el: Element, r: DOMRect) => {
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      let { left, right, top, bottom } = r;
      let hidden: 'no' | 'scrolled' | 'cut' = 'no';
      for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const as = style(a);
        if (as.overflowX === 'visible' && as.overflowY === 'visible') continue;
        const ar = a.getBoundingClientRect();
        left = Math.max(left, ar.left);
        right = Math.min(right, ar.right);
        top = Math.max(top, ar.top);
        bottom = Math.min(bottom, ar.bottom);
        if (hidden === 'no' && (cx < ar.left || cx > ar.right || cy < ar.top || cy > ar.bottom)) {
          const outX = cx < ar.left || cx > ar.right;
          const outY = cy < ar.top || cy > ar.bottom;
          hidden = (!outX || scrolls(as.overflowX)) && (!outY || scrolls(as.overflowY)) ? 'scrolled' : 'cut';
        }
      }
      if (hidden === 'no') {
        const outX = cx < 0 || cx > innerWidth;
        const outY = cy < 0 || cy > innerHeight;
        if (outX || outY) hidden = (!outX || docScrollsX) && (!outY || docScrollsY) ? 'scrolled' : 'cut';
      }
      left = Math.max(left, 0);
      top = Math.max(top, 0);
      right = Math.min(right, innerWidth);
      bottom = Math.min(bottom, innerHeight);
      return { left, right, top, bottom, cx, cy, hidden };
    };
    /**
     * The boxes of a control: one, or one per line for an inline element broken over lines (a
     * wrapped link). Its bounding box would span both lines, with a centre that is not on it.
     */
    const boxesOf = (el: Element): DOMRect[] => {
      const lines = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      return style(el).display === 'inline' && lines.length > 1 ? lines : [el.getBoundingClientRect()];
    };
    /** The sticky part `el` sits in (itself or an ancestor with position: sticky), and the scroller it sticks in. */
    const stickyOf = (el: Element): { part: Element; scroller: Element } | null => {
      for (let a: Element | null = el; a && a !== document.documentElement; a = a.parentElement) {
        if (style(a).position !== 'sticky') continue;
        for (let p = a.parentElement; p && p !== document.documentElement; p = p.parentElement) {
          const ps = style(p);
          if (scrolls(ps.overflowX) || scrolls(ps.overflowY)) return { part: a, scroller: p };
        }
        return null;
      }
      return null;
    };
    /** `el` scrolled under a sticky part of its own scroller (`over` is in that part, `el` is not). */
    const scrolledUnder = (el: Element, over: Element) => {
      const s = stickyOf(over);
      return !!s && !s.part.contains(el) && s.scroller.contains(el) && stickyOf(el)?.part !== s.part;
    };
    /** `menu` is the "⋯" of the card `card` belongs to (both in one card item, P5-R83 I3). */
    const ownMenu = (menu: Element, card: Element) => menu.hasAttribute('data-row-more') && !!menu.parentElement && menu.parentElement.contains(card);
    const rects = new Map(controls.map((el) => [el, boxesOf(el).map((r) => visibleRect(el, r))] as const));
    const reportedPairs = new Set<string>();
    const pairKey = (a: Element, b: Element) => [describe(a), describe(b)].sort().join(' | ');

    /** True when one of the boxes' centres is the control itself (or its label) at the top. */
    const onTop = (el: Element, box: { cx: number; cy: number }) => {
      const hit = document.elementFromPoint(box.cx, box.cy);
      if (!hit || hit === el || el.contains(hit)) return true;
      const labels = (el as HTMLInputElement).labels;
      return !!labels && [...labels].some((l) => l.contains(hit));
    };
    for (const el of controls) {
      counted.interactive++;
      const boxes = rects.get(el)!;
      const shownBoxes = boxes.filter((b) => b.hidden === 'no');
      // Scrolled out of view is fine; cut off with nothing to scroll is not.
      if (shownBoxes.length === 0) {
        if (boxes.some((b) => b.hidden === 'scrolled')) counted.offscreen++;
        else findings.push({ check: 'reachable', detail: `${describe(el)} is outside the window or cut off by an overflow, and nothing scrolls to it` });
        continue;
      }
      // Reachable when the centre of any of its lines is the control (each line is checked).
      if (shownBoxes.some((b) => onTop(el, b))) continue;
      const { cx, cy } = shownBoxes[0]!;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || hit === el || el.contains(hit)) continue;
      const labels = (el as HTMLInputElement).labels;
      if (labels && [...labels].some((l) => l.contains(hit))) continue;
      if (later(layerOf(el), layerOf(hit))) {
        counted.underOverlay++;
        continue;
      }
      if (scrolledUnder(el, hit)) {
        counted.offscreen++;
        continue;
      }
      const other = hit.closest(INTERACTIVE);
      if (other && !other.contains(el)) {
        const key = pairKey(el, other);
        if (!reportedPairs.has(key)) {
          reportedPairs.add(key);
          findings.push({ check: 'overlap', detail: `${describe(other)} covers ${describe(el)} at its centre` });
        }
      } else {
        findings.push({ check: 'reachable', detail: `${describe(el)} is under ${describe(hit)} at its centre` });
      }
    }
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i]!;
        const b = controls[j]!;
        if (a.contains(b) || b.contains(a) || layerOf(a) !== layerOf(b)) continue;
        // A card's own "⋯" (a row's menu, drawn on hover or focus) sits over its card on purpose,
        // as in Notion; it must still be on top (the reachable check), and over no other control.
        if (ownMenu(a, b) || ownMenu(b, a)) continue;
        // A control scrolled under a frozen part of its scroller is out of view there, not on top of it.
        if (scrolledUnder(a, b) || scrolledUnder(b, a)) continue;
        // The visible parts only: a row scrolled under the sidebar's top part is not on top of it.
        // Line by line for controls broken over lines.
        type Box = ReturnType<typeof visibleRect>;
        const area = (r: Box) => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
        let w = 0;
        let h = 0;
        for (const ra of rects.get(a)!) {
          for (const rb of rects.get(b)!) {
            const bw = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
            const bh = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
            if (bw <= 2 || bh <= 2 || bw * bh <= 0.3 * Math.min(area(ra), area(rb))) continue;
            if (bw * bh > w * h) [w, h] = [bw, bh];
          }
        }
        if (w <= 2 || h <= 2) continue;
        const key = pairKey(a, b);
        if (reportedPairs.has(key)) continue;
        reportedPairs.add(key);
        findings.push({ check: 'overlap', detail: `${describe(a)} and ${describe(b)} overlap (${Math.round(w)}×${Math.round(h)} px)` });
      }
    }
    return { findings, ellipsis, counted };
  }, allowEllipsis);
}
