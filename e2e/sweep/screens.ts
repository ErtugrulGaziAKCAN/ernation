import { expect, type Page, type WebSocketRoute } from '@playwright/test';
import { en } from '../../web/src/i18n/en';
import { tr, type Messages } from '../../web/src/i18n/tr';
import { apiIn, MEMBER, OWNER } from '../helpers';
import type { Cell } from './matrix';
import { COMMENT_TITLES, LAYOUT_ROW, MENUS_BODY, stateFile, TITLES, type PageKey, type Person, type Seed } from './seed';

// Every screen of the app the sweep visits, and how to get there from a
// fresh load. Each matrix cell (theme × language × size) opens every screen
// in a fresh state and runs the checks of checks.ts on it. A later plan adds
// its screens here: { name, who, open } and, only for an answer the screen
// provokes on purpose, `expected` (patterns of "<status> <METHOD> <path>").
// Texts come from the UI's own catalogs, so the same steps work in Turkish
// and English.

export type Ctx = { m: Messages; seed: Seed; cell: string; /** A phone cell (390 or 412 px wide): the sidebar is a drawer, the topbar is the compact header. */ phone: boolean };
export type Screen = {
  name: string;
  /** Whose saved session the screen opens with; 'anon' is signed out. */
  who: Person | 'anon';
  open: (page: Page, ctx: Ctx) => Promise<void>;
  /** ≥ 400 answers this screen causes on purpose. */
  expected?: RegExp[];
  /**
   * Where text may be cut with an ellipsis on purpose (CSS selectors of the cut
   * element); an ellipsis anywhere else fails. Default: SHELL_ELLIPSIS when
   * signed in, none signed out.
   */
  ellipsis?: string[];
  /** Cut elements allowed in phone cells only (a narrow list cuts what a desktop window shows whole). */
  phoneEllipsis?: string[];
  /** Every control of the screen is disabled on purpose (it then must have no enabled one). */
  allDisabled?: true;
  /** The window widths the screen exists at (a layout only a wide window has); every width when absent. */
  widths?: number[];
  /**
   * Which layout the screen exists in: 'desktop' (hover, the tab strip, a docked sidebar, margins: not swept in phone cells)
   * or 'phone' (the drawer, sheets, the agenda: swept only in phone cells). Absent: both.
   */
  form?: 'desktop' | 'phone';
};

/** Whether `screen` is visited in `cell` (its widths and its form allow the cell). */
export const sweptAt = (screen: Screen, cell: Pick<Cell, 'width' | 'phone'>) =>
  (!screen.widths || screen.widths.includes(cell.width)) && (!screen.form || (screen.form === 'phone') === cell.phone);

/** Long names in the shell are cut like Notion's, the full text in a tooltip and on the page. */
export const SHELL_ELLIPSIS = [
  '[data-testid="sidebar"] .row-title', // sidebar page and teamspace rows
  '[data-testid="tab"] .tab-title', // tab titles
  '.breadcrumb .crumb-label', // breadcrumb items
  '.phone-topbar .phone-title', // the phone header's page title (one line; the full title is in the page and the tooltip)
  '.phone-topbar .phone-title-text',
  // A database table with wrap off cuts its cells, as Notion's (Plan 5 Task 5): the full value is in the cell's editor and on the row page.
  '.db-table.nowrap .db-cell-button',
  '.db-table.nowrap .db-cell-static',
  '.db-table.nowrap .db-page-title',
  '.db-table.nowrap .db-person-name',
  '.db-table.nowrap .db-file-name',
];
/** The quick find cuts a long title, path, snippet or filter choice like the sidebar does; the title's and path's tooltips hold all of it. */
/** A page picker (Taşı, the import target): its rows' labels may be cut like the sidebar's. */
const PICKER_ELLIPSIS = [...SHELL_ELLIPSIS, '.move-list .menu-label'];
const SEARCH_ELLIPSIS = [...SHELL_ELLIPSIS, '.search-item-title', '.search-item-path', '.search-item-snippet', '.search-chip-label'];
export const ellipsisFor = (s: Screen, phone = false) => [...(s.ellipsis ?? (s.who === 'anon' ? [] : SHELL_ELLIPSIS)), ...(phone ? (s.phoneEllipsis ?? []) : [])];

export const catalog = (lang: 'tr' | 'en'): Messages => (lang === 'tr' ? tr : en);

const NO_PAGE = '00000000-0000-4000-8000-000000000000';
const sidebar = (page: Page) => page.getByTestId('sidebar');
/** Whether the page is laid out as a phone (viewport.ts PHONE_MAX_PX): the sidebar is then an off-canvas drawer behind ☰. */
const onPhone = (page: Page) => (page.viewportSize()?.width ?? Infinity) <= 767;
/** The sidebar, ready to use: on a phone the drawer is opened first (a no-op once it is open or while it is docked). */
async function inSidebar(page: Page) {
  if (onPhone(page) && !(await sidebar(page).isVisible())) {
    // A tap on ☰ while the app is still settling after load can be undone (the drawer closes on a route
    // change): tap again until it stays open.
    await expect(async () => {
      if (!(await sidebar(page).isVisible())) await page.getByTestId('drawer-button').click();
      await expect(sidebar(page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  }
  return sidebar(page);
}
/** The app is loaded: its main area shows (the sidebar may be a closed drawer). */
const appLoaded = (page: Page) => expect(page.getByTestId('main')).toBeVisible({ timeout: 15_000 });
// A row's accessible name may add its badge ("Ayarlar, 1 bekleyen katılma isteği").
async function navButton(page: Page, label: string) {
  return (await inSidebar(page)).getByRole('button', { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(, .+)?$`) });
}
async function pageRow(page: Page, title: string) {
  return (await inSidebar(page)).locator(`[data-testid="section-teamspaces"] [data-testid="page-row"][data-title="${title}"] > .row`).first();
}
async function tsRow(page: Page, name: string) {
  return (await inSidebar(page)).locator(`[data-testid="teamspace-row"][data-name="${name}"] > .row`);
}

/**
 * A page action of the top bar: a button on the desktop; on a phone it is an item of the "⋯" menu (the compact
 * header has only ☰, back, the title and ⋯).
 */
async function topbarAction(page: Page, m: Messages, action: 'share' | 'history' | 'comments') {
  if (onPhone(page)) {
    await page.getByTestId('phone-more').click();
    const name = action === 'comments' ? new RegExp(`^${m.phone.commentsCount(0)}`) : action === 'share' ? m.topbar.share : m.topbar.history;
    await page.getByRole('menuitem', { name, exact: action !== 'comments' }).click();
    return;
  }
  const bar = page.getByTestId('topbar');
  if (action === 'comments') await bar.getByTestId('comments-button').click();
  else await bar.getByRole('button', { name: action === 'share' ? m.topbar.share : m.topbar.history, exact: true }).click();
}

/** The signed-in app on a non-page path ("/"), loaded: the sidebar is there. */
const forgetTabsArmed = new WeakSet<Page>();
/** The next document this page loads starts with no saved tabs (`ern.tabs`, shell/tabs-store.ts). */
async function forgetTabsOnNextLoad(page: Page) {
  if (!forgetTabsArmed.has(page)) {
    forgetTabsArmed.add(page);
    await page.addInitScript(() => {
      if (window.name !== 'sweep-forget-tabs') return;
      window.name = '';
      localStorage.removeItem('ern.tabs');
    });
  }
  await page.evaluate(() => void (window.name = 'sweep-forget-tabs')).catch(() => {});
}

async function app(page: Page, path: string) {
  if (path.startsWith('/p/')) throw new Error(`app(${path}): open a page with seededPage() or notFoundPage()`);
  // On load "/" reopens the saved active tab's page (shell/Shell.tsx), and that late move closes whatever the
  // screen has just opened (the drawer, a window). A screen that asks for "/" gets home: the tabs an earlier
  // screen left are forgotten as the new document starts, before the app reads them (the old document may
  // still write them back while it unloads, so removing them from it is not enough).
  if (path === '/') await forgetTabsOnNextLoad(page);
  await page.goto(path);
  await appLoaded(page);
}

/** The signed-in app with the Inbox panel open and its first page of items (or its empty state) shown. */
async function inboxPanel(page: Page, m: Messages) {
  await app(page, '/');
  await (await navButton(page, m.sidebar.inbox)).click();
  const box = page.getByRole('dialog', { name: m.inbox.title });
  await expect(box.getByTestId('inbox-item').or(box.getByTestId('inbox-empty')).first()).toBeVisible();
  return box;
}

/** A seeded page, loaded: its own title shows (a 404 or another page is a failure, not a pass). */
async function seededPage(page: Page, seed: Seed, key: PageKey) {
  await page.goto(`/p/${seed[key]}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId('page-not-found')).toHaveCount(0);
}

/** A seeded page with its live body connected (the room synced) and its first line shown. */
async function editorPage(page: Page, seed: Seed, key: PageKey, text: string) {
  await seededPage(page, seed, key);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('editor-body')).toContainText(text);
}

/** Selects `word` in the editor's block that shows `line` (a DOM range the editor reads, as a mouse selection would). */
async function selectInLine(page: Page, line: string, word: string) {
  const content = page.getByTestId('editor-body').locator('.bn-inline-content', { hasText: line }).first();
  // Focus goes in at the line's start, away from its words: a screen's next click on `word` (its
  // thread mark) soon after would otherwise land within ProseMirror's double-click reach (500 ms,
  // 10 px) and select the word instead of opening the thread.
  const box = (await content.boundingBox())!;
  await content.click({ position: { x: 1, y: box.height / 2 } });
  await content.evaluate((el, w) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + w.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
    throw new Error(`no "${w}"`);
  }, word);
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(word);
}

/**
 * One of this cell's comment pages (Plan 6 Task 4, Seed.commentsPages / commentsScratches), loaded
 * like seededPage and with its live body connected (the room synced) and `text` shown.
 */
async function cellCommentPage(page: Page, { seed, cell }: Ctx, which: 'page' | 'scratch', text: string) {
  const id = (which === 'page' ? seed.commentsPages : seed.commentsScratches)[cell];
  if (!id) throw new Error(`no comment ${which} seeded for ${cell}`);
  await page.goto(`/p/${id}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(COMMENT_TITLES[which]);
  await expect(page.getByTestId('page-not-found')).toHaveCount(0);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('editor-body')).toContainText(text);
}

/** This cell's "Yorumlu sayfa" (Plan 6 Task 4) with its body and its comments drawn. */
async function commentsPage(page: Page, ctx: Ctx) {
  await cellCommentPage(page, ctx, 'page', 'Yorumlu toplantı');
  await expect(page.getByTestId('editor-body').locator('.bn-thread-mark:not([data-orphan="true"])').first()).toBeVisible();
  await expect(page.getByTestId('block-comment-badge')).toBeVisible();
}

/** A seeded page with its comments panel open from the topbar's "Yorumlar" (Plan 6 Task 5). */
async function commentsPanelOf(page: Page, ctx: Ctx, key: PageKey, text: string) {
  await editorPage(page, ctx.seed, key, text);
  await topbarAction(page, ctx.m, 'comments');
  const panel = page.getByTestId('comments-panel');
  await expect(panel.getByTestId('comments-panel-thread').first()).toBeVisible();
  return panel;
}

/** The history page with its version history open: both seeded versions listed. */
async function historyPanel(page: Page, { seed, m }: Ctx) {
  await editorPage(page, seed, 'history', 'İkinci sürüm');
  await topbarAction(page, m, 'history');
  const panel = page.getByTestId('history-panel');
  await expect(panel.locator('.history-row')).toHaveCount(2);
  return panel;
}

/** A 1×1 PNG for the fixture's invented media addresses (example.test never resolves). */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/** The page holding every block type (ALL_BLOCKS), drawn: KaTeX and the Mermaid diagram are in. */
async function allBlocksPage(page: Page, { seed }: Ctx) {
  await page.route(/^https:\/\/(files\.)?example\.test\//, (route) =>
    route.fulfill(/\.(png|ico)$/.test(new URL(route.request().url()).pathname) ? { status: 200, contentType: 'image/png', body: PIXEL } : { status: 204 }),
  );
  await editorPage(page, seed, 'allBlocks', 'Çalışma Notları');
  const body = page.getByTestId('editor-body');
  await expect(body.getByTestId('equation').locator('.katex-display')).toBeVisible();
  await expect(body.getByTestId('mermaid')).toHaveAttribute('data-state', 'drawn', { timeout: 15_000 });
}

/**
 * The media page (Plan 3 Task 9): image, video, audio, file, PDF and bookmark, a Lucide icon and an
 * uploaded cover; the bookmark's example.test image and icon are answered here. The image and the
 * cover have loaded.
 */
async function mediaPage(page: Page, { seed }: Ctx) {
  await page.route(/^https:\/\/example\.test\//, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL }));
  await editorPage(page, seed, 'media', 'Ekip gezisinin');
  const body = page.getByTestId('editor-body');
  await expect(body.getByTestId('bookmark-card')).toContainText('Gezi rehberi');
  await expect.poll(() => body.locator('img.ern-media-image').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect.poll(() => page.locator('img.page-cover-image').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(page.locator('.page-header svg.ern-lucide')).toBeVisible();
}

/**
 * A fresh page for a menu screen, under the seeded menus page: the cells run in parallel and
 * each menu screen types into its page, so no two of them share one. The caret is put at the
 * end of `line` (a line of MENUS_BODY), the pointer off the blocks.
 */
async function menusPage(page: Page, { seed }: Ctx, line: string) {
  await page.goto('/');
  await appLoaded(page);
  const id = (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'page', id: seed.menus }, title: TITLES.menus })).page.id;
  await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown: MENUS_BODY });
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const block = page.getByTestId('editor-body').locator('.bn-block-content', { hasText: line }).first();
  await expect(block.locator('.bn-inline-content')).toHaveText(line);
  const box = (await block.boundingBox())!;
  // The block's far right, past the text, puts the caret at the line's end (End only scrolls on a Mac).
  await block.click({ position: { x: box.width - 4, y: box.height / 2 } });
}

/** The command key as the page reads it (Playwright's desktop Chrome reports a Windows platform). */
const modKey = async (page: Page) => ((await page.evaluate(() => /mac/i.test(navigator.platform))) ? 'Meta' : 'Control');

/**
 * Presence (Plan 3 Task 11): the owner and the member on one fresh page (a child of the menus page,
 * one per cell). The member's browser is opened here and stays until the screen's own closes; the
 * member edits their line, so the owner sees their avatar in the topbar ("editing") and at that block.
 */
async function presencePage(page: Page, { seed, m }: Ctx) {
  await app(page, '/');
  const id = (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'page', id: seed.menus }, title: 'Ortak Not' })).page.id;
  await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown: ['Ortak gündem burada.', 'Üyenin satırı'].join('\n\n') });
  const memberCtx = await page.context().browser()!.newContext({ storageState: stateFile('member'), viewport: { width: 1280, height: 800 }, locale: 'tr-TR' });
  page.context().on('close', () => void memberCtx.close());
  const member = await memberCtx.newPage();
  await member.goto(`/p/${id}`);
  await expect(member.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const line = member.getByTestId('editor-body').locator('.bn-block-content', { hasText: 'Üyenin satırı' });
  const box = (await line.boundingBox())!;
  await line.click({ position: { x: box.width - 4, y: box.height / 2 } });
  await member.keyboard.type(' eklendi');
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('presence').getByRole('button', { name: m.presence.editing(MEMBER.name) })).toBeVisible();
  await expect(page.getByTestId('block-presence').getByRole('img', { name: m.presence.editing(MEMBER.name) })).toBeVisible();
}

/** A page id nobody has: the not-found view, and no page title. */
async function notFoundPage(page: Page) {
  await page.goto(`/p/${NO_PAGE}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-not-found')).toBeVisible();
  await expect(page.getByTestId('page-title')).toHaveCount(0);
}

/** A seeded database's table, its rows drawn (`rows` of them). */
async function databasePage(page: Page, seed: Seed, key: PageKey, rows: number) {
  await seededPage(page, seed, key);
  await expect(page.getByTestId('db-table')).toBeVisible();
  await expect(page.getByTestId('db-table').locator('tbody tr')).toHaveCount(rows);
}

/**
 * "Proje Özeti" (Plan 5 Task 10) with one of its database blocks drawn: the inline Yol Haritası
 * (three rows) or the linked view of Görevler (its rows read).
 */
async function inlineBlock(page: Page, { seed }: Ctx, which: 'inline' | 'linked') {
  await editorPage(page, seed, 'projectSummary', 'Çeyrek hedefleri');
  const block = page.getByTestId('database-block').and(page.locator(`[data-link="${which}"]`));
  await block.scrollIntoViewIfNeeded();
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  if (which === 'inline') await expect(block.getByTestId('db-table').locator('tbody tr[data-row]')).toHaveCount(3);
  else await expect(block.getByTestId('db-table').locator('tbody tr[data-row]').first()).toBeVisible();
  return block;
}

/** A fresh page of a two-column table (a header and two rows) with the table's block menu open. */
async function tableMenu(page: Page, ctx: Ctx) {
  await menusPage(page, ctx, 'Yazma satırı:');
  const id = /\/p\/([0-9a-f-]{36})/.exec(page.url())![1]!;
  await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown: ['| Ad | Rol |', '| --- | --- |', '| Ayşe | Tasarım |', '| Bora | Yazılım |'].join('\n') });
  const table = page.getByTestId('editor-body').locator('.bn-block-content[data-content-type="table"]');
  await expect(table).toHaveCount(1);
  await table.hover();
  await page.locator('.bn-side-menu .ern-side-handle').click();
  const menu = page.getByRole('dialog', { name: ctx.m.editor.blockMenu.label });
  await expect(menu).toBeVisible();
  return menu;
}

/** "Satır düzeni"'s first row in a peek of the side or center view (Plan 5 Task 9): its relation table read, its body synced. */
async function layoutPeek(page: Page, seed: Seed, view: 'side' | 'center') {
  await page.goto(`/p/${seed.rowLayout}?v=${seed.layoutViews[view]}&peek=${seed.layoutRows[0]}`);
  await appLoaded(page);
  await expect(page.getByTestId('db-table').locator('tbody tr')).toHaveCount(3, { timeout: 15_000 });
  const pk = page.getByTestId('peek');
  await expect(pk).toHaveAttribute('data-mode', view);
  await expect(pk.getByTestId('page-title')).toHaveText(LAYOUT_ROW);
  await expect(pk.getByTestId('relation-table').locator('tbody tr')).toHaveCount(3);
  await expect(pk.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  return pk;
}

/** "Satır düzeni"'s first row as a full page: the pinned header, two sections and the folded Metin. */
async function layoutRowPage(page: Page, seed: Seed) {
  await page.goto(`/p/${seed.layoutRows[0]}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(LAYOUT_ROW, { timeout: 15_000 });
  await expect(page.getByTestId('row-pinned')).toBeVisible();
  await expect(page.getByTestId('relation-table').locator('tbody tr')).toHaveCount(3);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** The export window (Plan 6 Task 9), open: from a page's "⋯" or from Görevler's toolbar "⋯". */
async function exportDialog(page: Page, ctx: Ctx, from: 'page' | 'database') {
  if (from === 'page') {
    await seededPage(page, ctx.seed, 'plan');
    await page.getByTestId('topbar').getByRole('button', { name: ctx.m.topbar.more }).click();
  } else {
    await databasePage(page, ctx.seed, 'tasks', 8);
    await page.getByTestId('db-view-settings').click();
  }
  await page.getByRole('menuitem', { name: ctx.m.exportDialog.title }).click();
  const dialog = page.getByTestId('export-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** A database's "⋯ › Veritabanı ayarları" menu, open. */
async function databaseSettings(page: Page, { seed, m }: Ctx, key: PageKey, rows: number) {
  await databasePage(page, seed, key, rows);
  await page.getByTestId('db-view-settings').click();
  await page.getByRole('menuitem', { name: m.database.settings.title }).click();
  const menu = page.getByRole('menu', { name: m.database.settings.title });
  await expect(menu).toBeVisible();
  return menu;
}

/** Görevler with the picker of property `name` open on its first row. */
async function databasePicker(page: Page, { seed }: Ctx, name: string) {
  await databasePage(page, seed, 'tasks', 8);
  const prop = seed.taskProps[name]!;
  await page.locator(`tr[data-row="${seed.taskRow}"] td[data-property="${prop}"]`).getByTestId('db-cell-value').click();
  const picker = page.getByRole('dialog', { name });
  await expect(picker).toBeVisible();
  return picker;
}

/** Görevler with the property menu of `name` open (Task 11). */
async function propertyMenu(page: Page, { seed, m }: Ctx, name: string) {
  await databasePage(page, seed, 'tasks', 8);
  await page.getByRole('button', { name: m.database.menu.open(name), exact: true }).click();
  const menu = page.getByRole('dialog', { name: m.database.menu.edit });
  await expect(menu).toBeVisible();
  return menu;
}

/** Görevler's formula "Puan × 2" in the formula editor. */
async function formulaEditor(page: Page, ctx: Ctx) {
  const menu = await propertyMenu(page, ctx, 'Puan × 2');
  await menu.getByTestId('formula-open').click();
  const editor = page.getByTestId('formula-editor');
  await expect(editor.getByTestId('formula-input')).toBeFocused();
  return editor;
}

/** A database's version history from the topbar. */
async function databaseHistory(page: Page, { seed, m }: Ctx, key: PageKey, rows: number) {
  await databasePage(page, seed, key, rows);
  await topbarAction(page, m, 'history');
  const panel = page.getByTestId('history-panel');
  await expect(panel.getByRole('heading', { name: m.database.history.title })).toBeVisible();
  return panel;
}

/** Görevler with its view tabs drawn (the table view and the two the seed added). */
async function viewTabs(page: Page, seed: Seed) {
  await databasePage(page, seed, 'tasks', 8);
  // The table view, the two the seed added, the chart view "Durum grafiği" (Task 7), the calendar "Takvim" (Task 13), the board
  // "Pano" and the list "Liste" (Task 6), the gallery "Galeri" (Task 12): in the strip, or behind "N daha" when the window is narrow.
  const more = page.getByTestId('db-view-more');
  const all = async () => (await page.getByTestId('db-view-tab').count()) + ((await more.count()) ? Number(/\d+/.exec(await more.innerText())?.[0] ?? 0) : 0);
  await expect.poll(all).toBe(8);
}

/** Görevler with the view bar's "⋯" open (Görünüm ayarları). */
async function viewSettings(page: Page, { seed, m }: Ctx) {
  await viewTabs(page, seed);
  await page.getByTestId('db-view-settings').click();
  const menu = page.getByRole('menu', { name: m.database.views.settings });
  await expect(menu).toBeVisible();
  return menu;
}

/** Görevler with the shown view's tab menu open. */
async function viewMenu(page: Page, { seed, m }: Ctx) {
  await viewTabs(page, seed);
  // A phone hides the tab's "⋯"; a tap on the active tab opens the menu.
  if (onPhone(page)) await page.locator('.db-tab.active').getByTestId('db-view-tab').click();
  else await page.getByTestId('db-view-tab-menu').click();
  const menu = page.getByRole('menu', { name: m.database.views.tabMenu(m.database.views.types.table) });
  await expect(menu).toBeVisible();
  return menu;
}

/** Görevler searched for `text` (the store reads 250 ms after the last keystroke). */
async function viewSearch(page: Page, { seed }: Ctx, text: string) {
  await viewTabs(page, seed);
  await page.getByTestId('db-search-open').click();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${seed.tasks}/query`) && r.ok());
  await page.getByTestId('db-search').fill(text);
  await answered;
}

/** Görevler with a new filter rule on `property` (Task 4): its chip's popover open. */
async function filterRule(page: Page, ctx: Ctx, property: string) {
  await viewTabs(page, ctx.seed);
  await page.getByTestId('db-filter-button').click();
  await page.getByRole('menu', { name: ctx.m.database.filters.add }).getByRole('menuitem', { name: property, exact: true }).click();
  const pop = page.locator('.db-rule-pop');
  await expect(pop).toBeVisible();
  return pop;
}

/** Görevler filtered by "Durum: Bitti" (the reader's draft), the rule's popover open. */
async function statusChip(page: Page, ctx: Ctx) {
  const pop = await filterRule(page, ctx, 'Durum');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${ctx.seed.tasks}/query`) && r.ok());
  await pop.getByTestId('db-rule-pick').click();
  await page.getByRole('listbox', { name: 'Durum' }).getByRole('option', { name: 'Bitti', exact: true }).click();
  await answered;
}

/** A chart view of `db` opened by its link, its chart (or its state) drawn. */
async function chartPage(page: Page, seed: Seed, key: PageKey, view: string, state: 'chart-svg' | 'chart-empty' | 'chart-no-axis' = 'chart-svg') {
  await page.goto(`/p/${seed[key]}?v=${encodeURIComponent(view)}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId(state)).toBeVisible();
}

/** A board or list view of a seeded database opened by its link, drawn (`ready`: a test id that shows it). */
async function boardPage(page: Page, seed: Seed, key: PageKey, view: string, ready = 'board-card') {
  await page.goto(`/p/${seed[key]}?v=${encodeURIComponent(view)}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId(ready).first()).toBeVisible({ timeout: 15_000 });
}

/** A calendar view of `db` opened by its link: its grid (or its prompt for a date property) drawn. */
async function calendarPage(page: Page, seed: Seed, key: PageKey, view: string, state: 'cal-grid' | 'cal-no-date-property' = 'cal-grid') {
  await page.goto(`/p/${seed[key]}?v=${encodeURIComponent(view)}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId(state)).toBeVisible();
}

/** The signed-in person's weeks start on Sunday (Tercihler › hafta başlangıcı) for this page only: GET /auth/me answers so. */
async function sundayWeeks(page: Page) {
  await page.route('**/auth/me', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { user: { prefs?: Record<string, unknown> } };
    body.user.prefs = { ...body.user.prefs, week_start: 'sunday' };
    await route.fulfill({ response: res, json: body });
  });
}

/** "Form denemesi"'s form view opened by its link: the builder (owner) or the form to fill (member) drawn. */
async function formPage(page: Page, seed: Seed, state: 'form-builder' | 'form-fill') {
  await page.goto(`/p/${seed.forms}?v=${encodeURIComponent(seed.formView)}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES.forms);
  await expect(page.getByTestId(state)).toBeVisible({ timeout: 15_000 });
}

/** Picks `option` in the form's choice question `label`. */
async function formChoose(page: Page, label: string, option: string) {
  await page.getByRole('group', { name: label, exact: true }).getByTestId('db-cell-value').click();
  const list = page.getByRole('listbox', { name: label });
  await list.getByRole('option', { name: option }).click();
  await expect(list).toBeHidden();
}

/** Long view names are cut in their tab, the full name in the view menu and the overflow list. */
const VIEW_TAB_ELLIPSIS = [...SHELL_ELLIPSIS, '.db-tab-name', '.menu-label'];
/** The calendar's screens: an event's title is cut at its bar's end (Notion's), as an undated row's in "Tarihsiz". */
const CALENDAR_ELLIPSIS = [...SHELL_ELLIPSIS, '.db-tab-name', '.menu-label', '.cal-bar-title', '.cal-panel-row-title'];
/** The table's screens: a view tab, a menu label or a cell with wrap off (SHELL_ELLIPSIS) may be cut. */
const TABLE_ELLIPSIS = VIEW_TAB_ELLIPSIS;

/** A view of a seeded database's table (`view`, else its first), drawn. */
async function tablePage(page: Page, seed: Seed, key: PageKey, view?: string) {
  await page.goto(`/p/${seed[key]}${view ? `?v=${encodeURIComponent(view)}` : ''}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId('db-table').locator('tbody tr[data-row]').first()).toBeVisible({ timeout: 15_000 });
}

/** The gallery's screens (Task 12): a card's name and property lines and the content preview's lines are cut with an ellipsis. */
const GALLERY_ELLIPSIS = [...VIEW_TAB_ELLIPSIS, '.gallery-card-name', '.gallery-card-prop', '.gallery-content-line'];

/** A gallery view of a seeded database opened by its link, its cards drawn and their images loaded. */
async function galleryPage(page: Page, seed: Seed, key: PageKey, view: string) {
  await page.goto(`/p/${seed[key]}?v=${encodeURIComponent(view)}`);
  await appLoaded(page);
  await expect(page.getByTestId('page-title')).toHaveText(TITLES[key]);
  await expect(page.getByTestId('gallery-card').first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.locator('.gallery-card-image').evaluateAll((imgs) => imgs.every((i) => (i as HTMLImageElement).complete))).toBe(true);
}

async function share(page: Page, ctx: Ctx, key: PageKey) {
  await seededPage(page, ctx.seed, key);
  await topbarAction(page, ctx.m, 'share');
  await expect(page.getByRole('dialog', { name: ctx.m.share.title }).getByTestId('share-list')).toBeVisible();
}

async function settings(page: Page, ctx: Ctx, tab: keyof Messages['settings']['tabs'], testId: string) {
  await app(page, '/');
  await (await navButton(page, ctx.m.sidebar.settings)).click();
  const win = page.getByRole('dialog', { name: ctx.m.settings.title });
  await win.getByRole('tab', { name: ctx.m.settings.tabs[tab], exact: true }).click();
  await expect(win.getByTestId(testId)).toBeVisible();
  return win;
}

async function people(page: Page, ctx: Ctx, tab: 'members' | 'guests' | 'invites') {
  const win = await settings(page, ctx, 'people', 'settings-people');
  await win.getByRole('tab', { name: new RegExp(`^${ctx.m.settings.peopleTabs[tab]}`) }).click();
  await expect(win.locator('[data-testid="person-row"], [data-testid="invite-row"]').first()).toBeVisible();
  return win;
}

async function teamspaceSettings(page: Page, ctx: Ctx, tab: 'general' | 'members' | 'permissions') {
  await app(page, '/');
  await (await navButton(page, ctx.m.sidebar.browseTeamspaces)).click();
  const browse = page.getByRole('dialog', { name: ctx.m.teamspace.browse });
  await browse.locator('[data-testid="ts-browse-row"][data-name="Genel"]').getByRole('button', { name: ctx.m.teamspace.settings }).click();
  const win = page.getByRole('dialog', { name: ctx.m.teamspace.settingsTitle('Genel') });
  await win.getByRole('tab', { name: ctx.m.teamspace.tabs[tab], exact: true }).click();
  if (tab === 'members') await expect(win.locator('[data-testid="ts-member"]').first()).toBeVisible();
  if (tab === 'permissions') await expect(win.getByTestId('ts-level-owners')).toBeVisible();
  if (tab === 'general') await expect(win.getByLabel(ctx.m.teamspace.name)).toHaveValue('Genel');
}

async function account(page: Page, ctx: Ctx, button: string, dialog: string) {
  const win = await settings(page, ctx, 'account', 'settings-account');
  await win.getByRole('button', { name: button, exact: true }).click();
  await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
}

/** The sidebar's "İçe aktar" window (Plan 6 Task 10), on the start page. */
async function importDialog(page: Page, { m }: Ctx) {
  await app(page, '/');
  await (await navButton(page, m.importer.entry)).click();
  const dialog = page.getByTestId('import-dialog');
  await expect(dialog.getByTestId('import-target')).toHaveText(m.importer.private);
  return dialog;
}

async function hoverButton(page: Page, row: ReturnType<typeof pageRow>, label: string) {
  await row.hover();
  await row.getByRole('button', { name: label, exact: true }).click();
}

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

const ALL_SCREENS: Screen[] = [
  // ---- signed out ----
  {
    name: 'login',
    who: 'anon',
    open: async (page, { m }) => {
      await page.goto('/login');
      await expect(page.getByRole('button', { name: m.login.submit })).toBeVisible();
    },
  },
  {
    name: 'login-google-error',
    who: 'anon',
    open: async (page) => {
      await page.goto('/login?error=davet-yok');
      await expect(page.getByRole('alert')).toBeVisible();
    },
  },
  {
    name: 'login-google-error-signed-in',
    who: 'member',
    // A Google refusal in a browser that already has a session: shown, with a link on to the workspace.
    open: async (page, { m }) => {
      await page.goto('/login?error=google-hata');
      await expect(page.getByRole('alert')).toHaveText(m.googleErrors['google-hata']);
      await expect(page.getByRole('link', { name: m.login.backToWorkspace })).toBeVisible();
    },
  },
  {
    name: 'login-desktop-google',
    who: 'anon',
    // In the desktop app (its bridge stubbed) Google sign-in goes to the system browser and the page says so.
    open: async (page, { m }) => {
      await page.addInitScript(() => {
        (window as unknown as { ernationDesktop: unknown }).ernationDesktop = {
          version: '0.1.0',
          platform: 'darwin',
          onUpdate: () => () => {},
          installUpdate: async () => null,
          checkUpdate: async () => null,
          googleSignIn: async () => true,
        };
      });
      await page.goto('/login');
      await page.getByRole('link', { name: m.login.google }).click();
      await expect(page.getByRole('status')).toHaveText(m.login.googleInBrowser);
      await expect(page.getByRole('button', { name: m.login.googleCancel })).toBeVisible();
    },
  },
  {
    name: 'login-desktop-google-timeout',
    who: 'anon',
    // The desktop app's wait for the browser ran out (5 minutes): the page says so and offers Tekrar dene.
    open: async (page, { m }) => {
      await page.clock.install();
      await page.addInitScript(() => {
        (window as unknown as { ernationDesktop: unknown }).ernationDesktop = {
          version: '0.1.0',
          platform: 'darwin',
          onUpdate: () => () => {},
          installUpdate: async () => null,
          checkUpdate: async () => null,
          googleSignIn: async () => true,
        };
      });
      await page.goto('/login');
      await page.getByRole('link', { name: m.login.google }).click();
      await expect(page.getByRole('status')).toHaveText(m.login.googleInBrowser);
      await page.clock.fastForward('05:00');
      await expect(page.getByRole('alert')).toHaveText(m.login.googleTimeout);
      await expect(page.getByRole('button', { name: m.login.googleRetry })).toBeVisible();
    },
  },
  {
    name: 'login-wrong-password',
    who: 'anon',
    // An unknown address per cell, so the login backoff of one cell never slows another.
    expected: [/^401 POST \/auth\/login$/],
    open: async (page, { m, cell }) => {
      await page.goto('/login');
      await page.getByLabel(m.login.email).fill(`sweep-${cell}@ernation.test`);
      await page.getByLabel(m.login.password).fill('yanlis-sifre-123');
      await page.getByRole('button', { name: m.login.submit }).click();
      await expect(page.getByRole('alert')).toBeVisible({ timeout: 15_000 });
    },
  },
  {
    name: 'join',
    who: 'anon',
    open: async (page, { m }) => {
      await page.goto(`/join#${'A'.repeat(43)}`);
      await expect(page.getByLabel(m.join.name)).toBeVisible();
    },
  },
  {
    name: 'join-no-token',
    who: 'anon',
    // Without an invite token the form shows why and every field and the button stay disabled.
    allDisabled: true,
    open: async (page) => {
      await page.goto('/join');
      await expect(page.getByRole('alert')).toBeVisible();
    },
  },
  {
    name: 'signup',
    who: 'anon',
    open: async (page, { m }) => {
      await page.goto('/signup');
      await expect(page.getByLabel(m.signup.name)).toBeVisible();
    },
  },
  {
    name: 'signup-closed',
    who: 'anon',
    // The server's answer for a closed sign-up, played back (closing it for real would shut every other cell out).
    expected: [/^403 POST \/auth\/signup$/],
    open: async (page, { m }) => {
      await page.route('**/auth/signup', (route) =>
        route.fulfill({ status: 403, contentType: 'application/json', json: { error: 'Bu çalışma alanı şu an yalnız davetle katılım kabul ediyor.', code: 'signup_closed' } }),
      );
      await page.goto('/signup');
      await page.getByLabel(m.signup.name).fill('Sweep Kişi');
      await page.getByLabel(m.signup.email).fill('sweep-closed@ernation.test');
      await page.getByLabel(m.signup.password).fill('sweep-sifre-123');
      await page.getByRole('button', { name: m.signup.submit }).click();
      await expect(page.getByRole('alert')).toBeVisible({ timeout: 15_000 });
    },
  },
  {
    name: 'pending',
    who: 'anon',
    // A real pending account would use up the day's sign-up quota; the waiting screen is /auth/me with status "pending".
    expected: [],
    open: async (page, { m }) => {
      await page.route('**/auth/me', (route) =>
        route.fulfill({ json: { user: { id: 'pending-sweep', email: 'bekleyen-sweep@ernation.test', name: 'Bekleyen Kişi', role: 'guest', status: 'pending' } } }),
      );
      await page.goto('/');
      await expect(page.getByRole('heading', { name: m.pending.title })).toBeVisible();
    },
  },
  {
    name: 'legal-privacy',
    who: 'anon',
    open: async (page) => {
      await page.goto('/gizlilik');
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    },
  },
  {
    name: 'legal-terms',
    who: 'anon',
    open: async (page) => {
      await page.goto('/kosullar');
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    },
  },

  // ---- the shell and pages (owner) ----
  {
    name: 'home',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await (await navButton(page, m.sidebar.home)).click();
      await expect(page.getByTestId('home-view')).toBeVisible();
    },
  },
  { name: 'page-teamspace', who: 'owner', open: (page, { seed }) => seededPage(page, seed, 'plan') },
  { name: 'page-nested', who: 'owner', open: (page, { seed }) => seededPage(page, seed, 'child') },
  { name: 'page-long-title', who: 'owner', open: (page, { seed }) => seededPage(page, seed, 'long') },
  { name: 'page-private', who: 'owner', open: (page, { seed }) => seededPage(page, seed, 'privatePage') },
  // A page the tree does not hold is read with GET /api/pages/:id (Plan 4 P4-R35): 404 says "not found".
  { name: 'page-not-found', who: 'owner', open: (page) => notFoundPage(page), expected: [/^404 GET \/api\/pages\/00000000-0000-4000-8000-000000000000$/] },

  // ---- databases (Plan 4 Task 10) ----
  { name: 'database-table', who: 'owner', open: (page, { seed }) => databasePage(page, seed, 'tasks', 8) },
  {
    name: 'database-empty',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'emptyDb', 0);
      await expect(page.getByTestId('db-empty')).toHaveText(m.database.emptyDatabase);
    },
  },
  {
    name: 'database-row-page',
    who: 'owner',
    open: async (page, { seed }) => {
      await seededPage(page, seed, 'taskRow');
      await expect(page.getByTestId('row-properties')).toBeVisible();
      await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
      // The relation shows its project's title once the related database answered. The property's row is
      // `.row-prop`: once the room has synced, its comment button (inside the row) carries the same data-property.
      const proje = page.getByTestId('row-properties').locator(`.row-prop[data-property="${seed.taskProps.Proje}"]`);
      await expect(proje).toContainText('Web sitesi');
      await expect(proje.getByTestId('property-comment-button')).toHaveCount(1);
    },
  },
  // ---- backlinks and the people notify setting (Plan 6 Task 6) ----
  {
    name: 'backlinks-popover',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await seededPage(page, seed, 'plan');
      await page.getByTestId('backlinks-count').click();
      // An item reads its icon then its title (Tüm Bloklar has the emoji 🧱): the title is checked on its own.
      await expect(page.getByTestId('backlinks-popover').getByTestId('backlink-item').locator('.backlink-title')).toHaveText([TITLES.allBlocks]);
      await expect(page.getByTestId('backlinks-count')).toContainText(m.backlinks.count(1));
    },
  },
  {
    name: 'backlinks-expanded',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await seededPage(page, seed, 'backlinkTarget');
      const list = page.getByTestId('backlinks');
      await expect(list.getByRole('heading', { name: new RegExp(m.backlinks.title) })).toBeVisible();
      await expect(list.getByTestId('backlink-item').locator('.backlink-title')).toHaveText([TITLES.backlinkSource]);
    },
  },
  {
    name: 'property-people-notify',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Sorumlu');
      await expect(menu.getByTestId('people-notify').getByRole('combobox')).toHaveValue('all');
    },
  },
  // ---- row access (Plan 5b Task 8): Sorumlu gives its people `edit` on their row ----
  {
    name: 'property-row-access',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Sorumlu');
      const select = menu.getByTestId('people-row-access').getByRole('combobox');
      await expect(select).toHaveValue('edit');
      await select.focus();
    },
  },
  {
    name: 'share-row-access',
    who: 'owner',
    open: async (page, ctx) => {
      await share(page, ctx, 'taskRow');
      const line = page.getByRole('dialog', { name: ctx.m.share.title }).getByTestId('share-row-access-line');
      await expect(line).toHaveCount(1);
      await expect(line).toContainText(ctx.m.share.rowAccessFrom('Sorumlu'));
    },
  },
  // ---- database templates (Plan 6 Task 8) ----
  {
    name: 'database-new-menu',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.getByTestId('db-new-more').click();
      const templates = page.getByTestId('db-new-menu').getByTestId('db-template');
      await expect(templates).toHaveCount(1);
      await expect(templates).toContainText(m.templates.default);
    },
  },
  {
    name: 'template-menu-default',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.getByTestId('db-new-more').click();
      await page.getByTestId('db-new-menu').getByTestId('db-template-options').click();
      await page.getByTestId('db-template-menu').getByRole('menuitem', { name: m.templates.setDefault }).click();
      await expect(page.getByTestId('db-template-defaults').getByRole('menuitem')).toHaveCount(2);
    },
  },
  {
    name: 'template-editing',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await seededPage(page, seed, 'taskTemplate');
      await expect(page.getByTestId('template-banner')).toContainText(m.templates.editing(TITLES.tasks));
      await expect(page.getByTestId('row-properties').locator(`.row-prop[data-property="${seed.taskProps.Sorumlu}"]`)).toContainText(m.templates.me);
      await expect(page.getByTestId('row-properties').locator(`.row-prop[data-property="${seed.taskProps['Bitiş']}"]`)).toContainText(m.templates.today);
      await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
      await expect(page.getByTestId('editor-body')).toContainText('Gündem');
    },
  },
  {
    name: 'row-empty-templates',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await seededPage(page, seed, 'emptyTemplateRow');
      await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
      await expect(page.getByTestId('empty-row-templates')).toContainText(m.templates.startWith);
    },
  },
  // ---- the peek, the row page layout, the database settings (Plan 5 Task 9) ----
  { name: 'peek-side', who: 'owner', open: async (page, { seed }) => void (await layoutPeek(page, seed, 'side')) },
  { name: 'peek-center', who: 'owner', open: async (page, { seed }) => void (await layoutPeek(page, seed, 'center')) },
  {
    // A 1280 px window with the side peek at its least width (480 px): the row page wraps inside it.
    name: 'peek-side-narrow',
    who: 'owner',
    open: async (page, { seed }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.addInitScript(() => localStorage.setItem('ern:peek-width', '480'));
      const pk = await layoutPeek(page, seed, 'side');
      expect(Math.round((await pk.boundingBox())!.width)).toBe(480);
    },
  },
  {
    name: 'row-page-layout',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await layoutRowPage(page, seed);
      await expect(page.getByTestId('row-properties').getByRole('heading', { name: 'Ayrıntılar' })).toBeVisible();
      await expect(page.getByTestId('row-more')).toHaveText(m.database.rowLayout.more(1));
      await page.getByTestId('row-more').click();
      await expect(page.getByTestId('row-hidden')).toBeVisible();
    },
  },
  {
    name: 'row-layout-editor',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await databaseSettings(page, ctx, 'rowLayout', 3);
      await menu.getByRole('menuitem', { name: ctx.m.database.settings.layout }).click();
      await expect(page.getByTestId('row-layout-editor').getByTestId('layout-row')).toHaveCount(6);
    },
  },
  {
    name: 'row-relation-table',
    who: 'owner',
    open: async (page, { seed }) => {
      await layoutRowPage(page, seed);
      await page.getByTestId('relation-view').scrollIntoViewIfNeeded();
    },
  },
  { name: 'database-settings-menu', who: 'owner', open: async (page, ctx) => void (await databaseSettings(page, ctx, 'rowLayout', 3)) },
  {
    name: 'database-locked',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'lockedDb', 2);
      await expect(page.getByTestId('lock-banner')).toContainText(m.editor.databaseLocked);
      await expect(page.getByTestId('db-add-property')).toHaveCount(0);
    },
  },
  {
    name: 'database-select-popover',
    who: 'owner',
    open: async (page, ctx) => {
      const picker = await databasePicker(page, ctx, 'Etiketler');
      await expect(picker.getByRole('option')).toHaveCount(4);
    },
  },
  {
    name: 'database-date-picker',
    who: 'owner',
    open: async (page, ctx) => {
      const picker = await databasePicker(page, ctx, 'Bitiş');
      await expect(picker.getByRole('button', { name: ctx.m.database.date.today })).toBeVisible();
    },
  },
  {
    name: 'database-person-picker',
    who: 'owner',
    open: async (page, ctx) => {
      const picker = await databasePicker(page, ctx, 'Sorumlu');
      await expect(picker.getByRole('option', { name: MEMBER.name })).toBeVisible();
    },
  },
  {
    name: 'database-relation-picker',
    who: 'owner',
    open: async (page, ctx) => {
      const picker = await databasePicker(page, ctx, 'Proje');
      await expect(picker.getByRole('option')).toHaveCount(3);
    },
  },
  {
    name: 'database-readonly',
    who: 'member',
    open: async (page, { seed }) => {
      await databasePage(page, seed, 'readonlyDb', 2);
      await expect(page.getByTestId('db-new-row')).toHaveCount(0);
      await expect(page.getByTestId('db-table').locator('.db-cell-button')).toHaveCount(0);
    },
  },

  // ---- view tabs, the view bar, properties, layout and search (Plan 5 Task 3) ----
  { name: 'views-tabs', who: 'owner', ellipsis: VIEW_TAB_ELLIPSIS, open: (page, { seed }) => viewTabs(page, seed) },
  {
    name: 'views-tabs-overflow',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'viewsOverflow', 2);
      const more = page.getByTestId('db-view-more');
      await expect(more).toBeVisible();
      const shown = await page.getByTestId('db-view-tab').count();
      expect(shown).toBeLessThan(12);
      await expect(more).toHaveText(m.database.views.more(12 - shown));
    },
  },
  {
    name: 'views-add-menu',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await viewTabs(page, seed);
      await page.getByTestId('db-add-view').click();
      const add = page.getByRole('dialog', { name: m.database.views.addView });
      await expect(add.getByTestId('db-add-view-type')).toHaveCount(7);
      await expect(add.getByTestId('db-add-view-name')).toHaveValue(m.database.views.types.table);
    },
  },
  { name: 'views-view-menu', who: 'owner', ellipsis: VIEW_TAB_ELLIPSIS, open: async (page, ctx) => void (await viewMenu(page, ctx)) },
  {
    name: 'views-delete-confirm',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const menu = await viewMenu(page, ctx);
      await menu.getByRole('menuitem', { name: ctx.m.database.views.delete }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.database.views.delete })).toContainText(ctx.m.database.views.deleteConfirm(ctx.m.database.views.types.table));
    },
  },
  {
    name: 'views-properties-panel',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const menu = await viewSettings(page, ctx);
      await menu.getByRole('menuitem', { name: ctx.m.database.views.properties }).click();
      const panel = page.getByRole('dialog', { name: ctx.m.database.views.properties });
      await expect(panel.getByTestId('db-props-row')).toHaveCount(Object.keys(ctx.seed.taskProps).length);
    },
  },
  {
    name: 'views-layout-menu',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const menu = await viewSettings(page, ctx);
      await menu.getByRole('menuitem', { name: new RegExp(`^${ctx.m.database.views.layout}`) }).click();
      const layout = page.getByRole('menu', { name: ctx.m.database.views.layout });
      await expect(layout.getByRole('menuitemradio', { name: ctx.m.database.views.types.table })).toHaveAttribute('aria-checked', 'true');
    },
  },
  {
    name: 'views-search',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await viewSearch(page, ctx, 'Kampanya');
      await expect(page.getByTestId('db-table').locator('tbody tr')).toHaveCount(1);
      await expect(page.getByTestId('db-search-count')).toHaveText(ctx.m.database.views.searchCount(1));
    },
  },
  {
    name: 'views-search-empty',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await viewSearch(page, ctx, 'Bulunmayan kelime');
      await expect(page.getByTestId('db-search-empty')).toHaveText(ctx.m.database.views.emptySearch);
    },
  },
  {
    name: 'views-readonly',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await viewTabs(page, seed);
      await expect(page.getByTestId('db-add-view')).toHaveCount(0);
      await expect(page.getByTestId('db-view-tab-menu')).toHaveCount(0);
      await expect(page.getByTestId('db-new-row')).toBeVisible();
    },
  },

  // ---- filters, sorts and groups, the quick filter chips and drafts (Plan 5 Task 4) ----
  {
    name: 'filters-chips',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await statusChip(page, ctx);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('db-filter-chip')).toHaveText(['Durum: Bitti']);
    },
  },
  {
    name: 'filters-simple-rule',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await statusChip(page, ctx);
      await expect(page.locator('.db-rule-pop').getByTestId('db-rule-pick')).toContainText('Bitti');
    },
  },
  {
    name: 'filters-advanced',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await viewTabs(page, ctx.seed);
      await page.getByTestId('db-filter-button').click();
      await page.getByRole('menuitem', { name: ctx.m.database.filters.addAdvanced }).click();
      const editor = page.getByRole('dialog', { name: ctx.m.database.views.filter });
      await editor.locator('[data-level="1"] > .db-filter-actions').getByTestId('db-filter-add-group').click();
      await editor.locator('[data-level="2"] > .db-filter-actions').getByTestId('db-filter-add-group').click();
      await expect(editor.locator('[data-level="3"] > .db-filter-actions').getByTestId('db-filter-add-group')).toBeDisabled();
    },
  },
  {
    name: 'filters-date-relative',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const pop = await filterRule(page, ctx, 'Bitiş');
      await pop.getByLabel(ctx.m.database.filters.value, { exact: true }).selectOption('today');
      await expect(page.getByTestId('db-filter-chip')).toHaveText([`Bitiş: ${ctx.m.database.filters.relative.today}`]);
    },
  },
  {
    name: 'filters-person-me',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const pop = await filterRule(page, ctx, 'Sorumlu');
      await pop.getByTestId('db-rule-pick').click();
      await expect(page.getByRole('listbox', { name: 'Sorumlu' }).getByRole('option', { name: ctx.m.database.filters.me })).toBeVisible();
    },
  },
  {
    name: 'sorts-menu',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await viewTabs(page, ctx.seed);
      await page.getByTestId('db-sort-button').click();
      await page.getByRole('menu', { name: ctx.m.database.views.sort }).getByRole('menuitem', { name: 'Puan', exact: true }).click();
      const menu = page.locator('.db-sort-menu');
      await menu.getByTestId('db-sort-add').click();
      await page.getByRole('menu', { name: ctx.m.database.sorts.add }).getByRole('menuitem', { name: 'Bitiş', exact: true }).click();
      await expect(menu.getByTestId('db-sort-row')).toHaveCount(2);
    },
  },
  {
    name: 'group-menu',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      const menu = await viewSettings(page, ctx);
      await menu.getByRole('menuitem', { name: ctx.m.database.groups.group }).click();
      await expect(page.getByTestId('db-group-menu').getByLabel(ctx.m.database.groups.group, { exact: true })).toHaveValue('');
    },
  },
  {
    name: 'group-settings',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      // The seed's "Arşiv" view, grouped by Durum here (the first cell saves it; later cells find it so).
      await viewTabs(page, ctx.seed);
      await page.locator('[data-testid="db-view-tab"]', { hasText: 'Arşiv' }).click();
      await expect(page.locator('[data-testid="db-view-tab"][aria-selected="true"]')).toHaveText('Arşiv');
      await page.getByTestId('db-view-settings').click();
      await page.getByRole('menu', { name: ctx.m.database.views.settings }).getByRole('menuitem', { name: ctx.m.database.groups.group }).click();
      const menu = page.getByTestId('db-group-menu');
      const select = menu.getByLabel(ctx.m.database.groups.group, { exact: true });
      if ((await select.inputValue()) !== ctx.seed.taskProps.Durum) await select.selectOption(ctx.seed.taskProps.Durum!);
      await expect(menu.getByRole('list', { name: ctx.m.database.groups.shown }).locator('.db-group-name').first()).toHaveText('Yapılacak');
    },
  },
  {
    name: 'filters-draft-bar',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await statusChip(page, ctx);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('db-draft-save')).toHaveText(ctx.m.database.drafts.save);
    },
  },
  {
    name: 'filters-draft-viewer',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, ctx) => {
      await statusChip(page, ctx);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('db-draft-bar')).toContainText(ctx.m.database.drafts.onlyYou);
      await expect(page.getByTestId('db-draft-save')).toHaveCount(0);
    },
  },

  // ---- the chart view (Plan 5 Task 7) ----
  {
    name: 'chart-bar-vertical',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'tasks', seed.taskChart);
      await expect(page.getByTestId('chart-bar').first()).toBeVisible();
    },
  },
  {
    name: 'chart-bar-horizontal',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.horizontal);
      await expect(page.getByTestId('chart-bar')).toHaveCount(3);
    },
  },
  {
    name: 'chart-line',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.line);
      await expect(page.getByTestId('chart-point')).toHaveCount(3);
    },
  },
  {
    name: 'chart-donut',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.donut);
      await expect(page.getByTestId('chart-slice')).toHaveCount(3);
    },
  },
  {
    name: 'chart-number',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.number);
      await expect(page.getByTestId('chart-number')).toHaveText('97');
    },
  },
  {
    name: 'chart-stacked',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.stacked);
      await expect(page.getByTestId('chart-legend')).toBeVisible();
      await page.getByTestId('chart-svg').focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByTestId('chart-tooltip')).toBeVisible();
    },
  },
  {
    name: 'chart-settings',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.vertical);
      await page.getByTestId('chart-settings-open').click();
      await expect(page.getByRole('dialog', { name: m.database.chart.settings }).getByTestId('chart-kind')).toHaveValue('bar_v');
    },
  },
  {
    name: 'chart-empty',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.empty, 'chart-empty');
      await expect(page.getByTestId('chart-empty')).toHaveText(m.database.chart.noData);
    },
  },
  {
    name: 'chart-no-axis',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await chartPage(page, seed, 'charts', seed.chartViews.noAxis, 'chart-no-axis');
      await expect(page.getByTestId('chart-no-axis')).toHaveText(m.database.chart.noAxis);
    },
  },

  // ---- the calendar view (Plan 5 Task 13) ----
  {
    name: 'calendar-month',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await expect(page.locator(`[data-cal-day="${seed.calendarMonth}-03"]`).getByTestId('cal-more')).toBeVisible();
    },
  },
  {
    name: 'calendar-month-sunday',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await sundayWeeks(page);
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await expect(page.getByRole('columnheader').first()).toHaveAttribute('aria-label', m === tr ? 'Pazar' : 'Sunday');
    },
  },
  {
    name: 'calendar-week',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await page.getByTestId('cal-mode-week').click();
      await expect(page.getByTestId('cal-day')).toHaveCount(7);
    },
  },
  {
    name: 'calendar-overflow',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await page.locator(`[data-cal-day="${seed.calendarMonth}-03"]`).getByTestId('cal-more').click();
      await expect(page.getByTestId('cal-more-list').getByTestId('cal-more-item')).toHaveCount(5);
      await expect(page.locator(`[data-cal-day="${seed.calendarMonth}-03"]`).getByTestId('cal-more')).toHaveText(m.database.calendar.more(2));
    },
  },
  {
    name: 'calendar-no-date',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await page.getByTestId('cal-no-date-toggle').click();
      await expect(page.getByTestId('cal-no-date-panel').getByTestId('cal-no-date-row')).toHaveCount(2);
    },
  },
  {
    name: 'calendar-no-weekends',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'calendarDemo', seed.calendarViews.weekdays);
      await expect(page.getByRole('columnheader')).toHaveCount(5);
    },
  },
  {
    name: 'calendar-no-date-property',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await calendarPage(page, seed, 'calendarDemo', seed.calendarViews.noDate, 'cal-no-date-property');
      await expect(page.getByTestId('cal-no-date-property')).toContainText(m.database.calendar.chooseDate);
      await expect(page.getByTestId('cal-choose-date')).toBeVisible();
    },
  },
  {
    name: 'calendar-settings',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      await page.getByTestId('db-view-settings').click();
      await page.getByRole('menu', { name: m.database.views.settings }).getByRole('menuitem', { name: new RegExp(`^${m.database.views.layout}`) }).click();
      const layout = page.getByRole('menu', { name: m.database.views.layout });
      await expect(layout.getByRole('menuitemradio', { name: 'Bitiş' })).toHaveAttribute('aria-checked', 'true');
      await expect(layout.getByRole('menuitemcheckbox', { name: m.database.calendar.showWeekends })).toBeVisible();
    },
  },
  {
    name: 'calendar-keyboard-focus',
    who: 'owner',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'tasks', seed.taskCalendar);
      const third = page.locator(`[data-cal-day="${seed.calendarMonth}-03"]`);
      await third.getByTestId('cal-day').click();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator(`[data-cal-day="${seed.calendarMonth}-04"]`).getByTestId('cal-day')).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-testid="cal-event"]:focus')).toHaveCount(1);
    },
  },
  {
    name: 'calendar-readonly',
    who: 'member',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await calendarPage(page, seed, 'calendarDemo', seed.calendarViews.month);
      await expect(page.getByTestId('cal-event').first()).toBeVisible();
      await expect(page.getByTestId('cal-handle-end')).toHaveCount(0);
      await expect(page.getByTestId('cal-add')).toHaveCount(0);
    },
  },

  // ---- the form view (Plan 5 Task 8) ----
  {
    name: 'form-builder',
    who: 'owner',
    // A question card's property name is cut in its header; the full name is its label's placeholder.
    ellipsis: [...VIEW_TAB_ELLIPSIS, '.form-card-prop span'],
    open: async (page, { seed }) => {
      await formPage(page, seed, 'form-builder');
      await expect(page.getByTestId('form-builder-question')).toHaveCount(4);
      await expect(page.getByTestId('form-condition')).toHaveText('Durum: Engelli');
    },
  },
  {
    name: 'form-builder-condition',
    who: 'owner',
    ellipsis: [...VIEW_TAB_ELLIPSIS, '.form-card-prop span'],
    open: async (page, { seed, m }) => {
      await formPage(page, seed, 'form-builder');
      await page.getByTestId('form-condition').click();
      const menu = page.getByRole('dialog', { name: m.database.form.showWhen });
      await expect(menu.getByTestId('form-condition-answer')).toHaveCount(4);
    },
  },
  {
    name: 'form-fill',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await formPage(page, seed, 'form-fill');
      await expect(page.getByTestId('form-builder')).toHaveCount(0);
      // Engelli shows the conditional "Neden?".
      await formChoose(page, 'Durum', 'Engelli');
      await expect(page.getByRole('group', { name: 'Neden?', exact: true })).toBeVisible();
    },
  },
  {
    name: 'form-fill-error',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await formPage(page, seed, 'form-fill');
      await page.getByTestId('form-submit').click();
      await expect(page.getByTestId('form-question-error')).toHaveText(m.database.form.requiredError);
    },
  },
  {
    name: 'form-submitted',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await formPage(page, seed, 'form-fill');
      await formChoose(page, 'Durum', 'Sürüyor');
      await page.getByTestId('form-submit').click();
      await expect(page.getByTestId('form-done')).toContainText(m.database.form.submitted);
      await expect(page.getByTestId('form-another')).toHaveText(m.database.form.another);
    },
  },

  // ---- the full table (Plan 5 Task 5) ----
  {
    name: 'table-full',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tasks');
      await expect(page.getByTestId('db-table').locator('table.nowrap.vlines')).toBeVisible();
      await expect(page.getByTestId('db-table').locator('tbody tr[data-row]')).toHaveCount(8);
    },
  },
  {
    name: 'table-wrapped',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tableDemo', seed.tableViews.wrapped);
      await expect(page.getByTestId('db-table').locator('table.wrap')).toBeVisible();
    },
  },
  {
    name: 'table-frozen',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tableDemo', seed.tableViews.frozen);
      const second = page.getByTestId('db-table').locator('thead th[data-property]').nth(1);
      await expect(second).toHaveClass(/db-frozen/);
      const x = (await second.boundingBox())!.x;
      await page.getByTestId('db-table').evaluate((el) => (el.scrollLeft = 300));
      await expect.poll(async () => Math.round((await page.getByTestId('db-table').locator('thead th[data-property]').nth(3).boundingBox())!.x)).toBeLessThan(Math.round(x) + 400);
      expect(Math.round((await second.boundingBox())!.x)).toBe(Math.round(x));
    },
  },
  {
    name: 'table-grouped',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tableDemo', seed.tableViews.grouped);
      const groups = page.getByTestId('db-tgroup');
      await expect(groups).toHaveCount(3);
      await groups.first().getByTestId('db-tgroup-toggle').click();
      await expect(groups.first().getByTestId('db-tgroup-toggle')).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByTestId('db-tgroup-calcs').first()).toBeVisible();
    },
  },
  {
    name: 'table-calculations',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await tablePage(page, seed, 'tableDemo', seed.tableViews.calculations);
      const calc = page.getByTestId('db-calcs').locator(`[data-property="${await page.getByTestId('db-table').locator('thead th[data-property]').nth(2).getAttribute('data-property')}"]`);
      await calc.getByTestId('db-calc').click();
      await expect(page.getByRole('menu').getByRole('menuitemradio', { name: m.database.tableView.none })).toBeVisible();
    },
  },
  {
    name: 'table-large',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'bigTable');
      const view = page.getByTestId('page-view');
      // Mid-scroll: about row 1,500 (rows load as the window reaches them; no more than 80 are drawn).
      await view.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
      await expect(page.getByTestId('db-table').locator('tbody tr.db-placeholder')).toHaveCount(0, { timeout: 30_000 });
      expect(await page.getByTestId('db-table').locator('tbody tr[data-row]').count()).toBeLessThanOrEqual(80);
    },
  },
  {
    name: 'table-subitems',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tableDemo');
      const toggle = page.getByTestId('db-subitem-toggle').first();
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('db-table').locator('tbody tr[data-row]')).toHaveCount(10);
    },
  },
  {
    name: 'table-keyboard-focus',
    who: 'owner',
    ellipsis: TABLE_ELLIPSIS,
    open: async (page, { seed }) => {
      await tablePage(page, seed, 'tasks');
      const title = page.getByTestId('db-table').locator('tbody tr[data-row]').first().locator('th[data-property="title"] [data-testid="db-cell-value"]');
      await title.focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowDown');
      await expect(page.locator('[data-testid="db-table"] tbody [data-nav]:focus')).toHaveCount(1);
    },
  },

  // ---- the board and list views (Plan 5 Task 6) ----
  {
    name: 'board',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'tasks', seed.taskBoard);
      await expect(page.getByTestId('board-card')).toHaveCount(8);
      await expect(page.getByTestId('board-column-head')).toHaveCount(3);
    },
  },
  {
    name: 'board-colored-columns',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.colored);
      await expect(page.locator('.board-cell.tone-blue').first()).toBeVisible();
      await expect(page.locator('.board-cell.tone-default').first()).toBeVisible();
    },
  },
  {
    name: 'board-card-preview-content',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.content);
      await expect(page.locator('[data-testid="board-card-preview"][data-kind="content"]').first()).toContainText('Hedef');
      await expect(page.locator('[data-testid="board-card-preview"][data-kind="content"]')).toHaveCount(3);
    },
  },
  {
    name: 'board-card-preview-cover',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.cover);
      await expect(page.locator('[data-testid="board-card-preview"][data-kind="fill"]')).toHaveCount(2);
      const image = page.locator('[data-testid="board-card-preview"][data-kind="image"] img');
      await expect(image).toHaveCount(1);
      await expect.poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    },
  },
  {
    name: 'board-large-cards',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.large);
      await expect(page.locator('.board.size-large')).toBeVisible();
      await expect.poll(async () => Math.round((await page.getByTestId('board-column').first().boundingBox())!.width)).toBe(320);
    },
  },
  {
    name: 'board-swimlanes',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.swimlanes);
      await expect(page.getByTestId('board-lane')).toHaveCount(3);
      await page.getByTestId('board-lane-toggle').last().click();
      await expect(page.getByTestId('board-lane-toggle').last()).toHaveAttribute('aria-expanded', 'false');
    },
  },
  {
    name: 'board-hidden-groups',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.hidden);
      await expect(page.getByTestId('board-hidden-group')).toHaveText(['Kapalı']);
    },
  },
  {
    name: 'board-ungrouped',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.ungrouped, 'board-ungrouped');
      await expect(page.getByTestId('board-ungrouped')).toContainText(m.database.boardView.ungrouped);
    },
  },
  {
    name: 'board-column-menu',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.colored);
      await page.getByTestId('board-column-menu').first().click();
      const menu = page.getByRole('menu');
      await menu.getByRole('menuitem', { name: m.database.boardView.calculate }).click();
      await expect(menu.getByRole('menuitemradio', { name: m.database.boardView.none })).toBeVisible();
    },
  },
  {
    name: 'board-readonly',
    who: 'member',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'readonlyDb', seed.readonlyBoard);
      await expect(page.getByTestId('board-card')).toHaveCount(2);
      await expect(page.getByTestId('board-column-menu')).toHaveCount(0);
      await expect(page.getByTestId('board-column-add')).toHaveCount(0);
      await expect(page.getByTestId('board-add-card')).toHaveCount(0);
    },
  },
  {
    name: 'list',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'tasks', seed.taskList, 'db-list-row');
      await expect(page.getByTestId('db-list-row')).toHaveCount(8);
    },
  },
  {
    name: 'list-grouped',
    who: 'owner',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'boardDemo', seed.boardViews.listGrouped, 'db-list-row');
      await expect(page.getByTestId('db-list-group')).toHaveCount(4);
    },
  },

  // ---- the gallery (Plan 5 Task 12) ----
  {
    name: 'gallery',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed, phone }) => {
      await galleryPage(page, seed, 'tasks', seed.taskGallery);
      // A phone draws the cards of the screen only (one wide column, a window of them).
      if (phone) await expect(page.getByTestId('gallery-card').first()).toBeVisible();
      else await expect(page.getByTestId('gallery-card')).toHaveCount(8);
      await expect(page.getByTestId('gallery-content').first()).toBeVisible();
    },
  },
  {
    name: 'gallery-cover',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed, phone }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.cover);
      if (phone) {
        await expect(page.getByTestId('gallery-preview').first()).toBeVisible();
        return;
      }
      await expect(page.locator('[data-testid="gallery-preview"][data-kind="image"] img')).toHaveCount(1);
      await expect(page.locator('[data-testid="gallery-preview"][data-kind="fill"]')).toHaveCount(4);
    },
  },
  {
    name: 'gallery-files-fit',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.files);
      await expect(page.locator('.gallery-card-preview.fit img')).toHaveCount(3);
    },
  },
  {
    name: 'gallery-small',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.small);
      await expect(page.getByTestId('gallery')).toHaveClass(/size-small/);
    },
  },
  {
    name: 'gallery-large',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.large);
      await expect(page.getByTestId('gallery')).toHaveClass(/size-large/);
      await expect(page.getByTestId('gallery-content').first()).toBeVisible();
    },
  },
  {
    name: 'gallery-no-title',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.noTitle);
      await expect(page.getByTestId('gallery-card-title')).toHaveCount(0);
    },
  },
  {
    name: 'gallery-grouped',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'galleryDemo', seed.galleryViews.grouped);
      await expect(page.getByTestId('gallery-group')).toHaveCount(3);
    },
  },
  {
    name: 'gallery-layout-menu',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await galleryPage(page, seed, 'tasks', seed.taskGallery);
      await page.getByTestId('db-view-settings').click();
      await page.getByRole('menuitem', { name: new RegExp(`^${m.database.views.layout}`) }).click();
      const menu = page.getByRole('menu', { name: m.database.views.layout });
      await expect(menu.getByRole('menuitemradio', { name: m.database.galleryView.content, exact: true })).toHaveAttribute('aria-checked', 'true');
      await expect(menu.getByRole('menuitemcheckbox', { name: m.database.galleryView.showTitle })).toBeVisible();
    },
  },
  {
    name: 'gallery-empty',
    who: 'owner',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed, m }) => {
      await page.goto(`/p/${seed.galleryDemo}?v=${encodeURIComponent(seed.galleryViews.empty)}`);
      await appLoaded(page);
      await expect(page.getByTestId('page-title')).toHaveText(TITLES.galleryDemo);
      await expect(page.getByTestId('gallery-empty')).toHaveText(m.database.galleryView.empty);
    },
  },
  {
    name: 'gallery-readonly',
    who: 'member',
    ellipsis: GALLERY_ELLIPSIS,
    open: async (page, { seed }) => {
      await galleryPage(page, seed, 'readonlyDb', seed.readonlyGallery);
      await expect(page.getByTestId('gallery-card')).toHaveCount(2);
      await expect(page.getByTestId('db-new-row')).toHaveCount(0);
      await expect(page.getByTestId('gallery-add-row')).toHaveCount(0);
    },
  },

  // ---- the property menu, type settings, formula editor and history (Plan 4 Task 11) ----
  {
    name: 'database-add-property',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.getByTestId('db-add-property').click();
      await expect(page.getByRole('listbox', { name: m.database.menu.add }).getByRole('option')).toHaveCount(21);
    },
  },
  {
    name: 'database-property-menu',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Bitiş');
      await expect(menu.getByTestId('date-settings')).toBeVisible();
      await menu.getByTestId('property-type').click();
      await expect(page.getByRole('listbox', { name: ctx.m.database.menu.type }).getByRole('option')).toHaveCount(22);
    },
  },
  {
    name: 'database-type-change-confirm',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Not');
      await menu.getByTestId('property-type').click();
      await page.getByRole('listbox', { name: ctx.m.database.menu.type }).getByRole('option', { name: ctx.m.database.types.select, exact: true }).click();
      await expect(page.getByTestId('property-confirm')).toContainText(ctx.m.database.menu.typeText('Not', ctx.m.database.types.select));
    },
  },
  {
    name: 'database-options-editor',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Aşama');
      const editor = menu.getByTestId('options-editor');
      await expect(editor.locator('.db-opt-row')).toHaveCount(3);
      // The seed's status options are the server's defaults (Turkish data in either language).
      const first = 'Başlanmadı';
      await editor.getByRole('button', { name: ctx.m.database.options.edit(first), exact: true }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.database.options.edit(first) }).getByRole('radio')).toHaveCount(10);
    },
  },
  {
    name: 'database-number-settings',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Puan');
      await expect(menu.getByTestId('number-settings').getByRole('radio')).toHaveCount(10);
    },
  },
  {
    name: 'database-formula-editor',
    who: 'owner',
    open: async (page, ctx) => {
      const editor = await formulaEditor(page, ctx);
      await expect(editor.getByTestId('formula-status')).toHaveText(ctx.m.database.formula.result(ctx.m.database.formula.types.number!));
      await expect(editor.locator('.db-fx-chip')).toHaveText('prop("Puan")');
    },
  },
  {
    name: 'database-formula-error',
    who: 'owner',
    open: async (page, ctx) => {
      const editor = await formulaEditor(page, ctx);
      await editor.getByTestId('formula-input').fill('prop("Yok") + 1');
      await expect(editor.getByTestId('formula-status')).toHaveText(ctx.m.database.formulaErrors.unknown_property('Yok'));
    },
  },
  {
    name: 'database-relation-settings',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.getByTestId('db-add-property').click();
      await page.getByRole('listbox', { name: m.database.menu.add }).getByRole('option', { name: m.database.types.relation, exact: true }).click();
      const form = page.getByRole('dialog', { name: m.database.types.relation });
      await form.getByRole('combobox', { name: m.database.relation.target }).selectOption({ label: TITLES.projects });
      await form.getByRole('switch', { name: m.database.relation.showOn(TITLES.projects) }).check();
      await expect(form.getByRole('textbox', { name: m.database.relation.partnerName(TITLES.projects) })).toBeVisible();
    },
  },
  // ---- two-way relations after the fact (Plan 5 Task 9b) ----
  {
    name: 'relation-two-way-toggle',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Proje');
      const r = ctx.m.database.relation;
      const toggle = menu.getByRole('switch', { name: r.showOn(TITLES.projects) });
      await expect(toggle).toBeChecked();
      await expect(toggle).toBeEnabled();
      await expect(menu.getByRole('textbox', { name: r.partnerName(TITLES.projects) })).toHaveValue('Görevler');
    },
  },
  {
    name: 'relation-two-way-off-confirm',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Proje');
      const r = ctx.m.database.relation;
      const toggle = menu.getByRole('switch', { name: r.showOn(TITLES.projects) });
      await expect(toggle).toBeEnabled();
      // Opens the confirm only; nothing is switched off (the seed stays as it is).
      await toggle.click();
      const confirm = page.getByRole('dialog', { name: r.twoWay });
      await expect(confirm.getByTestId('property-confirm')).toContainText(r.offText('Görevler', TITLES.projects));
      await expect(confirm.getByTestId('property-confirm').getByRole('button', { name: r.remove, exact: true })).toBeVisible();
    },
  },
  {
    name: 'database-rollup-settings',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await propertyMenu(page, ctx, 'Proje sayısı');
      await expect(menu.getByTestId('rollup-settings').getByRole('combobox', { name: ctx.m.database.rollup.calculate })).toHaveValue('count');
    },
  },
  {
    name: 'database-history',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await databaseHistory(page, ctx, 'tasks', 8);
      await panel.locator('.history-row').first().click();
      await expect(page.getByTestId('db-version-preview')).toContainText(ctx.m.database.history.rows(8));
    },
  },
  {
    name: 'database-history-empty',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await databaseHistory(page, ctx, 'emptyDb', 0);
      await expect(panel.getByTestId('history-empty')).toHaveText(ctx.m.database.history.empty);
    },
  },

  // ---- databases inside pages (Plan 5 Task 10) ----
  { name: 'inline-database', who: 'owner', open: async (page, ctx) => void (await inlineBlock(page, ctx, 'inline')) },
  {
    name: 'inline-database-board',
    who: 'owner',
    open: async (page, ctx) => {
      const block = await inlineBlock(page, ctx, 'inline');
      await block.getByRole('tab', { name: 'Pano' }).click();
      await expect(block.getByRole('tab', { name: 'Pano' })).toHaveAttribute('aria-selected', 'true');
      // The tap put the caret in the page text and raised the keyboard bar over the board: put it away.
      if (ctx.phone) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    },
  },
  {
    name: 'linked-view',
    who: 'owner',
    open: async (page, ctx) => {
      const block = await inlineBlock(page, ctx, 'linked');
      await expect(block.getByTestId('db-embed-source')).toHaveText(`↗ ${TITLES.tasks}`);
    },
  },
  {
    name: 'linked-view-picker',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type('/');
      const menu = page.getByTestId('suggestion-menu');
      await expect(menu).toBeVisible();
      await page.keyboard.type(ctx.m.editor.slash.items.linkedView.title);
      await expect(menu.getByRole('option').first()).toContainText(ctx.m.editor.slash.items.linkedView.title);
      await page.keyboard.press('Enter');
      const picker = page.getByTestId('linked-view-picker');
      await expect(picker.locator(`[role="option"][data-page-id="${ctx.seed.tasks}"]`)).toBeVisible();
      await expect(picker.getByRole('combobox', { name: ctx.m.database.inline.pickerSearch })).toBeFocused();
    },
  },
  {
    name: 'inline-database-no-access',
    who: 'member',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'noAccessSummary', 'Bütçe özeti aşağıda.');
      const block = page.getByTestId('database-block');
      await expect(block.getByTestId('db-no-access')).toHaveText(ctx.m.database.inline.noAccess, { timeout: 15_000 });
      await expect(block).not.toContainText('Kapalı Bütçe');
    },
    // The linked view is hidden from the member, who may edit the page: the block asks for a link of
    // its own (refused as missing, the database being hidden too), then reads the database: missing.
    expected: [/^404 GET \/api\/linked-views\/[0-9a-f-]{36}$/, /^404 POST \/api\/linked-views$/, /^404 GET \/api\/databases\/[0-9a-f-]{36}$/],
  },
  {
    name: 'inline-database-trashed',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'trashedSummary', 'Eski liste kaldırıldı.');
      await expect(page.getByTestId('database-block').getByTestId('db-trashed')).toHaveText(ctx.m.database.inline.trashed, { timeout: 15_000 });
    },
  },
  {
    name: 'inline-database-elsewhere',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'elsewhere', 'Buraya yapıştırılan blok:');
      const prompt = page.getByTestId('database-block').getByTestId('db-elsewhere');
      await expect(prompt).toContainText(ctx.m.database.inline.elsewhere, { timeout: 15_000 });
      await expect(prompt.getByRole('button', { name: ctx.m.database.inline.toLinked })).toBeVisible();
    },
  },
  {
    name: 'block-menu-turn-into-database',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await tableMenu(page, ctx);
      await expect(menu.getByRole('menuitem', { name: ctx.m.editor.blockMenu.turnIntoDatabase })).toBeVisible();
    },
  },
  {
    name: 'table-to-database-progress',
    who: 'owner',
    open: async (page, ctx) => {
      const menu = await tableMenu(page, ctx);
      // The first import is held, so the progress line stays.
      await page.route('**/api/databases/*/rows/import', () => undefined);
      await menu.getByRole('menuitem', { name: ctx.m.editor.blockMenu.turnIntoDatabase }).click();
      await expect(page.getByTestId('table-conversion')).toHaveText(ctx.m.database.inline.converting(0, 2));
    },
  },

  // ---- the page body (Plan 3 Task 5) ----
  { name: 'page-editor', who: 'owner', open: (page, { seed }) => editorPage(page, seed, 'editor', 'Proje notları') },
  {
    name: 'page-editor-readonly',
    who: 'guest',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'shared', 'Proje notları');
      // The phone header shows the chip as an icon with the text as its name.
      if (ctx.phone) await expect(page.getByTestId('read-only-chip')).toHaveAccessibleName(ctx.m.topbar.readOnly);
      else await expect(page.getByTestId('read-only-chip')).toHaveText(ctx.m.topbar.readOnly);
    },
  },
  {
    name: 'page-locked',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'locked', 'Bu not');
      await expect(page.getByTestId('lock-banner')).toContainText(ctx.m.editor.locked);
    },
  },
  {
    name: 'page-menu-style',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'editor', 'Proje notları');
      await page.getByTestId('topbar').getByRole('button', { name: ctx.m.topbar.more }).click();
      const menu = page.getByRole('menu', { name: TITLES.editor });
      await expect(menu.getByRole('menuitemradio', { name: ctx.m.topbar.fonts.serif })).toBeVisible();
      await expect(menu.getByRole('menuitemcheckbox', { name: ctx.m.topbar.smallText })).toBeVisible();
    },
  },
  {
    name: 'page-reconnecting',
    who: 'owner',
    open: async (page, ctx) => {
      // Every room socket closes at once: the page keeps trying and says so.
      await page.routeWebSocket('**/api/rooms/**', (ws) => ws.close());
      await seededPage(page, ctx.seed, 'editor');
      await expect(page.getByTestId('room-reconnecting')).toHaveText(ctx.m.editor.reconnecting);
    },
  },
  // ---- block types (Plan 3 Task 6) ----
  { name: 'page-all-blocks', who: 'owner', open: (page, ctx) => allBlocksPage(page, ctx) },
  { name: 'page-media', who: 'owner', open: (page, ctx) => mediaPage(page, ctx) },
  {
    name: 'image-fullscreen',
    who: 'owner',
    open: async (page, ctx) => {
      await mediaPage(page, ctx);
      const image = page.getByTestId('editor-body').locator('.bn-block-content[data-content-type="image"]');
      await image.hover();
      await image.getByRole('button', { name: ctx.m.editor.media.fullScreen }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.editor.media.viewer }).getByRole('img')).toBeVisible();
    },
  },
  {
    name: 'code-language-picker',
    who: 'owner',
    open: async (page, ctx) => {
      await allBlocksPage(page, ctx);
      const code = page.getByTestId('editor-body').locator('.bn-block-content[data-content-type="codeBlock"]').first();
      await code.hover();
      await code.getByRole('button', { name: `${ctx.m.editor.code.language}: TypeScript` }).click();
      await expect(page.getByPlaceholder(ctx.m.editor.code.searchLanguage)).toBeFocused();
      await expect(page.getByRole('option', { name: 'TypeScript' })).toBeVisible();
      // The pointer leaves the block, so the side menu it showed goes away.
      await page.mouse.move(4, 4);
      await expect(page.locator('.bn-side-menu').first()).toBeHidden();
    },
  },
  // ---- presence and find in page (Plan 3 Task 11) ----
  { name: 'presence', who: 'owner', open: (page, ctx) => presencePage(page, ctx) },
  {
    name: 'find-bar',
    who: 'owner',
    open: async (page, { seed, m }) => {
      await editorPage(page, seed, 'editor', 'Proje notları');
      await page.getByTestId('editor-body').locator('.bn-inline-content').first().click();
      await page.keyboard.press(`${await modKey(page)}+f`);
      await expect(page.getByTestId('find-bar').getByRole('searchbox', { name: m.find.placeholder })).toBeFocused();
      await page.keyboard.type('not');
      await expect(page.getByTestId('find-count')).toHaveText('1/3');
      // Every match painted (the editor redraws text when it loses the focus to the bar; the count follows).
      await expect
        .poll(() => page.evaluate(() => [...(CSS.highlights.get('ern-find') ?? [])].map((r) => r.toString().toLocaleLowerCase('tr-TR'))))
        .toEqual(['not', 'not', 'not']);
    },
  },
  // ---- version history (Plan 3 Task 10) ----
  {
    name: 'history-panel',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await historyPanel(page, ctx);
      // The older version, shown read-only in the editor.
      await panel.locator('.history-row').nth(1).click();
      await expect(page.getByTestId('editor-body')).toContainText('Birinci sürüm: taslak.');
    },
  },
  {
    name: 'history-changes',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await historyPanel(page, ctx);
      await panel.getByRole('checkbox', { name: ctx.m.history.showChanges }).check();
      await panel.locator('.history-row').first().click();
      await expect(page.getByTestId('editor-body').locator('.ern-diff-removed').first()).toBeVisible();
      await expect(page.getByTestId('editor-body').locator('.ern-diff-added').first()).toBeVisible();
    },
  },
  {
    name: 'history-restore-confirm',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await historyPanel(page, ctx);
      await panel.locator('.history-row').nth(1).click();
      // The chosen version is drawn: BlockNote dims a loading editor (.bn-loading, 40% opacity),
      // which axe read as low contrast when the capture came first (Task 8 review M9).
      await expect(page.getByTestId('history-status')).not.toBeEmpty();
      await expect(page.locator('.bn-editor.bn-loading')).toHaveCount(0);
      await panel.getByRole('button', { name: ctx.m.history.restore }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.history.confirm })).toBeVisible();
      await expect(page.locator('.bn-editor.bn-loading')).toHaveCount(0);
    },
  },
  {
    name: 'history-empty',
    who: 'owner',
    open: async (page, ctx) => {
      await seededPage(page, ctx.seed, 'historyEmpty');
      await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
      await topbarAction(page, ctx.m, 'history');
      await expect(page.getByTestId('history-panel')).toContainText(ctx.m.history.empty);
    },
  },
  // ---- editor menus (Plan 3 Task 7) ----
  {
    name: 'slash-menu',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type('/');
      const menu = page.getByTestId('suggestion-menu');
      await expect(menu.getByRole('group', { name: ctx.m.editor.slash.groups.basic })).toBeVisible();
      await page.mouse.move(4, 4);
    },
  },
  // ---- comments in the editor (Plan 6 Task 4) ----
  {
    name: 'comment-composer',
    who: 'owner',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await selectInLine(page, 'Yorumlu toplantı', 'notları');
      await page.locator('.ern-toolbar').getByRole('button', { name: ctx.m.comments.comment, exact: true }).click();
      await expect(page.getByTestId('comment-composer').locator('[contenteditable="true"]')).toBeVisible();
    },
  },
  {
    name: 'comment-thread-open',
    who: 'owner',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await page.getByTestId('editor-body').locator('.bn-thread-mark:not([data-orphan="true"])', { hasText: 'toplantı' }).first().click();
      const thread = page.getByTestId('comment-thread');
      await expect(thread).toContainText('Toplantı tarihini netleştirelim.');
      await expect(thread).toContainText('Perşembe uygun mu?');
      await expect(thread.locator('.bn-comment-reaction')).toBeVisible();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'comment-thread-resolved',
    who: 'owner',
    open: async (page, ctx) => {
      // A thread on a line of its own in this cell's "Çözülecek yorumlar", resolved: it stays open, with its menu.
      await cellCommentPage(page, ctx, 'scratch', 'Çözülecek cümle');
      const word = ctx.cell.replace(/[^a-z0-9]/gi, '');
      await page.getByTestId('editor-body').locator('.bn-inline-content').last().click();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.type(`Hücre ${word} satırı`);
      await selectInLine(page, `Hücre ${word}`, word);
      await page.locator('.ern-toolbar').getByRole('button', { name: ctx.m.comments.comment, exact: true }).click();
      await page.getByTestId('comment-composer').locator('[contenteditable="true"]').click();
      await page.keyboard.type(ctx.m.comments.resolve);
      await page.keyboard.press('Enter');
      // Sent once the composer closes: the mark shows a moment before (the room's copy), and the send's
      // last step (the caret after the text) would close a thread clicked open meanwhile.
      await expect(page.getByTestId('comment-composer')).toHaveCount(0);
      const mark = page.getByTestId('editor-body').locator('.bn-thread-mark:not([data-orphan="true"])', { hasText: word });
      await mark.click();
      const thread = page.getByTestId('comment-thread');
      const first = thread.locator('.bn-thread-comment').first();
      await first.hover();
      await first.getByRole('button', { name: ctx.m.comments.resolve }).click();
      await expect(thread).toHaveAttribute('data-resolved', 'true');
      await expect(thread).toContainText(ctx.m.comments.resolvedBy(OWNER.name));
      await thread.getByRole('button', { name: ctx.m.comments.threadMenu }).click();
      await expect(page.getByRole('menuitem', { name: ctx.m.comments.reopen })).toBeVisible();
    },
  },
  {
    name: 'comment-block-badge',
    who: 'owner',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await page.getByTestId('block-comment-badge').click();
      await expect(page.getByTestId('block-comment-popover').getByTestId('comment-thread')).toContainText('Bu görsel kapakta kullanılsın.');
    },
  },
  {
    name: 'comment-reaction-picker',
    who: 'owner',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await selectInLine(page, 'Son satır', 'satır');
      await page.locator('.ern-toolbar').getByRole('button', { name: ctx.m.comments.addReaction, exact: true }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.comments.addReaction }).locator('.emoji-cell').first()).toBeVisible();
    },
  },
  {
    name: 'comment-viewer',
    who: 'guest',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await page.getByTestId('editor-body').locator('.bn-thread-mark:not([data-orphan="true"])', { hasText: 'toplantı' }).first().click();
      const thread = page.getByTestId('comment-thread');
      await expect(thread).toContainText('Toplantı tarihini netleştirelim.');
      await expect(thread.locator('.bn-thread-composer')).toHaveCount(0);
      await page.mouse.move(4, 4);
    },
  },
  // ---- the comments panel, discussions, margin and property comments (Plan 6 Task 5) ----
  { name: 'comments-panel-open', who: 'owner', open: async (page, ctx) => void (await commentsPanelOf(page, ctx, 'commentsPanel', 'Yorum paneli toplantı')) },
  {
    name: 'comments-panel-resolved',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await commentsPanelOf(page, ctx, 'commentsPanel', 'Yorum paneli toplantı');
      await panel.getByTestId('comments-tab-resolved').click();
      await expect(panel.getByTestId('comments-panel-thread')).toHaveCount(1);
      await expect(panel.getByTestId('comments-panel-thread')).toContainText(ctx.m.comments.resolvedBy(OWNER.name));
    },
  },
  {
    name: 'comments-panel-orphan',
    who: 'owner',
    open: async (page, ctx) => {
      const panel = await commentsPanelOf(page, ctx, 'commentsOrphan', 'Metin bir ajan');
      await expect(panel.getByTestId('comments-panel-orphans')).toContainText(ctx.m.commentsPanel.contextDeleted);
      await expect(panel.getByTestId('comments-panel-quote')).toHaveText('“birazdan”');
    },
  },
  {
    name: 'page-discussion',
    who: 'member',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'commentsPanel', 'Yorum paneli toplantı');
      const discussion = page.getByTestId('page-discussion');
      await expect(discussion.getByTestId('comment-thread')).toContainText('Gelecek hafta ben yazarım.');
      await expect(discussion.getByTestId('page-discussion-add')).toBeVisible();
    },
  },
  {
    // The threads beside the text need a page area of 1,180 px and more.
    name: 'comments-margin',
    who: 'owner',
    widths: [1920],
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'commentsPanel', 'Yorum paneli toplantı');
      const margin = page.getByTestId('comment-margin');
      await expect(margin.locator('.ern-margin-thread')).toHaveCount(2);
      await expect(margin).toContainText('Paylaştım, teşekkürler.');
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'comments-minimal',
    who: 'owner',
    open: async (page, ctx) => {
      await commentsPage(page, ctx);
      await expect(page.getByTestId('comment-bubble')).toHaveCount(1);
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'customize-page',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'commentsPanel', 'Yorum paneli toplantı');
      await page.getByTestId('topbar').getByRole('button', { name: ctx.m.topbar.more }).click();
      await page.getByRole('menuitem', { name: ctx.m.topbar.customize }).click();
      const dialog = page.getByRole('dialog', { name: ctx.m.topbar.customize });
      await expect(dialog.getByTestId('customize-comments-top')).toHaveValue('show');
      await expect(dialog.getByTestId('customize-comments-inline')).toHaveValue('margin');
    },
  },
  {
    name: 'row-property-comment',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'commentsRow', '');
      const button = page.locator(`.row-prop[data-property="${ctx.seed.commentsDurum}"]`).getByTestId('property-comment-button');
      await expect(button).toHaveText('1');
      await button.click();
      await expect(page.getByTestId('property-comment-popover').getByTestId('comment-thread')).toContainText('Durum hâlâ doğru mu?');
    },
  },
  {
    name: 'peek-comments',
    who: 'owner',
    open: async (page, ctx) => {
      await page.goto(`/p/${ctx.seed.commentsDb}?peek=${ctx.seed.commentsRow}`);
      const peek = page.getByTestId('peek');
      await expect(peek.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
      await expect(peek.getByTestId('peek-comments')).toContainText('2');
      await peek.getByTestId('peek-comments').click();
      await expect(peek.getByTestId('comments-panel').getByTestId('comments-panel-thread')).toHaveCount(2);
      await expect(peek.getByTestId('page-discussion')).toContainText('Bu görevi cuma bitirelim.');
    },
  },
  // ---- the button block (Plan 6 Task 11) ----
  {
    name: 'button-block',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'buttonPage', 'Yeni toplantı notu');
      const button = page.getByTestId('editor-body').getByTestId('button-block');
      await expect(button).toContainText('Toplantı notu');
      await expect(button).not.toHaveAttribute('aria-disabled', 'true');
      // The gear shows on hover; the pointer then goes off the blocks.
      await button.hover();
      await expect(page.getByTestId('editor-body').getByTestId('button-gear')).toBeVisible();
    },
  },
  {
    name: 'button-settings',
    who: 'owner',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'buttonPage', 'Yeni toplantı notu');
      const body = page.getByTestId('editor-body');
      await body.getByTestId('button-block').hover();
      await body.getByTestId('button-gear').click();
      const settings = page.getByTestId('button-settings');
      await expect(settings).toBeVisible();
      await expect(settings.getByTestId('button-blocks-editor')).toContainText('Gündem');
      await expect(settings.getByTestId('button-blocks-editor').locator('img')).toBeVisible();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'button-disabled',
    who: 'guest',
    open: async (page, ctx) => {
      await editorPage(page, ctx.seed, 'buttonPage', 'Yeni toplantı notu');
      const body = page.getByTestId('editor-body');
      await expect(body.getByTestId('button-block')).toHaveAttribute('aria-disabled', 'true');
      await expect(body.getByTestId('button-block')).toHaveAttribute('title', ctx.m.editor.button.disabled);
      await expect(body.getByTestId('button-gear')).toHaveCount(0);
    },
  },
  {
    name: 'slash-button',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type(`/${ctx.m.editor.slash.items.button.title.toLocaleLowerCase(ctx.m === tr ? 'tr' : 'en')}`);
      const menu = page.getByTestId('suggestion-menu');
      await expect(menu.getByRole('option').first()).toContainText(ctx.m.editor.slash.items.button.title);
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'slash-menu-colors',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type('/');
      const menu = page.getByTestId('suggestion-menu');
      await expect(menu).toBeVisible();
      // The last row (PageDown): the colours group scrolls into view.
      await page.keyboard.press('PageDown');
      await expect(menu.getByRole('group', { name: ctx.m.editor.slash.groups.colors })).toBeInViewport();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'block-menu',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Toplantı notları burada duruyor.');
      await page.getByTestId('editor-body').locator('.bn-block-content', { hasText: 'Toplantı notları' }).hover();
      await page.locator('.bn-side-menu .ern-side-handle').click();
      const menu = page.getByRole('dialog', { name: ctx.m.editor.blockMenu.label });
      await expect(menu.getByRole('textbox', { name: ctx.m.editor.blockMenu.search })).toBeFocused();
      await menu.getByRole('menuitem', { name: ctx.m.editor.blockMenu.turnInto }).click();
      await expect(page.getByRole('menu', { name: ctx.m.editor.blockMenu.turnInto })).toBeVisible();
    },
  },
  {
    // Leaving a page whose edit the room has not confirmed while it is not connected (F2): the
    // sockets reach the room until the test closes the page's one after an edit; the reconnects
    // then reach nothing (no network error), so the room stays "reconnecting".
    name: 'leave-confirm',
    who: 'owner',
    open: async (page, ctx) => {
      const sockets: WebSocketRoute[] = [];
      let cut = false;
      await page.routeWebSocket('**/api/rooms/**', (ws) => {
        sockets.push(ws);
        if (!cut) ws.connectToServer();
      });
      await menusPage(page, ctx, 'Toplantı notları burada duruyor.');
      await page.keyboard.type(' Ek');
      cut = true;
      await sockets.at(-1)!.close({ code: 4000, reason: 'sweep' });
      await expect(page.getByTestId('room-reconnecting')).toBeVisible();
      await page.keyboard.press('Control+KeyT');
      await expect(page.getByRole('dialog', { name: ctx.m.unsynced.title })).toBeVisible();
    },
  },
  {
    name: 'selection-toolbar',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Toplantı notları burada duruyor.');
      await page.getByTestId('editor-body').getByText('Toplantı notları burada duruyor.').dblclick();
      const bar = page.locator('.ern-toolbar');
      await expect(bar.getByRole('button', { name: ctx.m.editor.toolbar.bold, exact: true })).toBeVisible();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'mention-menu',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type('@');
      const menu = page.getByTestId('suggestion-menu');
      await expect(menu.getByRole('group', { name: ctx.m.editor.mention.people })).toBeVisible();
      await expect(menu.getByRole('group', { name: ctx.m.editor.mention.dates })).toBeAttached();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'url-paste-menu',
    who: 'owner',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Bağlantı yapıştırılacak satır:');
      await page.getByTestId('editor-body').evaluate((el) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'https://example.test/rapor');
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      const menu = page.getByRole('menu', { name: ctx.m.editor.paste.label });
      await expect(menu.getByRole('menuitem', { name: ctx.m.editor.paste.keepLink })).toBeFocused();
      await page.mouse.move(4, 4);
    },
  },
  {
    name: 'icon-picker-emoji',
    who: 'owner',
    open: async (page, { m, seed }) => {
      await seededPage(page, seed, 'plan');
      await page.getByRole('button', { name: m.emoji.title, exact: true }).click();
      const picker = page.getByRole('dialog', { name: m.emoji.title });
      await expect(picker.getByRole('tab', { name: m.emoji.tabs.emoji })).toHaveAttribute('aria-selected', 'true');
      // The named emoji data has loaded: its category groups are there.
      await expect(picker.getByRole('group').nth(1)).toBeAttached();
    },
  },
  {
    name: 'icon-picker-icons',
    who: 'owner',
    open: async (page, { m, seed }) => {
      await seededPage(page, seed, 'plan');
      await page.getByRole('button', { name: m.emoji.title, exact: true }).click();
      const picker = page.getByRole('dialog', { name: m.emoji.title });
      await picker.getByRole('tab', { name: m.emoji.tabs.icons }).click();
      await expect(picker.getByRole('radio', { name: m.emoji.default })).toHaveAttribute('aria-checked', 'true');
      await expect(picker.locator('svg.ern-lucide').nth(20)).toBeVisible();
    },
  },
  {
    name: 'cover-picker-upload',
    who: 'owner',
    open: async (page, ctx) => {
      await mediaPage(page, ctx);
      await page.getByTestId('page-cover').hover();
      await page.getByRole('button', { name: ctx.m.page.changeCover }).click();
      const picker = page.getByRole('dialog', { name: ctx.m.cover.title });
      await picker.getByRole('tab', { name: ctx.m.cover.tabs.upload }).click();
      await expect(picker.getByRole('button', { name: ctx.m.emoji.uploadImage })).toBeVisible();
    },
  },
  {
    name: 'page-menu',
    who: 'owner',
    open: async (page, { m, seed }) => {
      await seededPage(page, seed, 'plan');
      await page.getByTestId('topbar').getByRole('button', { name: m.topbar.more }).click();
      await expect(page.getByRole('menu', { name: 'Ekip Planı' })).toBeVisible();
    },
  },
  {
    name: 'row-menu',
    who: 'owner',
    open: async (page, { m, seed }) => {
      await seededPage(page, seed, 'plan');
      await hoverButton(page, await pageRow(page, 'İş Ağacı 🧪'), m.sidebar.more);
      await expect(page.getByRole('menu', { name: 'İş Ağacı 🧪' })).toBeVisible();
    },
  },
  {
    name: 'teamspace-menu',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await hoverButton(page, await tsRow(page, 'Genel'), m.sidebar.teamspaceMore);
      await expect(page.getByRole('menu', { name: 'Genel' })).toBeVisible();
    },
  },
  {
    name: 'workspace-menu',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await (await inSidebar(page)).getByRole('button', { name: m.sidebar.workspaceMenu }).click();
      await expect(page.getByRole('menu', { name: m.sidebar.workspaceMenu })).toBeVisible();
    },
  },
  // ---- the Inbox (Plan 6 Task 7): the owner's is empty; the member has a mention, a reply, an assignment and a share ----
  {
    name: 'inbox-empty',
    who: 'owner',
    open: async (page, { m }) => {
      const box = await inboxPanel(page, m);
      await expect(box.getByTestId('inbox-empty')).toContainText(m.inbox.empty);
    },
  },
  {
    // An owner's backup alerts (Plan 9 Task 3): page-less `system` items in their own group (the
    // list is staged: the sweep's workspace has no backups).
    name: 'inbox-system',
    who: 'owner',
    open: async (page, { m }) => {
      const now = Date.now();
      const sys = (id: string, snippet: string, at: number, read: boolean) => ({
        id, kind: 'system', page: null, thread_id: null, comment_id: null, block_id: null, property_id: null, property_name: null, actor: null,
        snippet, created_at: at, read, archived: false, resolved: false, can_reply: false,
      });
      const items = [
        sys('00000000-0000-4000-8000-000000000001', 'backup_stale:37', now - 5 * 60_000, false),
        sys('00000000-0000-4000-8000-000000000002', 'backup_failed:store_upload_failed', now - 2 * 3_600_000, false),
        sys('00000000-0000-4000-8000-000000000003', 'drill_due:36', now - 3 * 86_400_000, true),
      ];
      await page.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items, unread: 2, next_cursor: null } }));
      await page.route('**/api/inbox/count', (route) => route.fulfill({ json: { unread: 2 } }));
      const box = await inboxPanel(page, m);
      await expect(box.locator('[data-testid="inbox-item"][data-kind="system"]')).toHaveCount(3);
    },
  },
  {
    name: 'inbox-items',
    who: 'member',
    open: async (page, { m }) => {
      const box = await inboxPanel(page, m);
      await expect(box.getByTestId('inbox-item')).toHaveCount(4);
      await expect(box.getByTestId('inbox-item').first()).toHaveAttribute('data-kind', 'share');
    },
  },
  {
    name: 'inbox-reply',
    who: 'member',
    open: async (page, { m }) => {
      const box = await inboxPanel(page, m);
      const reply = box.locator('[data-testid="inbox-item"][data-kind="reply"]');
      await reply.getByRole('textbox', { name: m.inbox.reply }).fill('Tamam, orada olurum.');
      await expect(reply.getByRole('button', { name: m.inbox.send })).toBeVisible();
    },
  },
  {
    name: 'inbox-archive',
    who: 'member',
    open: async (page, { m }) => {
      const box = await inboxPanel(page, m);
      await box.getByRole('tab', { name: m.inbox.archive }).click();
      await expect(box.getByRole('tab', { name: m.inbox.archive })).toHaveAttribute('aria-selected', 'true');
      await expect(box.getByTestId('inbox-item').first()).toBeVisible();
    },
  },
  {
    name: 'inbox-menu',
    who: 'member',
    open: async (page, { m }) => {
      const box = await inboxPanel(page, m);
      await box.getByRole('button', { name: m.inbox.options }).click();
      await expect(page.getByRole('menu', { name: m.inbox.options }).getByRole('menuitemcheckbox')).toHaveCount(4);
    },
  },
  {
    name: 'sidebar-inbox-badge',
    who: 'member',
    open: async (page, { m }) => {
      await app(page, '/');
      await expect(await navButton(page, m.sidebar.inbox)).toHaveAccessibleName(`${m.sidebar.inbox}, ${m.inbox.unread(4)}`);
      if (onPhone(page)) {
        // The header's ☰ carries the badge too; the drawer closes so nothing dims the page.
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('drawer-button')).toHaveAccessibleName(m.phone.openMenuUnread(4));
      }
    },
  },
  {
    name: 'trash',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await (await navButton(page, m.sidebar.trash)).click();
      // The two seeded pages, Çöp Özeti's inline database (Plan 5 Task 10) and Çöpteki Not (its sub-page went with it, Plan 6 Task 13).
      await expect(page.getByRole('dialog', { name: m.trash.title }).getByTestId('trash-item')).toHaveCount(4);
    },
  },
  {
    // "Kalıcı olarak sil" asks first (the page stays: the sweep only looks at the question).
    name: 'trash-delete-confirm',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await (await navButton(page, m.sidebar.trash)).click();
      const trash = page.getByRole('dialog', { name: m.trash.title });
      await trash.getByTestId('trash-item').first().getByRole('button', { name: m.trash.deleteForever }).click();
      await expect(page.getByRole('dialog', { name: m.trash.confirmTitle })).toBeVisible();
    },
  },
  {
    // A page opened from the trash (Plan 6 Task 13): the banner with "Geri yükle" and "Kalıcı olarak sil".
    name: 'page-in-trash',
    who: 'owner',
    open: async (page, ctx) => {
      await seededPage(page, ctx.seed, 'trashedPage');
      const banner = page.getByTestId('trash-banner');
      await expect(banner).toContainText(ctx.m.page.inTrash);
      await expect(banner.getByRole('button', { name: ctx.m.trash.deleteForever })).toBeVisible();
    },
  },
  {
    // Its sub-page: only the top page is restored or deleted; the banner opens it.
    name: 'page-in-trash-child',
    who: 'owner',
    open: async (page, ctx) => {
      await seededPage(page, ctx.seed, 'trashedChild');
      const banner = page.getByTestId('trash-banner');
      await expect(banner).toContainText(ctx.m.page.parentInTrash);
      await expect(banner.getByRole('button', { name: ctx.m.page.openParent })).toBeVisible();
    },
  },
  // ---- quick find (Plan 6 Task 2): ⌘K, the sidebar's search row, the tab "+" ----
  {
    // Nothing typed: the recent pages (or the tree's first pages), no server call.
    name: 'search-empty',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await (await navButton(page, m.sidebar.search)).click();
      await expect(page.getByRole('dialog', { name: m.search.title }).getByRole('option').first()).toBeVisible();
    },
  },
  {
    // A body hit: its snippet with the words marked, its path and date.
    name: 'search-results',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await page.keyboard.press('ControlOrMeta+k');
      const dialog = page.getByRole('dialog', { name: m.search.title });
      await dialog.getByRole('combobox').fill('butce karari');
      await expect(dialog.getByRole('option').filter({ hasText: TITLES.meetingNotes }).locator('.search-item-snippet')).toBeVisible();
    },
  },
  {
    // The "created by" filter's people menu, open over the results.
    name: 'search-filter-people',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await page.keyboard.press('ControlOrMeta+k');
      const dialog = page.getByRole('dialog', { name: m.search.title });
      await dialog.getByRole('combobox').fill('butce karari');
      await expect(dialog.getByRole('option').first()).toBeVisible();
      await dialog.getByRole('button', { name: m.search.createdBy }).click();
      await expect(page.getByRole('menu', { name: m.search.createdBy }).getByRole('menuitemcheckbox').first()).toBeVisible();
    },
  },
  {
    // The member, a query nothing in the workspace holds (words that are not words: the seeded
    // bodies hold "gizli" and "ayrıntı" in pages the member may see, e.g. Tüm Bloklar).
    name: 'search-no-results',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'member',
    open: async (page, { m }) => {
      await app(page, '/');
      await page.keyboard.press('ControlOrMeta+k');
      const dialog = page.getByRole('dialog', { name: m.search.title });
      await dialog.getByRole('combobox').fill('qzxwv jkqzp');
      await expect(dialog.getByText(m.search.none)).toBeVisible();
    },
  },
  {
    name: 'search-too-short',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await page.keyboard.press('ControlOrMeta+k');
      const dialog = page.getByRole('dialog', { name: m.search.title });
      await dialog.getByRole('combobox').fill('bu');
      await expect(dialog.getByText(m.search.tooShort)).toBeVisible();
    },
  },
  {
    // The tab strip's "+": the quick find in its new-tab mode (which page the new tab opens).
    name: 'search-new-tab',
    ellipsis: SEARCH_ELLIPSIS,
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      // Before the page tree has loaded "+" opens an empty tab rather than the picker (shell/Tabs.tsx).
      await expect(sidebar(page).locator('[data-testid="page-row"]').first()).toBeVisible();
      await page.locator('.tab-strip').getByRole('button', { name: m.tabs.add }).click();
      await expect(page.getByRole('dialog', { name: m.tabs.pick }).getByRole('option').first()).toBeVisible();
    },
  },
  {
    // The collapsed sidebar peeked from the top bar's open button (it stays clickable above the peek).
    name: 'sidebar-collapsed-peek',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      await sidebar(page).hover();
      await sidebar(page).getByRole('button', { name: m.sidebar.collapse }).click();
      await page.getByTestId('topbar').getByRole('button', { name: m.sidebar.expand }).hover();
      await expect(page.locator('[data-testid="sidebar"].floating')).toBeVisible();
    },
  },
  {
    name: 'toast',
    who: 'owner',
    open: async (page, { m, seed }) => {
      await seededPage(page, seed, 'plan');
      await page.getByTestId('topbar').getByRole('button', { name: m.topbar.more }).click();
      await page.getByRole('menuitem', { name: m.rowMenu.copyLink }).click();
      await expect(page.locator('.toast')).toBeVisible();
    },
  },

  // ---- export (Plan 6 Task 9) ----
  { name: 'export-dialog-page', who: 'owner', open: async (page, ctx) => void (await exportDialog(page, ctx, 'page')) },
  { name: 'export-dialog-database', who: 'owner', open: async (page, ctx) => void (await exportDialog(page, ctx, 'database')) },
  {
    name: 'export-progress',
    who: 'owner',
    open: async (page, ctx) => {
      // The bodies never answer here: the window stays on its progress.
      await page.route('**/api/export/pages', () => {});
      const dialog = await exportDialog(page, ctx, 'page');
      await dialog.getByTestId('export-start').click();
      await expect(dialog.getByTestId('export-progress')).toBeVisible();
    },
  },

  // ---- sharing ----
  { name: 'share-teamspace-page', who: 'owner', open: (page, ctx) => share(page, ctx, 'plan') },
  { name: 'share-private-page', who: 'owner', open: (page, ctx) => share(page, ctx, 'shared') },
  {
    name: 'share-level-menu',
    who: 'owner',
    open: async (page, ctx) => {
      await share(page, ctx, 'shared');
      await page.getByRole('button', { name: ctx.m.share.levelOf('Üye Kişi') }).click();
      await expect(page.getByRole('menu', { name: ctx.m.share.levelMenu })).toBeVisible();
    },
  },
  { name: 'share-read-only', who: 'member', open: (page, ctx) => share(page, ctx, 'shared') },

  // ---- teamspaces ----
  {
    name: 'teamspace-browser',
    who: 'owner',
    phoneEllipsis: ['.ts-browse-name'],
    open: async (page, { m }) => {
      await app(page, '/');
      await (await navButton(page, m.sidebar.browseTeamspaces)).click();
      await expect(page.getByRole('dialog', { name: m.teamspace.browse }).getByTestId('ts-browse-row')).toHaveCount(3);
    },
  },
  {
    name: 'teamspace-create',
    who: 'owner',
    open: async (page, { m }) => {
      await app(page, '/');
      const header = (await inSidebar(page)).getByTestId('section-teamspaces').locator('.section-header');
      await header.hover();
      await header.getByRole('button', { name: m.sidebar.addTeamspace }).click();
      await expect(page.getByRole('dialog', { name: m.teamspace.create })).toBeVisible();
    },
  },
  { name: 'teamspace-settings-general', who: 'owner', open: (page, ctx) => teamspaceSettings(page, ctx, 'general') },
  { name: 'teamspace-settings-members', who: 'owner', phoneEllipsis: ['.ts-member-email'], open: (page, ctx) => teamspaceSettings(page, ctx, 'members') },
  { name: 'teamspace-settings-permissions', who: 'owner', phoneEllipsis: ['.ts-member-email'], open: (page, ctx) => teamspaceSettings(page, ctx, 'permissions') },

  // ---- the settings window ----
  { name: 'settings-account', who: 'owner', open: async (page, ctx) => void (await settings(page, ctx, 'account', 'settings-account')) },
  { name: 'settings-preferences', who: 'owner', open: async (page, ctx) => void (await settings(page, ctx, 'preferences', 'settings-preferences')) },
  {
    name: 'settings-connections',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'connections', 'settings-tokens');
      await expect(win.getByTestId('token-row')).toHaveCount(1);
      await expect(win.getByTestId('connected-app-row')).toHaveCount(1);
      // The new token's capabilities (Plan 7 Task 1) and the listed token's summary.
      await expect(win.getByTestId('token-capabilities').getByRole('checkbox')).toHaveCount(5);
      await expect(win.getByTestId('token-row').getByTestId('token-caps')).toBeVisible();
    },
  },
  {
    // Ayarlar › Notion'dan taşıma (Plan 8 Task 1): before a run, its start button (the sweep never opens one).
    name: 'settings-import',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'import', 'settings-import');
      await expect(win.getByTestId('import-state')).toBeVisible();
    },
  },
  {
    // Ayarlar › Yedekler (Plan 9 Task 3): the backup tool's last good night, an older failure and the
    // last drill (the status answer is staged: the sweep's workspace has no backups).
    name: 'settings-backups',
    who: 'owner',
    open: async (page, ctx) => {
      const now = Date.now();
      await page.route('**/api/backup/status', (route) =>
        route.fulfill({
          json: {
            configured: true,
            last_ok: { at: now - 3 * 3_600_000, manifest: 'gece-2026-12-04', bytes: 2_500_000_000, files: 1234 },
            last_failure: { at: now - 29 * 3_600_000, code: 'store_upload_failed' },
            last_drill: { at: now - 10 * 86_400_000, ok: true },
            time_travel_days: 7,
          },
        }),
      );
      const win = await settings(page, ctx, 'backups', 'settings-backups');
      await expect(win.getByTestId('backups-last-ok')).toBeVisible();
      await expect(win.getByTestId('backups-last-drill')).toBeVisible();
    },
  },
  {
    // Before the backup tool has reported once: where the setup steps are (the real, empty answer).
    name: 'settings-backups-empty',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'backups', 'settings-backups');
      await expect(win.getByTestId('backups-not-set-up')).toHaveText(ctx.m.settings.backups.notSetUp);
    },
  },
  {
    name: 'settings-workspace',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'workspace', 'settings-workspace');
      await expect(win.getByTestId('workspace-usage')).toBeVisible();
    },
  },
  {
    // The owner's storage warning above 70 % of the D1 limit (F3); the usage answer is staged.
    name: 'settings-workspace-storage-warning',
    who: 'owner',
    open: async (page, ctx) => {
      await page.route('**/api/workspace/usage', (route) =>
        route.fulfill({ json: { d1: { bytes: 412_000_000, limit: 500_000_000, warn_at: 0.7 }, files: { bytes: 1_250_000_000, limit: 4 * 1024 ** 3 } } }),
      );
      const win = await settings(page, ctx, 'workspace', 'settings-workspace');
      await expect(win.getByTestId('storage-warning')).toBeVisible();
    },
  },
  {
    // Plan 9 Task 7: "Çalışma alanını dışa aktar"'s window (Genel, the owner only).
    name: 'settings-export-workspace',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'workspace', 'settings-workspace');
      await win.getByTestId('workspace-export-open').click();
      await expect(page.getByTestId('workspace-export-dialog')).toBeVisible();
    },
  },
  {
    name: 'export-workspace-progress',
    who: 'owner',
    open: async (page, ctx) => {
      // No folder picker (its window is the system's, not the page's), and a plan that never
      // answers: the window stays on its progress.
      await page.addInitScript(() => {
        delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
      });
      await page.route('**/api/export/workspace/plan', () => {});
      const win = await settings(page, ctx, 'workspace', 'settings-workspace');
      await win.getByTestId('workspace-export-open').click();
      const dialog = page.getByTestId('workspace-export-dialog');
      await dialog.getByTestId('workspace-export-start').click();
      await expect(dialog.getByTestId('workspace-export-progress')).toBeVisible();
    },
  },
  { name: 'settings-people-members', who: 'owner', open: async (page, ctx) => void (await people(page, ctx, 'members')) },
  { name: 'settings-people-guests', who: 'owner', open: async (page, ctx) => void (await people(page, ctx, 'guests')) },
  { name: 'settings-people-invites', who: 'owner', open: async (page, ctx) => void (await people(page, ctx, 'invites')) },
  {
    name: 'settings-invite-dialog',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await people(page, ctx, 'members');
      await win.getByRole('button', { name: ctx.m.settings.addMembers }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.settings.inviteTitle })).toBeVisible();
    },
  },
  {
    name: 'settings-role-menu',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await people(page, ctx, 'members');
      await win.getByRole('button', { name: ctx.m.settings.roleOf('Üye Kişi') }).click();
      await expect(page.getByRole('menu', { name: ctx.m.settings.roleOf('Üye Kişi') })).toBeVisible();
    },
  },
  {
    name: 'settings-requests',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await settings(page, ctx, 'people', 'settings-people');
      await win.getByRole('tab', { name: new RegExp(`^${ctx.m.settings.peopleTabs.requests}`) }).click();
      await expect(win.getByTestId('signup-row')).toHaveCount(1);
    },
  },
  { name: 'settings-teamspaces', who: 'owner', phoneEllipsis: ['.settings-list-name'], open: async (page, ctx) => void (await settings(page, ctx, 'teamspaces', 'settings-teamspaces')) },
  { name: 'dialog-change-password', who: 'owner', open: (page, ctx) => account(page, ctx, ctx.m.settings.changePassword, ctx.m.settings.changePassword) },
  { name: 'confirm-logout-all', who: 'owner', open: (page, ctx) => account(page, ctx, ctx.m.settings.logoutAll, ctx.m.settings.logoutAllConfirm) },
  {
    name: 'confirm-remove-password',
    who: 'owner',
    open: async (page, ctx) => {
      // "Şifreyi kaldır" shows only with a linked Google account, which the local run cannot link:
      // this screen alone sees /auth/me with has_google = true (the dialog itself is client-side).
      await page.route('**/auth/me', async (route) => {
        const res = await route.fetch();
        const body = (await res.json()) as { user: Record<string, unknown> };
        await route.fulfill({ response: res, json: { ...body, user: { ...body.user, has_google: true } } });
      });
      await account(page, ctx, ctx.m.settings.removePassword, ctx.m.settings.removePasswordConfirm);
    },
  },
  {
    name: 'confirm-demote-self',
    who: 'owner',
    open: async (page, ctx) => {
      const win = await people(page, ctx, 'members');
      await win.getByRole('button', { name: ctx.m.settings.roleOf(OWNER.name) }).click();
      await page.getByRole('menu', { name: ctx.m.settings.roleOf(OWNER.name) }).getByRole('menuitemradio', { name: new RegExp(`^${ctx.m.settings.roles.member}`) }).first().click();
      await expect(page.getByRole('dialog', { name: ctx.m.settings.demoteTitle })).toBeVisible();
    },
  },

  // ---- the AI connector's consent page (server-rendered, Turkish and English together) ----
  {
    name: 'oauth-consent',
    who: 'owner',
    ellipsis: [],
    open: async (page, { seed }) => {
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(b64url(crypto.getRandomValues(new Uint8Array(32)))))));
      const q = new URLSearchParams({ response_type: 'code', client_id: seed.clientId, redirect_uri: seed.redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'sweep' });
      await page.goto(`/authorize?${q}`);
      await expect(page.getByRole('button', { name: 'İzin ver · Allow' })).toBeVisible();
    },
  },

  // ---- other people ----
  {
    name: 'member-settings-people',
    who: 'member',
    open: async (page, ctx) => void (await people(page, ctx, 'members')),
  },
  { name: 'guest-shell', who: 'guest', open: (page, { seed }) => seededPage(page, seed, 'shared') },
  { name: 'guest-settings', who: 'guest', open: async (page, ctx) => void (await settings(page, ctx, 'account', 'settings-account')) },
  // ---- import (Plan 6 Task 10) ----
  { name: 'import-dialog', who: 'owner', open: async (page, ctx) => void (await importDialog(page, ctx)) },
  {
    name: 'import-target',
    who: 'owner',
    ellipsis: PICKER_ELLIPSIS,
    open: async (page, ctx) => {
      const dialog = await importDialog(page, ctx);
      await dialog.getByTestId('import-target').click();
      await expect(page.getByRole('dialog', { name: ctx.m.importer.where }).getByRole('option').first()).toBeVisible();
    },
  },
  {
    name: 'csv-mapping',
    who: 'owner',
    ellipsis: [...SHELL_ELLIPSIS, '.csv-mapping-name'],
    open: async (page, ctx) => {
      await viewSettings(page, ctx);
      await page.getByRole('menuitem', { name: ctx.m.importer.merge }).click();
      // Choosing the file only reads its header: nothing is written until "İçe aktar".
      await page.getByTestId('import-file').setInputFiles({ name: 'ekler.csv', mimeType: 'text/csv', buffer: Buffer.from('Ad,Durum,Fazla sütun\nYeni,Sürüyor,x\n') });
      await expect(page.getByTestId('csv-unmatched')).toBeVisible();
    },
  },
  {
    // The summary of a two-file import with one failure; the writes are answered here, so nothing is made.
    name: 'import-summary',
    who: 'owner',
    expected: [/^413 PUT \/api\/pages\/[0-9a-f-]+\/content$/],
    open: async (page, ctx) => {
      const dialog = await importDialog(page, ctx);
      let made = 0;
      await page.route('**/api/pages', (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 201, json: { page: { id: `00000000-0000-4000-8000-00000000000${++made}` } } }) : route.fallback(),
      );
      await page.route(/\/api\/pages\/[0-9a-f-]+(\/content)?$/, (route) => {
        const req = route.request();
        if (req.method() === 'DELETE') return route.fulfill({ status: 200, json: { ok: true } });
        if (req.method() !== 'PUT') return route.fallback();
        return req.url().endsWith('2/content') ? route.fulfill({ status: 413, json: { error: 'x', code: 'page_content_full' } }) : route.fulfill({ status: 200, json: { edited_at: 1 } });
      });
      await dialog.getByTestId('import-file').setInputFiles([
        { name: 'Toplantı notları.md', mimeType: 'text/markdown', buffer: Buffer.from('# Gündem\n- bütçe\n') },
        { name: 'Çok uzun bir dosya adı ile gelen notlar.md', mimeType: 'text/markdown', buffer: Buffer.from('Uzun içerik\n') },
      ]);
      await expect(dialog.getByTestId('import-summary')).toContainText(ctx.m.importer.pages(1));
      await expect(dialog.getByTestId('import-problems')).toContainText(ctx.m.importer.tooLargeForPage);
    },
  },

  // ---- phone-only screens (phone cells: the drawer, sheets, the keyboard bar, the agenda) ----
  {
    name: 'phone-drawer',
    who: 'owner',
    form: 'phone',
    open: async (page) => {
      await app(page, '/');
      const drawer = await inSidebar(page);
      await expect(drawer.getByTestId('section-teamspaces')).toBeVisible();
    },
  },
  {
    name: 'phone-page-menu',
    who: 'owner',
    form: 'phone',
    open: async (page, { seed }) => {
      await seededPage(page, seed, 'plan');
      await page.getByTestId('phone-more').click();
      await expect(page.locator('.sheet-layer .popover.sheet').getByRole('menuitem').first()).toBeVisible();
    },
  },
  {
    name: 'phone-share-sheet',
    who: 'owner',
    form: 'phone',
    open: async (page, { seed, m }) => {
      await seededPage(page, seed, 'plan');
      await page.getByTestId('phone-more').click();
      await page.getByRole('menuitem', { name: m.topbar.share, exact: true }).click();
      await expect(page.getByRole('dialog', { name: m.share.title }).getByTestId('share-list')).toBeVisible();
    },
  },
  {
    name: 'phone-comments',
    who: 'owner',
    form: 'phone',
    open: async (page, ctx) => {
      await cellCommentPage(page, ctx, 'page', 'Yorumlu toplantı');
      await page.getByTestId('phone-more').click();
      await page.getByRole('menuitem', { name: new RegExp(`^${ctx.m.phone.commentsCount(0)}`) }).click();
      await expect(page.getByTestId('comments-panel').getByTestId('comments-panel-thread').first()).toBeVisible();
    },
  },
  {
    name: 'phone-keyboard-bar',
    who: 'owner',
    form: 'phone',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await expect(page.getByTestId('keyboard-bar')).toBeVisible();
    },
  },
  {
    name: 'phone-slash-docked',
    who: 'owner',
    form: 'phone',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Yazma satırı:');
      await page.keyboard.type('/');
      await expect(page.getByTestId('suggestion-menu').getByRole('group', { name: ctx.m.editor.slash.groups.basic })).toBeVisible();
    },
  },
  {
    name: 'phone-block-menu-sheet',
    who: 'owner',
    form: 'phone',
    open: async (page, ctx) => {
      await menusPage(page, ctx, 'Toplantı notları burada duruyor.');
      await page.getByTestId('keyboard-bar').getByRole('button', { name: ctx.m.editor.blockMenu.label }).click();
      await expect(page.getByRole('dialog', { name: ctx.m.editor.blockMenu.label })).toBeVisible();
    },
  },
  {
    name: 'phone-table',
    who: 'owner',
    form: 'phone',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: (page, { seed }) => databasePage(page, seed, 'tasks', 8),
  },
  {
    name: 'phone-board',
    who: 'owner',
    form: 'phone',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await boardPage(page, seed, 'tasks', seed.taskBoard);
      await expect(page.getByTestId('board-card')).toHaveCount(8);
    },
  },
  {
    name: 'phone-row-full',
    who: 'owner',
    form: 'phone',
    open: async (page, { seed }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.locator('tbody tr[data-row]').first().locator('th [data-testid="db-cell-value"]').tap();
      await expect(page.getByTestId('peek')).toHaveAttribute('data-mode', 'center');
    },
  },
  {
    name: 'phone-calendar-agenda',
    who: 'owner',
    form: 'phone',
    ellipsis: CALENDAR_ELLIPSIS,
    open: async (page, { seed }) => {
      await page.goto(`/p/${seed.tasks}?v=${encodeURIComponent(seed.taskCalendar)}`);
      await appLoaded(page);
      await expect(page.getByTestId('cal-agenda')).toBeVisible({ timeout: 15_000 });
    },
  },
  {
    name: 'phone-filter-sheet',
    who: 'owner',
    form: 'phone',
    ellipsis: VIEW_TAB_ELLIPSIS,
    open: async (page, { seed }) => {
      await databasePage(page, seed, 'tasks', 8);
      await page.getByTestId('db-filter-button').click();
      await expect(page.locator('.sheet-layer .popover.sheet')).toBeVisible();
    },
  },
];

/**
 * Screens whose way in is desktop-only (a hover, the tab strip, a docked or peeking sidebar, margins beside the text,
 * the floating selection toolbar): swept in the desktop cells only. A phone has its own screens for the same
 * functions (the `phone-*` screens below). Each entry says why.
 */
const DESKTOP_ONLY: Record<string, string> = {
  'sidebar-collapsed-peek': 'the docked sidebar collapses and peeks on hover; a phone has the drawer',
  'peek-side': 'the side peek; a row opens full screen on a phone (phone-row-full)',
  'peek-side-narrow': 'the side peek',
  'comments-margin': 'comment threads in the page margin; a phone uses the comments sheet (phone-comments)',
  'comments-minimal': 'the margin bubbles',
  'selection-toolbar': 'the floating selection toolbar; a phone has the keyboard bar (phone-keyboard-bar)',
  'search-new-tab': 'the tab strip\'s "+"; a phone has no tabs',
  'row-menu': 'a hover-revealed button on a sidebar row (the drawer shows it always: phone-drawer)',
  'teamspace-menu': 'a hover-revealed button on a sidebar row',
  'teamspace-create': 'a hover-revealed button on a sidebar section header',
  'calendar-month': 'the month grid; a phone shows the agenda (phone-calendar-agenda)',
  'calendar-month-sunday': 'the month grid',
  'calendar-week': 'the week grid',
  'calendar-overflow': 'the grid\'s "+n more" cells',
  'calendar-no-date': 'the grid\'s "no date" panel',
  'calendar-no-weekends': 'the month grid without weekends',
  'calendar-settings': 'opened from the grid toolbar',
  'calendar-keyboard-focus': 'arrow-key focus in the grid',
  'calendar-readonly': 'the read-only grid',
  'views-tabs-overflow': 'the view tabs\' "+n more" menu; the phone\'s tabs scroll sideways',
  'board-large-cards': 'a fixed 320 px column; a phone column takes 85 % of the screen',
  'table-frozen': 'two frozen columns; a phone freezes only the first (the table fits the screen)',
  'comment-composer': 'starts from the floating selection toolbar',
  'comment-thread-resolved': 'starts from the floating selection toolbar',
  'comment-reaction-picker': 'starts from the floating selection toolbar',
  'presence': 'the page\'s presence avatars are a desktop top-bar part; the compact header has none',
  'block-menu-turn-into-database': 'opened from the hover handle; BlockNote\'s unlabeled table handles show while a table is focused on touch (see the phone report)',
  'table-to-database-progress': 'opened from the hover handle; same BlockNote table handles',
  'find-bar': 'opened with the Find shortcut on a keyboard',
  'block-menu': 'opened from the hover handle; a phone has the keyboard bar\'s button (phone-block-menu-sheet)',
};
export const SCREENS: Screen[] = ALL_SCREENS.map((s) => (DESKTOP_ONLY[s.name] ? { ...s, form: 'desktop' as const } : s));
