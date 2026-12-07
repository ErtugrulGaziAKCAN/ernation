# ErNation Mobile Web Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Target path: `docs/superpowers/plans/2026-12-07-ernation-mobile-web.md`. Branch `mobile-1` (worktree `ernation-mobile`). Four phases, **one PR per phase**, each merged after CI is green; a phase starts from `main` after the previous one merged.

**Goal:** ErNation in a phone browser (≤ 767 px wide) feels like a native app: an off-canvas sidebar drawer, a compact sticky header, readable pages, comments and every menu as sheets, touch editing with a toolbar above the on-screen keyboard, phone-shaped database views, and an installable home-screen app. Desktop browsers ≥ 768 px and the Electron app look and behave exactly as today.

## Architecture

**One breakpoint, one source of truth.** `web/src/ui/viewport.ts` owns the media queries:

```ts
export const PHONE_MAX_PX = 767;
export const PHONE_QUERY = '(max-width: 767px)';           // layout: drawer, header, sheets
export const TOUCH_QUERY = '(hover: none) and (pointer: coarse)'; // affordances: reveal hover-only controls
export function matches(query: string): boolean;             // false without matchMedia (jsdom, SSR)
export function useMedia(query: string): boolean;            // useSyncExternalStore over matchMedia 'change'
export const useIsPhone = () => useMedia(PHONE_QUERY);
export const useIsTouch = () => useMedia(TOUCH_QUERY);
export const isPhone = () => matches(PHONE_QUERY);           // for non-React code (Popover placement, peek mode)
```

CSS cannot read a variable inside `@media`, so every phone rule is written with the literal `@media (max-width: 767px)` and every touch rule with `@media (hover: none) and (pointer: coarse)`. `web/test/phone-breakpoint.test.ts` scans every `web/src/**/*.css` file and fails on any other phone-range `max-width` query outside a small allow-list of the existing 600/720/900 rules, and fails if the TS constants and the CSS literal drift. Each CSS file keeps its phone rules in one section at its end (`/* ---------- Phone (≤ 767 px) ---------- */`), so the cascade puts them after the 600/900 rules they refine.

**Layout swaps happen in React only where structure changes** (drawer instead of docked sidebar, phone header instead of topbar + tabs, sheets instead of anchored popovers, peek as a full-screen layer, calendar agenda). Everything else is CSS: phone token overrides in `theme.css` (`@media (max-width: 767px) { :root { … } }`, placed after the dark block so `contrast-lib.ts`'s `block(':root')` still reads the first block) plus per-file phone sections.

**Desktop and Electron stay unchanged.** Electron's `BrowserWindow` has `minWidth: 900` (`desktop/src/main.js`), so it never matches `PHONE_QUERY`; a test pins `minWidth > PHONE_MAX_PX`. On a mouse or trackpad `TOUCH_QUERY` is false. Global additions that also reach desktop are inert there by construction: `100dvh` equals `100vh`, `env(safe-area-inset-*)` is 0, `viewport-fit=cover` and the manifest are ignored by Electron. No `desktop/` file changes. The existing desktop e2e projects and the desktop sweep cells are the regression proof.

**Overlays reuse the layer system** (`web/src/ui/layers.ts`: `data-layer`, `claim`, `isTopLayer`, `inLaterLayer`, `tabbables`; `menu-keys.ts` `tabWrap`, `menuMove`). `Popover` gains a phone branch that renders the same content as a bottom sheet, so all 55 popover call sites (menus, pickers, share, trash, inbox, filters…) become sheets with no per-site change; `Modal` becomes full-screen by CSS; BlockNote's floating UI (`FLOATING_LAYER` / `SUGGESTION_LAYER` in `editor/SlashMenu.tsx`) is docked above the keyboard by CSS keyed on a new `data-float` attribute. No new dependency anywhere in this plan.

**Keyboard.** `index.html` already sets `interactive-widget=resizes-content` (Chrome Android shrinks the layout viewport). iOS Safari ignores it, so `web/src/ui/visual-viewport.ts` publishes `--kb-inset` (keyboard height) and `--vv-height` on `<html>` from `window.visualViewport`; fixed bottom UI (keyboard bar, sheets, docked menus) sits at `bottom: var(--kb-inset)`.

## Global Constraints (from AGENTS.md, verbatim values)

- Every UI string exists in both `web/src/i18n/tr.ts` (which sets the shape) and `web/src/i18n/en.ts`; `web/test/i18n.test.ts` checks the shapes match. New keys of this plan go in a new top-level group `phone` unless a task names another group.
- Colours, sizes and spacing come from CSS variables in `web/src/theme.css`; never hard-code a colour in a component. Text must pass WCAG 2.1 AA in light and dark (`web/test/contrast.test.ts`; add new foreground/background pairs to `web/test/contrast-lib.ts`). Thresholds: text 4.5; large text and placeholders 3; UI parts 3.
- The look follows Notion, but never Notion's name, logo, icons or code. Icons are Lucide; fonts are openly licensed.
- Dependencies: exact versions only (no `^`/`~`), each version at least 14 days old when added (`npm view <pkg> time`). This plan adds none.
- Before every commit: `npm test`, `npm run typecheck`, `npm run build -w web` and `npm run e2e` must pass. The e2e run fails on any console error or any HTTP answer ≥ 400 that a spec did not list as expected (`createWatch` in `e2e/helpers.ts`); add a narrow allow-list entry only for an answer the test provokes on purpose. Run `npm run sweep` for UI changes and add new screens to `e2e/sweep/screens.ts`.
- Work test-first: write the failing test, run it and see it fail for the right reason, then implement.
- Public repository: no secret, password, token, personal data or real email in code, tests, fixtures, docs or commits; test values are obviously fake (`*.test`).
- A new e2e project depends on `signup` so it is sharded, not chained.
- Rooms refuse editors older than the page schema; **raise `EDITOR_SCHEMA_VERSION` only if the editor schema gains or changes a node or mark** — nothing in this plan does (UI only); `web/test/editor-schema.test.ts` must stay green unchanged.
- Commits: conventional, short, imperative, ending with the session's co-author line; never commit `web/dist`, `.wrangler`, `e2e/.state`, `e2e/.results`, `e2e/.sweep` or `.dev.vars`.
- CI checks `test`, `e2e`, `sweep`, `secrets` are required on `main`.

## Review Focus

1. **iOS Safari keyboard.** `visualViewport` resize/scroll while typing, the page scrolled under a fixed bar, the caret hidden behind the keyboard bar, `offsetTop > 0` after iOS scrolls the layout. Expected: the bar touches the keyboard top, the caret line stays visible, nothing jumps when the keyboard closes. → Task 2.2 unit `kbInset uses innerHeight − height − offsetTop and never goes below 0`; e2e `the keyboard bar follows a simulated visualViewport`; Task 4.4 real-device smoke.
2. **Electron and desktop unchanged.** Expected: no phone rule applies at ≥ 768 px or in Electron. → Task 1.1 `Electron minWidth stays above PHONE_MAX_PX`, `phone rules use only the shared literal`; all desktop e2e projects and the desktop sweep cells pass untouched in every phase.
3. **Collaborative editor on touch.** Tap, selection handles, the keyboard bar's style buttons, block moves and the "/", "@" menus must go through BlockNote's API so remote peers see ordinary transactions; no schema change. → Task 2.2/2.3 e2e `a second (desktop) member sees the bold text and the moved block`.
4. **The e2e console-error rule on touch.** No `preventDefault` inside passive `touchmove` listeners (Chrome logs an intervention); gestures use Pointer Events with `touch-action` CSS. → every phone spec uses `createWatch`; Task 1.2 unit `the sheet's swipe uses pointer events only`.
5. **Focus and screen readers for drawer and sheets.** Expected: opening moves focus in, Tab wraps inside, Escape closes only the top layer, focus returns to the opener, a closed drawer is `inert` and hidden, the page behind an open drawer is `inert`. → Task 1.2 `a backdrop tap closes only the top sheet`; Task 1.3 `Escape closes the drawer and focus returns to ☰`, `the closed drawer is inert`; the sweep's axe and reachable checks at 390 px (Task 4.2).
6. **Narrow desktop browser windows** (< 768 px, mouse): they get the phone layout but keep mouse affordances (`TOUCH_QUERY` false). Expected: usable, no hover-only control lost. → Task 1.3 e2e at 700×800 desktop Chromium.

## Ruled decisions

- **R1 Breakpoint 767 px**, layout by width; touch affordances by `TOUCH_QUERY`, independent of width (an iPad in landscape keeps the desktop layout with touch affordances).
- **R2 Mobile Chromium e2e starts in Phase 1** (project `phone`, Pixel 7) so each phase proves itself; Phase 4 adds the WebKit iPhone project and the sweep phone cells. Phone spec files are named `e2e/phone-*.spec.ts`: the existing `editor` (`/editor.*\.spec\.ts/`) and `database` (`/database.*\.spec\.ts/`) regexes would otherwise also match a `mobile-editor`/`mobile-database` file.
- **R3 Block drag on touch:** the handle stays `draggable` (Chrome Android and iOS 15+ start an HTML drag after a long press); the guaranteed path is **Yukarı taşı / Aşağı taşı** in the block menu on touch devices (BlockNote `moveBlocksUp` / `moveBlocksDown`). Playwright cannot drive HTML5 drag from touch, so e2e covers the menu path.
- **R4 Row open on phones** = the existing peek forced to a full-screen `center`-mode layer (keeps `?peek=`, prev/next, Back closes it), not a navigation to the row page.
- **R5 No service worker** (Task 4.1): installability needs only the manifest (Chrome dropped the service-worker requirement; iOS never had one). A worker caching `index.html` or bundles would keep serving an older editor, which rooms refuse (`4426 'update'`, `update-reload.ts`) — a reload loop or the update notice on every launch — and offline edits are already kept in IndexedDB device copies (`page/unsynced.ts`).
- **R6 Overlays add no history entries.** Android Back navigates the app's history as today (and so closes a peek, which already pushes); it does not close the drawer or a sheet. Mixing overlay entries with `router.ts`'s `ernDepth` is out of scope.
- **R7 There is no timeline view** (`shared/src/views/types.ts` `VIEW_TYPES`: table, board, list, gallery, calendar, chart, form); Phase 3 covers those seven.

## File structure (new files)

| File | Purpose |
|---|---|
| `web/src/ui/viewport.ts` | queries and hooks above |
| `web/src/ui/visual-viewport.ts` | `startViewportVars(): () => void`, `kbInset(vv, innerHeight)`, `useKeyboardInset(): number` |
| `web/src/ui/swipe.ts` | `swipeDecision(…)` pure gesture rule, `useSwipe(ref, opts)` Pointer Events hook |
| `web/src/ui/sheet.css` | sheet frame, backdrop, grab handle, header |
| `web/src/shell/drawer-store.ts` | `openDrawer()`, `closeDrawer()`, `useDrawerOpen()` |
| `web/src/shell/PhoneDrawer.tsx` | the off-canvas sidebar |
| `web/src/shell/PhoneTopbar.tsx` | the compact header |
| `web/src/shell/page-actions.ts` | `usePageActions(page, model)` shared by Topbar and PhoneTopbar |
| `web/src/editor/KeyboardBar.tsx` | formatting bar above the on-screen keyboard |
| `web/src/database/calendar/Agenda.tsx`, `agenda.ts` | phone calendar list |
| `web/public/manifest.webmanifest`, `web/public/icon-maskable-512.png` | install |
| `e2e/phone-helpers.ts`, `e2e/phone-shell.spec.ts`, `e2e/phone-writing.spec.ts`, `e2e/phone-db.spec.ts` | phone e2e |
| `web/test/media-stub.ts` | `stubMedia({ phone?: boolean; touch?: boolean }): () => void` for jsdom tests |

---

## Phase 1 — Shell, reading and comments (PR 1)

### Task 1.1: Phone mode foundation, app-like globals and the `phone` e2e project

**Files:**
- Create: `web/src/ui/viewport.ts`, `web/test/media-stub.ts`, `web/test/viewport.test.ts`, `web/test/phone-breakpoint.test.ts`, `e2e/phone-helpers.ts`, `e2e/phone-shell.spec.ts`
- Modify: `web/index.html` (viewport meta gains `viewport-fit=cover`), `web/src/theme.css` (phone tokens), `web/src/app.css` (globals + phone section), `playwright.config.ts` (project `phone`), `AGENTS.md` (UI rules: one bullet "Phone layout")

**Interfaces:** `viewport.ts` as in Architecture. `e2e/phone-helpers.ts`:
- `phoneContext(browser: Browser, opts?: { storageState?: string; locale?: string }): Promise<BrowserContext>` — spreads `devices['Pixel 7']` (the `phone` project) or `devices['iPhone 14']` (`phone-webkit`, Task 4.3) chosen from `test.info().project.name`; never relies on project `use` reaching `browser.newContext`. Locale `tr-TR` by default.
- `smallTargets(scope: Locator, min = 44): Promise<string[]>` — names of visible enabled buttons/links/inputs in `scope` whose box is under `min`×`min` (used from Task 2.1 on).

**Tokens (theme.css, `:root`):** `--phone-header-height: 48px; --phone-page-padding: 16px; --phone-title-size: 30px; --phone-title-line: 38px; --phone-input-size: 16px; --touch-target: 44px; --drawer-width: min(86vw, 340px); --sheet-radius: 12px; --sheet-max-height: 85dvh; --kb-bar-height: 44px; --kb-inset: 0px;`. Phone block (after the dark block): `@media (max-width: 767px) { :root { --topbar-height: var(--phone-header-height); --full-width-padding: var(--phone-page-padding); --title-size: var(--phone-title-size); --title-line: var(--phone-title-line); --cover-height: 22vh; --no-cover-top: 32px; --sidebar-row: var(--touch-target); } }`.

**CSS (app.css):**
- Global, safe on desktop: `.app, .boot { height: 100vh; height: 100dvh; }`; `html { -webkit-tap-highlight-color: transparent; -webkit-text-size-adjust: 100%; }`; `html, body { overscroll-behavior: none; }`; scrollers (`.page-scroll`, `.sidebar-scroll`, `.popover`, `.modal-body`, `.comments-panel-list`) `overscroll-behavior: contain`; `button { touch-action: manipulation; }`.
- Phone section: `input, textarea, select, .bn-editor[contenteditable] { font-size: max(var(--phone-input-size), 1em); }` (no iOS focus zoom; the page body is already 16 px); the existing `@media (max-width: 900px) .page-frame { padding: 0 24px }` is overridden to `0 var(--phone-page-padding)`.
- Safe areas (all widths, 0 on desktop): `.app { padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left); }`; bottom insets are added by the sheet, drawer and keyboard bar themselves.

**Tests:**
- `viewport.test.ts`: `useIsPhone follows a matchMedia change event`, `matches() is false without matchMedia`, `isPhone and useIsPhone read the same query`.
- `phone-breakpoint.test.ts`: `every phone-range max-width @media in web/src uses exactly (max-width: 767px)` (allow-list: the existing 600, 720 and 900 rules by file); `PHONE_QUERY equals the CSS literal`; `desktop/src/main.js minWidth is greater than PHONE_MAX_PX`; `index.html viewport meta keeps interactive-widget=resizes-content and has viewport-fit=cover`.
- `playwright.config.ts`: `{ name: 'phone', testMatch: /\/phone-[^/]*\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Pixel 7'], locale: 'tr-TR' } }`.
- `e2e/phone-shell.spec.ts` (grows in Tasks 1.2–1.6; `createWatch` with the usual `401 GET /auth/me` entries): `at 412 px the page has no horizontal overflow (scrollWidth ≤ innerWidth)`, `a focused input has a computed font-size ≥ 16px`.

**i18n:** none.

- [ ] Steps: failing tests → run (`npm test -w web -- viewport phone-breakpoint`; `npx playwright test --project=phone`) → implement → `npm test && npm run typecheck && npm run build -w web && npm run e2e` → commit `feat(web): phone breakpoint, tokens and app-like globals`.

### Task 1.2: Sheets — `Popover` and `Modal` on phones

**Files:**
- Create: `web/src/ui/swipe.ts`, `web/src/ui/sheet.css`, `web/test/popover-sheet.test.tsx`, `web/test/swipe.test.ts`
- Modify: `web/src/ui/Popover.tsx`, `web/src/ui/Modal.tsx`, `web/src/ui/modal.css`, `web/src/app.css` (`.menu-item` height on phones), `web/src/settings/settings.css` (its 600 px rules also apply up to 767 px), `web/src/search/search.css`

**Interfaces:**
- `Popover` props gain `sheet?: 'auto' | 'full' | 'none'` (default `'auto'`). When `useIsPhone()` and `sheet !== 'none'`, the portal renders `<div data-layer class="sheet-layer">` holding a backdrop (`.sheet-backdrop`) and the panel (`.popover.sheet[.full]`) with a header (`.sheet-head`: decorative grab handle, the `label` as title, a close button `m.phone.close`). Positioning and `width` are skipped; focus-in, arrow keys (`menuMove`), Tab wrap, Escape via `claim`/`isTopLayer`, focus back to the anchor are the existing code paths, now on the layer element. The backdrop is **inside** the layer, so a tap on it is not "outside" for a parent popover (`inLaterLayer`), and only the top sheet closes.
- `sheet: 'none'` for popovers that must stay anchored on phones: `editor/Presence.tsx`, `editor/blocks/source-popup.tsx` (decide per site during the task; default stays sheet).
- `ui/swipe.ts`: `swipeDecision(s: { delta: number; velocity: number; size: number }): boolean` (close when `delta > min(120, size × 0.25)` or `velocity > 0.5 px/ms && delta > 24`); `useSwipe(el: HTMLElement | null, opts: { axis: 'x' | 'y'; sign: 1 | -1; onMove(delta: number): void; onEnd(close: boolean): void })` — `pointerdown/move/up/cancel` with `pointerType === 'touch' || 'pen'`, `setPointerCapture`, no `preventDefault` (the handle has `touch-action: none`, a drawer `touch-action: pan-y`).
- `Modal` on phones (CSS only, `modal.css` phone section): `.modal-backdrop { padding: 0; align-items: stretch; }`, `.modal { width: 100vw; max-height: none; height: 100dvh; border-radius: 0; padding-bottom: env(safe-area-inset-bottom); }`; `.modal.narrow` (confirms) becomes a bottom sheet of auto height. This covers search, settings, import/export, teamspace windows, history confirmations.

**CSS (`sheet.css`):** `.sheet-layer { position: fixed; inset: 0; z-index: 1500; }` (same level as layers, DOM order stacks them); `.sheet-backdrop { background: var(--modal-backdrop); }`; `.popover.sheet { left: 0; right: 0; bottom: var(--kb-inset); top: auto; max-height: min(var(--sheet-max-height), calc(var(--vv-height, 100dvh) - 24px)); border-radius: var(--sheet-radius) var(--sheet-radius) 0 0; padding-bottom: env(safe-area-inset-bottom); }`; `.popover.sheet.full { top: env(safe-area-inset-top); max-height: none; }`; `.sheet-head` 44 px; phone `.menu-item { min-height: var(--touch-target); }`. Respect `prefers-reduced-motion` for the slide-in.

**Tests:**
- `popover-sheet.test.tsx` (`stubMedia({ phone: true })`): `on a phone a Popover renders as a sheet with its label as title`, `a backdrop tap closes only the top sheet when one sheet opened another`, `menu arrow keys and Escape work in a sheet and focus returns to the anchor`, `sheet="none" keeps the anchored popover`, `at desktop width nothing changes (no .sheet class)`.
- `swipe.test.ts`: `a short slow drag does not close`, `a quarter-height drag closes`, `a fast flick of 30 px closes`, `the hook registers no touchmove listener`.
- `popover-trap.test.tsx` stays green unchanged.
- e2e `phone-shell.spec.ts`: `the workspace menu opens as a bottom sheet and a downward swipe on its handle closes it` (synthetic `PointerEvent`s with `pointerType: 'touch'` via `dispatchEvent`), `quick find opens full screen and a result opens the page`, `settings opens full screen with its tab strip`.

**i18n (`phone`):** `close: 'Kapat' / 'Close'`.

- [ ] Steps as Task 1.1 → commit `feat(ui): popovers and modals become sheets on phones`.

### Task 1.3: Sidebar as an off-canvas drawer

**Files:**
- Create: `web/src/shell/drawer-store.ts`, `web/src/shell/PhoneDrawer.tsx`, `web/test/phone-drawer.test.tsx`
- Modify: `web/src/shell/Shell.tsx`, `web/src/shell/Sidebar.tsx`, `web/src/shell/RowMenu.tsx`, `web/src/shell/TrashPanel.tsx`, `web/src/shell/InboxPanel.tsx`, `web/src/app.css`

**Interfaces:**
- `drawer-store.ts`: `openDrawer(): void`, `closeDrawer(): void`, `useDrawerOpen(): boolean` (module state + `useSyncExternalStore`, like `page-state.ts`).
- `PhoneDrawer({ user, model, activePageId }: …)`: renders `<Sidebar … variant="drawer" />` in `.drawer` plus `.drawer-scrim`. Open: `data-layer`, `role="dialog"`, `aria-modal="true"`, `aria-label={m.appName}`; focus the active row (else the first control); Tab wraps (`tabbables` + `tabWrap`); Escape (`claim` + `isTopLayer`) closes; scrim tap closes; `useSwipe(panel, { axis: 'x', sign: -1 })` closes; closes on any route change (`useRoute()` key) — a page pick, Home, a search result; focus returns to the header's ☰. Closed: no `data-layer`, `inert`, `visibility: hidden` after the transition (so axe and the sweep's reachable check skip it). While open, `.app-body > main` and the phone header get `inert`.
- `Sidebar` prop `variant?: 'docked' | 'floating' | 'drawer'` replaces `floating?: boolean` (call sites updated): `drawer` has no `ResizeHandle`, no collapse button, width `var(--drawer-width)`, a close button (`m.phone.closeMenu`) in the workspace row.
- `Shell`: `const phone = useIsPhone()`. Phone: no `<Tabs>`, no docked/peek sidebar, no `sidebar-peek-edge`; `<PhoneDrawer>`; `sidebarLayout` is read but never written (the desktop preference survives). ⌘\ on phone toggles the drawer. Desktop branch is the current JSX unchanged.
- `RowMenu`: "Yeni sekmede aç" hidden when `isPhone()` (no tab strip).
- `TrashPanel`, `InboxPanel`: `sheet="full"` on their Popovers.

**CSS:** `.drawer { position: fixed; z-index: 1400; inset: 0 auto 0 0; width: var(--drawer-width); padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom) env(safe-area-inset-left); transform: translateX(-100%); transition: transform var(--transition-fast); touch-action: pan-y; }`, `.drawer.open { transform: none; }`, `.drawer-scrim { background: var(--modal-backdrop); }`. Layers (1500) open from the drawer stack above it.

**Tests:**
- `phone-drawer.test.tsx`: `open moves focus into the drawer`, `Escape closes it and focus returns to the opener`, `a scrim tap closes it`, `a route change closes it`, `the closed drawer is inert and has no data-layer`, `main is inert while it is open`, `a sheet opened from the drawer (Inbox) closes alone on Escape`.
- e2e `phone-shell.spec.ts`: `at 412 px the sidebar is hidden and ☰ opens it as a drawer`, `picking a page closes the drawer and opens the page`, `the Inbox opens full screen from the drawer`, `a desktop Chromium window 700 px wide gets the drawer and Escape closes it` (Review focus 6), `at 1280 px the docked sidebar and tab strip are unchanged`.

**i18n (`phone`):** `openMenu: 'Menüyü aç' / 'Open menu'`, `closeMenu: 'Menüyü kapat' / 'Close menu'`, `openMenuUnread: (n) => \`Menüyü aç, ${n} okunmamış\`` / `` `Open menu, ${n} unread` ``.

- [ ] Steps → commit `feat(shell): sidebar as an off-canvas drawer on phones`.

### Task 1.4: Compact phone header

**Files:**
- Create: `web/src/shell/PhoneTopbar.tsx`, `web/src/shell/page-actions.ts`, `web/test/phone-topbar.test.tsx`
- Modify: `web/src/shell/Topbar.tsx` (logic moved to `usePageActions`, desktop JSX unchanged), `web/src/shell/Shell.tsx`, `web/src/shell/RowMenu.tsx` (prop `lead?: ReactNode`, items before Favorite), `web/src/router.ts`, `web/src/app.css`

**Interfaces:**
- `usePageActions(page: TreePage | null, model: Model | null): { detail; readOnly; favorite; history; historyOpen; canExport; importable; canEditOptions }` — exactly the booleans `Topbar` computes today.
- `router.ts`: `export const canGoBack = (): boolean => depth() > 0`.
- `phoneBack(page, model): () => void` (in `PhoneTopbar.tsx`, exported for tests): `canGoBack()` → `back()`; else the nearest ancestor (`ancestors(model, id).at(-1)`, or the off-tree chain) → `openPage`; else `navigate('/')`.
- `PhoneTopbar({ model, page, meId })`: `<header className="topbar phone-topbar" data-testid="topbar">` = ☰ (`openDrawer`, unread badge dot from `useInbox()`), ‹ back (hidden on Home), page icon + title (one line, ellipsis; Home shows `m.sidebar.home`), read-only `Eye` icon with `aria-label={m.topbar.readOnly}`, ⋯ (`m.topbar.more`). ⋯ opens `RowMenu` (a sheet) with `lead` = Paylaş (opens `ShareMenu` anchored to ⋯ → sheet), Yorumlar with the open count (`openComments`), Geçmiş when allowed; the existing `extra` (version history, export, import, page options) follows. Presence avatars are not shown on phones.
- Sticky by construction: the header sits outside `.page-scroll`; `padding-top: env(safe-area-inset-top)` moves to the header on phones.

**Tests:**
- `phone-topbar.test.tsx`: `phoneBack goes back when the app has history`, `…opens the parent page without history`, `…goes home for a top-level page`, `the ⋯ menu lists Share, Comments with its count, Favorite and History for an editor`, `a reader without history rights gets no History item`, `a database page gets no Comments item` (same rule as `Topbar`).
- e2e `phone-shell.spec.ts`: `the header shows ☰, back and the page title on one line at 412 px`, `⋯ › Favorilere ekle stars the page (it appears under Favoriler in the drawer)`, `⋯ › Paylaş opens the share sheet`, `back returns to the previous page`.

**i18n (`phone`):** `back: 'Geri' / 'Back'`, `commentsCount: (n) => n ? \`Yorumlar (${n})\` : 'Yorumlar'` / English equivalent.

- [ ] Steps → commit `feat(shell): compact phone header with back and page menu`.

### Task 1.5: Reading layout and full-screen panels

**Files:**
- Modify: `web/src/app.css` (page phone section), `web/src/page/page-bleed.ts`, `web/src/page/PageView.tsx`, `web/src/history/history.css`, `web/src/page/backlinks.css`, `web/src/editor/editor.css` (phone section: column lists already stack at 600 px; widen to 767 px), `web/test/page-bleed.test.ts` (create)

**Decisions and interfaces:**
- Padding and title come from the Task 1.1 token overrides; check `.page-header`, `.page-controls`, `.page-icon` sizes (emoji 78 px → 56 px via `--page-icon-emoji` in the phone token block), cover controls reachable.
- `usePageBleed(frame, opts?: { off?: boolean })`: when `off` it removes `--db-bleed-*` so the fallbacks (`0px`) apply; `PageView` passes `{ off: useIsPhone() }`. Inline databases then scroll inside the text column.
- History panel (`.history-panel`, absolute 300 px): on phones `position: fixed; inset: 0; z-index: 1450; width: auto;` with `.page-scroll` margin rule disabled; its existing header close button stays reachable.
- `Backlinks` popover, `CustomizePage`, export/import dialogs: verified as sheets/full-screen modals (no code change expected; fix any fixed widths found).

**Tests:**
- `page-bleed.test.ts`: `off removes the bleed variables`, `on measures them as before`.
- e2e `phone-shell.spec.ts`: `a long title wraps by words, not letters (the title box is ≥ 300 px wide at 412 px)`, `page text starts 16–24 px from the left edge`, `an inline table scrolls inside the text column (its left edge equals the text's)`, `the history panel opens full screen and closes`.

**i18n:** none.

- [ ] Steps → commit `feat(page): phone reading layout and full-screen history`.

### Task 1.6: Comments panel as a full-screen sheet

**Files:**
- Modify: `web/src/comments/CommentsPanel.tsx`, `web/src/comments/comments.css`, `web/src/app.css` (`.main:has(> .comments-panel)` margin only ≥ 768 px), `web/src/database/peek/peek.css`, `web/test/comments-ui.test.tsx`

**Interfaces/decisions:**
- `CommentsPanel` on phones (`useIsPhone()`): the `aside` gets `data-layer`, `role="dialog"`, `aria-modal="true"`, focus moves to it on open, Tab wraps (`tabbables`/`tabWrap`), and on close focus returns to the element that opened it (the ⋯ menu's anchor, or the peek's Yorumlar button). The portal target stays as today (`.main` or the peek's host), so `InEditorUi` and the editor context are unchanged.
- CSS phone section: `.comments-panel { position: fixed; inset: env(safe-area-inset-top) 0 var(--kb-inset) 0; width: auto; z-index: 1450; border-radius: 0; padding-bottom: env(safe-area-inset-bottom); }`, head 48 px with a 44 px close button; the composer at the bottom stays above the keyboard via `--kb-inset`. Text- and block-anchored comment margins (`CommentMargin`) are hidden on phones; the per-block count chip stays and opens the panel at that thread.

**Tests:**
- `comments-ui.test.tsx`: `on a phone the panel is a modal dialog and focus returns to the opener on close`.
- e2e `phone-shell.spec.ts`: `⋯ › Yorumlar opens the comments full screen`, `a new page discussion can be written and sent with the on-screen keyboard (fill + tap Send)`, `Escape and the close button close it`, `a desktop member sees the new comment` (second context at 1280 px).

**i18n:** none (reuses `commentsPanel.*`).

- [ ] Steps → commit `feat(comments): comments panel as a full-screen sheet on phones`. Then run `npm run sweep` (desktop cells must be unchanged), open PR 1.

---

## Phase 2 — Touch editing (PR 2)

### Task 2.1: Hover-only controls on touch and 44 px targets

**Files:**
- Modify: `web/src/app.css`, `web/src/editor/editor.css`, `web/src/database/database.css`, `web/src/comments/comments.css`, `web/src/inbox/inbox.css`, `web/src/database/calendar/calendar.css`, `web/src/database/chart/chart.css`, `web/src/database/board/board.css`
- Create: `e2e/phone-writing.spec.ts`

**Approach:** inventory every `opacity: 0` / `visibility: hidden` that a `:hover` reveals (app.css 5, database.css 7, editor.css 4, comments.css 2, inbox, calendar, chart 1 each; plus `.collapse-button`, `.cover-controls`, `.page-controls`, sidebar row "⋯"/"+", code block tools, media frame buttons, button-block gear, board card "⋯"). Under `@media (hover: none) and (pointer: coarse)`: reveal the ones that are actions (opacity 1), hide the ones that need a pointer (column and media resize handles, the sidebar peek edge). Keep the existing `@media (hover: none) .db-row-more` rule and fold it into the new section. Under `@media (max-width: 767px)`: `.icon-button`, `.row-action`, sidebar row buttons, `.crumb`, view tabs and toolbar buttons get `min-width/min-height: var(--touch-target)` (hit area via padding, the glyph stays 16–18 px).

**Tests:** e2e `phone-writing.spec.ts`: `smallTargets(header, drawer, page controls, an open block menu sheet) is empty`, `a sidebar row's ⋯ is visible without hover and opens its menu sheet`, `Add icon / Add cover are visible on an empty page`. Desktop e2e `polish-shell.spec.ts` stays green (hover reveal unchanged at 1280 px).

**i18n:** none. Commit `feat(web): touch reveals hover-only controls and 44 px targets on phones`.

### Task 2.2: Keyboard bar above the on-screen keyboard

**Files:**
- Create: `web/src/ui/visual-viewport.ts`, `web/src/editor/KeyboardBar.tsx`, `web/test/visual-viewport.test.ts`, `web/test/keyboard-bar.test.tsx`
- Modify: `web/src/main.tsx` (`startViewportVars()` after `initTheme()`), `web/src/editor/PageEditor.tsx`, `web/src/comments/CommentEditor.tsx`, `web/src/editor/editor.css`, `web/src/app.css` (`.page-scroll` bottom padding while the bar shows)

**Interfaces:**
- `kbInset(vv: { height: number; offsetTop: number } | null, innerHeight: number): number` = `max(0, round(innerHeight − vv.height − vv.offsetTop))`; `startViewportVars()` writes `--kb-inset` and `--vv-height` on `<html>` on `visualViewport` `resize`/`scroll` (rAF-throttled) and returns its stop function; `useKeyboardInset()` for React.
- `KeyboardBar({ editor }: { editor: AnyEditor })`, rendered by `PageEditor` only when `useIsPhone()` and the editor is editable; visible while focus is inside `editor.domElement` (focusin/focusout). Buttons (Lucide icons, `aria-label` from existing keys where they exist): "+" (inserts/opens "/" like `EditorSideMenu.add`), Dönüştür (`editorHost(editor).openToolbarMenu('turnInto')`), Kalın, İtalik, Altı çizili, Üstü çizili, Kod (`editor.toggleStyles`, active state from `editor.getActiveStyles()`), Bağlantı (`openToolbarMenu('link')`), Renk (`openToolbarMenu('color')`), "@" (inserts "@" to open the mention menu), Yorum (`host.comments?.onSelection()` when `can()` and the selection is in one block), Blok menüsü (`openBlockMenu(currentBlockId, barButton)`), Girintile / Girintiyi azalt (`nestBlock` / `unnestBlock`, enabled by `canNestBlock` / `canUnnestBlock`), Bitti (blur). Every button: `onPointerDown={e => e.preventDefault()}` so the editor keeps focus and the keyboard stays; `role="toolbar"`, roving arrow keys via `menuMove`.
- On phones `PageEditor` and `CommentEditor` do not render `FormattingToolbarController` (the bar replaces the selection toolbar, which collides with the native selection callout). Desktop JSX unchanged.
- After `--kb-inset` grows, the caret's block is scrolled into view (`scrollIntoView({ block: 'nearest' })`) once.

**CSS:** `.kb-bar { position: fixed; left: 0; right: 0; bottom: var(--kb-inset); z-index: 1400; height: calc(var(--kb-bar-height) + env(safe-area-inset-bottom)); padding-bottom: env(safe-area-inset-bottom); overflow-x: auto; background: var(--menu-bg); box-shadow: var(--shadow-menu); }`; buttons `var(--touch-target)` square; `.page-scroll` gets `padding-bottom: calc(var(--kb-bar-height) + var(--kb-inset))` via `.main:has(.kb-bar)`.

**Tests:**
- `visual-viewport.test.ts`: `kbInset uses innerHeight − height − offsetTop and never goes below 0`, `startViewportVars writes --kb-inset on a fake visualViewport resize and stops cleanly`.
- `keyboard-bar.test.tsx` (`jsdom-editor-env.ts` + `stubMedia({ phone: true })`): `Bold toggles the style on the selection and keeps focus in the editor`, `Indent is disabled on the first block`, `Comment is absent for a reader who cannot comment`, `nothing renders at desktop width`.
- e2e `phone-writing.spec.ts`: `tapping into the body shows the keyboard bar at the viewport bottom`, `the bar follows a simulated visualViewport` (init script replaces `window.visualViewport` with an `EventTarget` fake, height − 300 → bar bottom = innerHeight − 300), `select a word, tap Kalın: the text is bold and a desktop member sees it bold` (Review focus 3), `Bitti hides the bar`.

**i18n (`phone`):** `keyboardBar: 'Biçimlendirme' / 'Formatting'`, `done: 'Bitti' / 'Done'`, `indent: 'Girintile' / 'Indent'`, `outdent: 'Girintiyi azalt' / 'Outdent'`, `mention: 'Bahset' / 'Mention'`.

Commit `feat(editor): formatting bar above the on-screen keyboard on phones`.

### Task 2.3: Block handle on tap, block moves on touch

**Files:**
- Modify: `web/src/editor/BlockMenu.tsx`, `web/src/editor/editor.css`, `web/test/editor-actions.test.ts`

**Approach:**
- Tap: Chromium and WebKit send compatibility `mousemove` after a tap, which BlockNote's side menu already uses, so the "+"/handle appear beside the tapped block. On touch the side menu is drawn larger (44 px targets) and does not hide on scroll start. If WebKit (Task 4.3) shows no compat `mousemove`, the keyboard bar's Blok menüsü is the guaranteed path — no BlockNote internals are patched.
- `BlockMenu` gains, when `useIsTouch()` or `isPhone()`, **Yukarı taşı** / **Aşağı taşı** (`editor.moveBlocksUp()` / `moveBlocksDown()` after `setTextCursorPosition(blockId)`), disabled at the document's ends.
- Long-press drag: the handle stays `draggable`; `-webkit-touch-callout: none; user-select: none` on the handle so iOS starts a drag, not a callout.

**Tests:**
- `editor-actions.test.ts`: `move up on the second block swaps it with the first`, `move up is disabled on the first block`.
- e2e `phone-writing.spec.ts`: `tap a block, tap its handle: the block menu opens as a sheet`, `Aşağı taşı moves the block and a desktop member sees the new order`, `at 1280 px the block menu has no move items`.

**i18n (`editor.blockMenu`):** `moveUp: 'Yukarı taşı' / 'Move up'`, `moveDown: 'Aşağı taşı' / 'Move down'`.

Commit `feat(editor): block handle on tap and block moves on touch`.

### Task 2.4: Editor menus and pickers that fit the screen

**Files:**
- Modify: `web/src/editor/SlashMenu.tsx` (`FLOATING_LAYER`, `SUGGESTION_LAYER` → `floatingLayer(kind)`), `web/src/editor/PageEditor.tsx`, `web/src/comments/CommentEditor.tsx`, `web/src/editor/editor.css`, `web/src/page/IconPicker.tsx` + its CSS, `web/src/page/CoverPicker.tsx`, `web/src/database/cells/DatePicker.tsx`, `web/src/shell/MovePicker.tsx`, `web/test/editor-css.test.ts`

**Interfaces:** `floatingLayer(kind: 'suggestion' | 'toolbar' | 'link' | 'side' | 'composer' | 'thread', opts?: { instant?: boolean })` returns `{ elementProps: { 'data-layer': '', 'data-float': kind }, useTransitionStylesProps? }`; `FLOATING_LAYER` and `SUGGESTION_LAYER` stay as aliases (`floatingLayer('toolbar')`, `floatingLayer('suggestion', { instant: true })`) so existing imports and tests keep working.

**CSS (editor.css phone section):** `[data-float='suggestion'], [data-float='composer'], [data-float='thread'], [data-float='link'] { position: fixed !important; inset: auto 0 calc(var(--kb-inset) + var(--kb-bar-height)) 0 !important; transform: none !important; max-height: min(50dvh, calc(var(--vv-height, 100dvh) - 120px)); border-radius: var(--sheet-radius) var(--sheet-radius) 0 0; }` (the `!important` beats Floating UI's inline position; `editor-css.test.ts` pins these selectors). Suggestion rows 44 px; the ":" emoji picker grid uses `repeat(auto-fill, minmax(40px, 1fr))`. Pickers inside sheets (`IconPicker` 408 px, `CoverPicker` 420 px, `DatePicker` 280 px, `MovePicker`): fixed widths become `width: 100%` in `.popover.sheet`; the icon grid and date grid are fluid.

**Tests:**
- `editor-css.test.ts`: `phone rules dock every data-float kind except side and toolbar`.
- e2e `phone-writing.spec.ts`: `typing "/" shows the slash menu docked above the bar, fully inside the viewport; tapping "Başlık 1" turns the block`, `"@" lists people and pages inside the viewport`, `the icon picker opens as a sheet and its grid fits 412 px`, `"@" › date opens the date picker sheet`. Each asserts `boundingBox` within `0…innerWidth` and above the bar.

**i18n:** none. Commit `feat(editor): menus and pickers fit phone screens`. Run the sweep, open PR 2.

---

## Phase 3 — Databases (PR 3)

### Task 3.1: Tables and the view toolbar on phones

**Files:**
- Modify: `web/src/database/Table.tsx`, `web/src/database/database.css`, `web/src/database/views/Toolbar.tsx`, `web/src/database/views/ViewTabs.tsx`, `web/src/database/views/views.css`, `web/test/table-sizes.test.ts`
- Create: `e2e/phone-db.spec.ts`

**Interfaces/decisions:**
- `Table`: on `useIsPhone()`, `frozen = min(settings.frozen, 1)` and the first column's drawn width = `min(width, PHONE_TITLE_COL)` with `PHONE_TITLE_COL = 160` exported from `database/table/layout.ts`; the sticky `lefts` are computed from the drawn widths so the frozen column never overlaps. The view's saved widths are not changed. The table scroller keeps `overflow-x: auto` with `overscroll-behavior-x: contain`; column resize and header drag are off on touch (Task 2.1 hides the handles).
- View tabs: one horizontally scrollable row (`scroll-snap-type: x proximity`), no wrap. Toolbar: icon-only buttons (accessible names unchanged), search collapses into its icon, "Yeni" stays visible at the end.

**Tests:** `table-sizes.test.ts`: `on a phone the title column is capped at 160 px and only one column is frozen`, `desktop widths are unchanged`. e2e `phone-db.spec.ts`: `the table scrolls sideways and the title column stays in place`, `the view toolbar fits 412 px without overflow`, `a cell edit by tap saves`.

**i18n:** none. Commit `feat(database): phone tables and view toolbar`.

### Task 3.2: Board, gallery and list

**Files:**
- Modify: `web/src/database/board/board.css`, `web/src/database/board/Board.tsx`, `web/src/database/gallery/gallery-layout.ts`, `web/src/database/gallery/Gallery.tsx`, `web/src/database/gallery/gallery.css` (and the list rules in `board.css` move from 600 to 767 px), `web/test/gallery-layout.test.ts`

**Interfaces/decisions:**
- Board: `.db-board { scroll-snap-type: x mandatory; scroll-padding-inline: var(--phone-page-padding); }`, columns `flex: 0 0 var(--phone-board-column)` (token `--phone-board-column: 85vw`) with `scroll-snap-align: start`. Card drag stays where the browser supports it; moving a card between groups on touch is done by editing its group property (card ⋯ › row page) — no new UI.
- Gallery: `columnsFor(width, size, phone = false)`; on phones small → 2, medium and large → 1 (the card minimums are ignored); `Gallery` passes `useIsPhone()`.

**Tests:** `gallery-layout.test.ts`: `phone columns are 2 for small and 1 for medium and large`, `desktop columns are unchanged`. e2e `phone-db.spec.ts`: `a board swipe snaps to the next column`, `a gallery of small cards shows two per row at 412 px`.

**i18n:** none. Commit `feat(database): snapping board and phone gallery columns`.

### Task 3.3: A row opens full screen

**Files:**
- Modify: `web/src/database/peek/Peek.tsx`, `web/src/database/peek/peek.css`, `web/src/database/RowProperties.tsx` (CSS class only), `web/src/database/database.css`, `web/test/peek-nav.test.ts`

**Interfaces/decisions (R4):** `Peek` computes `mode = isPhone() ? 'center' : (open === 'center' ? 'center' : 'side')` and adds class `peek-phone`; center mode already gives `aria-modal`, the focus trap and Escape. CSS: `.peek-phone { position: fixed; inset: 0; width: auto; max-width: none; border-radius: 0; padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); }`; no resize handle; the header keeps Close, prev/next (44 px) and ⋯, and "Tam sayfa olarak aç". Row properties stack name above value (`--db-prop-name-width` → `auto` on phones, one column). Views set to `open_in: 'full'` still navigate to the row page (unchanged).

**Tests:** `peek-nav.test.ts`: `peek mode is center on phones whatever the view says`. e2e `phone-db.spec.ts`: `tapping a row title opens it full screen`, `next/prev move between rows`, `the browser Back closes it`, `the row's comments open full screen over it` (Task 1.6 inside a peek).

**i18n:** none. Commit `feat(database): rows open full screen on phones`.

### Task 3.4: Calendar agenda on phones

**Files:**
- Create: `web/src/database/calendar/agenda.ts`, `web/src/database/calendar/Agenda.tsx`, `web/test/calendar-agenda.test.ts`
- Modify: `web/src/database/calendar/Calendar.tsx`, `web/src/database/calendar/calendar.css`

**Interfaces/decisions:**
- `agendaDays(events: CalEvent[], window: { start: string; end: string }, today: string): { day: string; events: CalEvent[] }[]` — the shown month's days that have events, plus today, in order; a multi-day event appears on each of its days inside the window.
- `CalendarView` on `useIsPhone()`: the Ay/Hafta switch is hidden and the body is `<Agenda days={…} onOpen={openRow} />` for the month window it already loads (`calendarWindow('month', …)`); prev/next month and Today stay; the no-date list toggle stays. Each day is a heading (`h3`, localized long date via the existing date formatter), events are 44 px rows (title + time), tapping opens the row (Task 3.3). Empty month → `m.phone.agendaEmpty`. Keyboard grid navigation (`calendar-keys.ts`) is desktop only.

**Tests:** `calendar-agenda.test.ts`: `only days with events and today are listed`, `a three-day event is listed on each day`, `days outside the window are left out`. e2e `phone-db.spec.ts`: `the calendar shows an agenda list at 412 px`, `next month loads its events`, `tapping an event opens the row full screen`.

**i18n (`phone`):** `agendaEmpty: 'Bu ay etkinlik yok' / 'No events this month'`, `agendaLabel: 'Ajanda' / 'Agenda'`.

Commit `feat(database): calendar agenda on phones`.

### Task 3.5: Database menus, chart and form on phones

**Files:**
- Modify (only where a defect is found): `web/src/database/views/*.tsx`, `web/src/database/PropertyMenu.tsx`, `web/src/database/cells/*.tsx`, `web/src/database/chart/chart.css`, `web/src/database/form/form.css`, `web/src/database/DatabaseSettings.tsx`

**Approach:** every filter, sort, group, layout, properties, view and property menu is a `Popover` and became a sheet in Task 1.2. This task walks them on a phone and fixes what does not fit: nested menus (a `FilterRule` value picker opened from the filter sheet must stack and close alone), fixed widths (`width={…}` props are ignored in sheets, but inner `min-width`s are not), text inputs inside sheets staying above the keyboard (`--kb-inset`), `SelectCell`/`PeopleCell`/`RelationPicker` search fields at 16 px. Chart: the SVG scales to the column width; axis labels shrink. Form fill: one column, inputs full width.

**Tests:** e2e `phone-db.spec.ts`: `add a filter: property sheet → rule sheet → value picker, each closes alone, the filter applies`, `sort sheet adds a sort`, `the property menu opens as a sheet and renames a property`, `a chart fits 412 px`, `a form can be filled and submitted`. Each asserts `smallTargets(sheet)` is empty.

**i18n:** none expected. Commit `fix(database): menus, chart and form fit phone screens`. Run the sweep, open PR 3.

---

## Phase 4 — Installable app and test coverage (PR 4)

### Task 4.1: Web app manifest, icons and meta (no service worker)

**Files:**
- Create: `web/public/manifest.webmanifest`, `web/public/icon-maskable-512.png` (generated), `web/test/manifest.test.ts`
- Modify: `web/index.html`, `scripts/build-icons.mjs`, `web/src/theme.ts`, `web/test/theme-toggle.test.ts`, `AGENTS.md` (one line under the editor schema section: "No service worker: rooms refuse old bundles; see the mobile plan R5")

**Decisions:**
- Manifest: `{ "id": "/", "name": "ErNation", "short_name": "ErNation", "description": "Ekip içi çalışma alanı", "lang": "tr", "start_url": "/", "scope": "/", "display": "standalone", "background_color": <light --bg>, "theme_color": <light --bg>, "icons": [192 any, 512 any, 512 maskable] }`. CSP already has `manifest-src 'self'`.
- `build-icons.mjs` writes `icon-maskable-512.png`: `brand/icon.svg` at 80 % (the maskable safe zone) on the light `--bg` read from `web/src/theme.css` (no colour literal in the script).
- `index.html`: `<link rel="manifest" href="/manifest.webmanifest">`, `<meta name="theme-color" content="<light --bg>">`, `<meta name="mobile-web-app-capable" content="yes">`, `<meta name="apple-mobile-web-app-capable" content="yes">`, `<meta name="apple-mobile-web-app-status-bar-style" content="default">`, `<meta name="apple-mobile-web-app-title" content="ErNation">`; the existing `apple-touch-icon` link stays.
- `theme.ts`: `applyThemeColor()` after every resolve sets the meta's `content` to the computed `--bg`, so a manual dark choice colours the status bar dark.
- No service worker (R5). In standalone mode there is no browser back button, which the Task 1.4 back button covers.

**Tests:** `manifest.test.ts`: `the manifest parses and has id, name, start_url, scope, display standalone and the three icons with matching files and pixel sizes`, `background_color and theme_color equal the light --bg of theme.css`, `index.html links the manifest and its theme-color equals the light --bg`, `no service worker is registered anywhere in web/src` (grep `serviceWorker.register`). `theme-toggle.test.ts`: `choosing dark sets theme-color to the dark --bg`. e2e `phone-shell.spec.ts`: `GET /manifest.webmanifest answers 200 with a manifest content type`.

**i18n:** none (the manifest is static Turkish, like `index.html`'s `<noscript>`). Commit `feat(web): installable web app manifest and home-screen meta`.

### Task 4.2: Phone cells in the UI sweep

**Files:**
- Modify: `e2e/sweep/matrix.ts`, `e2e/sweep/sweep.spec.ts`, `e2e/sweep/screens.ts`, `e2e/sweep/merge.spec.ts` (if it hard-codes cell counts), `.github/workflows/ci.yml` (comment only), `.github/workflows/sweep-nightly.yml` (comment only)

**Interfaces:**
- `Cell` gains `phone: boolean`. FULL sizes add `[390, 844]` and `[412, 915]` (all four theme × language cells each); REDUCED keeps the four 1440×900 cells and adds one phone cell `light-tr-390x844` (about +25 % sweep time; shards ran 6–10 min).
- `openScreen` creates phone contexts with `isMobile: true, hasTouch: true, deviceScaleFactor: 3` (390) / `2.625` (412).
- `Ctx` gains `phone: boolean`. Helpers: `inSidebar(page, ctx): Promise<Locator>` opens the drawer on phones (replaces the 33 direct `sidebar(page)` / `navButton` / `pageRow` / `tsRow` uses), `topbarAction(page, ctx, name)` opens ⋯ and picks the item on phones.
- `Screen` gains `form?: 'desktop' | 'phone'` (absent = both); `sweptAt(screen, cell)` checks `widths` and `form`. Desktop-only: the tab strip screens, sidebar resize/collapse/peek, side peek, comment margins, the floating selection toolbar. New phone-only screens: `phone-drawer`, `phone-page-menu`, `phone-share-sheet`, `phone-comments`, `phone-keyboard-bar`, `phone-slash-docked`, `phone-block-menu-sheet`, `phone-table`, `phone-board`, `phone-row-full`, `phone-calendar-agenda`, `phone-filter-sheet`.
- `SHELL_ELLIPSIS` adds `.phone-topbar .phone-title`.

**Tests:** the sweep itself: `SWEEP_MATRIX=reduced npm run sweep` and the full `npm run sweep` pass with zero findings in every cell (text, overlap, reachable, axe, console, http); `merge.spec.ts` proves every screen ran in every cell it belongs to.

**i18n:** none. Commit `test(sweep): phone cells and phone screens`.

### Task 4.3: WebKit iPhone project in CI

**Files:**
- Modify: `playwright.config.ts`, `.github/workflows/ci.yml`, `e2e/phone-helpers.ts`, `AGENTS.md` (Commands: `E2E_WEBKIT=1 npm run e2e -- --project=phone-webkit`)

**Decisions:**
- Project `{ name: 'phone-webkit', testMatch: /\/phone-[^/]*\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['iPhone 14'], locale: 'tr-TR' } }`, added only when `process.env.E2E_WEBKIT === '1'`, so the four `e2e (i/4)` shards keep installing Chromium only.
- New job `e2e-webkit` (`timeout-minutes: 30`): `npx playwright install --with-deps chromium webkit` (the dependency chain shell → signup runs in Chromium), `E2E_WEBKIT=1 npm run e2e -- --project=phone-webkit`, uploads the report on failure. The required `e2e` job gains `needs: [e2e-shard, e2e-webkit]`. Cost: one extra runner per push, about the length of one shard plus ~1–2 min of WebKit install.
- Phone specs that cannot run on Linux WebKit (none expected; candidates: clipboard permissions) are skipped there with a reason naming the engine gap, never silently.

**Tests:** every `phone-*.spec.ts` passes in both `phone` and `phone-webkit`; `test.info().project.name` picks the device in `phoneContext`.

**i18n:** none. Commit `ci(e2e): run the phone specs on WebKit with iPhone emulation`.

### Task 4.4: Real-device smoke (controller, no code)

Before merging PR 4 (and once after PR 2), on a real iPhone (Safari, and installed to the home screen) and a real Android phone (Chrome, installed): drawer and swipe close; header back in standalone mode; comments sheet with the keyboard open; the keyboard bar touching the keyboard while typing at the bottom of a long page; "/" and "@" menus above the bar; block move; table sideways scroll; board snap; row full screen; calendar agenda; dark mode status-bar colour; no zoom on input focus; a desktop browser tab and the Electron app on the same page still look as before. Findings become fix commits in the open PR; the result is noted in the PR description.

---

## Task count

Phase 1: 6 tasks (1.1–1.6) · Phase 2: 4 tasks (2.1–2.4) · Phase 3: 5 tasks (3.1–3.5) · Phase 4: 4 tasks (4.1–4.4, the last without code).
