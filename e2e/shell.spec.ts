import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  anyRow, apiIn, comeBack, createWatch, hoverClick, joinViaUi, MEMBER, OWNER, pageIdOf, row, secret, section, SHOTS, sidebar, teamspaceRow, titleBox, typeTitle,
} from './helpers';

// Task 11: the web shell against `wrangler dev` with a fresh local D1
// (e2e/serve.mjs). One owner (bootstrapped with the run's throwaway
// BOOTSTRAP_SECRET) and one member, each in their own browser context.
// This spec runs first (playwright.config.ts projects); share.spec.ts builds on its people.

const TREE_TITLE = 'İş Ağacı 🧪';

/**
 * The only ≥ 400 answers this run should cause: GET /auth/me while signed out, the one wrong-password
 * sign-in, and the member's read of the private page's address (a page the tree does not hold is
 * read with GET /api/pages/:id, Plan 4 P4-R35: 404 is its "not found"; added for that page's id
 * once it is known).
 */
const EXPECTED_BAD = [/^(owner|member) 401 GET \/auth\/me$/, /^owner 401 POST \/auth\/login$/];
const { watch: watchConsole, errors, badResponses } = createWatch(EXPECTED_BAD);

async function rowMenu(page: Page, target: Locator, item: string) {
  await hoverClick(target.locator('> .row').first(), 'Sil, kopyala, yeniden adlandır ve daha fazlası');
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
    const title = document.querySelector('[data-testid="page-title"]')!;
    const cs = getComputedStyle(title);
    return {
      sidebar: r('[data-testid="sidebar"]').width,
      column: r('[data-testid="page-column"]').width,
      main: r('[data-testid="main"]').width,
      topbar: r('[data-testid="topbar"]').height,
      titleSize: cs.fontSize,
      titleLine: cs.lineHeight,
      titleWeight: cs.fontWeight,
      row: r('[data-testid="page-row"] > .row').height,
    };
  });
}

const near = (actual: number, want: number) => expect(Math.abs(actual - want), `${actual} vs ${want}`).toBeLessThanOrEqual(2);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let privateId = '';

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watchConsole(owner, 'owner');
  watchConsole(member, 'member');

  await owner.goto('/login');
  const { url } = await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: OWNER.email }, { 'x-bootstrap': secret() });
  await joinViaUi(owner, url, OWNER);
  await apiIn(owner, 'POST', '/api/teamspaces', { name: 'Genel', access: 'open' });
  const invite = await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: MEMBER.email, role: 'member' });
  await member.goto('/login');
  await joinViaUi(member, invite.url, MEMBER);
  // Sign the owner out through the workspace menu; the first test signs in with the password.
  await sidebar(owner).getByRole('button', { name: 'Çalışma alanı menüsü' }).click();
  await owner.getByRole('menuitem', { name: 'Çıkış yap' }).click();
  await expect(owner).toHaveURL(/\/login/);
});

test.afterAll(async () => {
  await ownerCtx?.close();
  await memberCtx?.close();
});

test('the owner signs in with a password; wrong passwords and Google refusals get Turkish messages', async () => {
  await owner.goto('/login?error=davet-yok');
  await expect(owner.getByRole('alert')).toHaveText('Bu Google hesabının e-postası için bir hesap ya da geçerli bir davet yok.');

  await owner.getByLabel('E-posta').fill(OWNER.email);
  await owner.getByLabel('Şifre').fill('yanlis-sifre-123');
  await owner.getByRole('button', { name: 'Devam et' }).click();
  await expect(owner.getByRole('alert')).toHaveText('E-posta ya da şifre hatalı.', { timeout: 15_000 });

  await owner.getByLabel('Şifre').fill(OWNER.password);
  const busy = owner.waitForSelector('text=Giriş yapılıyor…');
  await owner.getByRole('button', { name: 'Devam et' }).click();
  await busy;
  await expect(sidebar(owner)).toBeVisible({ timeout: 15_000 });
  await expect(owner).not.toHaveURL(/\/login/);
  await expect(teamspaceRow(owner, 'Genel')).toBeVisible();
});

test('pages: create in the teamspace, add children, drag a child to the root, rename, trash and restore', async () => {
  await hoverClick(teamspaceRow(owner, 'Genel').locator('> .row'), 'Sayfa ekle');
  await expect(owner).toHaveURL(/\/p\//);
  await expect(titleBox(owner)).toHaveAttribute('data-placeholder', 'Adsız');
  await typeTitle(owner, TREE_TITLE);
  const parentId = pageIdOf(owner);

  await hoverClick(row(owner, TREE_TITLE).locator('> .row'), 'İçine sayfa ekle');
  await typeTitle(owner, 'Birinci alt');
  await owner.goto(`/p/${parentId}`);
  await hoverClick(row(owner, TREE_TITLE).locator('> .row'), 'İçine sayfa ekle');
  await typeTitle(owner, 'İkinci alt');

  // Both children are nested one level under the parent.
  const parentRow = row(owner, TREE_TITLE);
  await expect(parentRow.locator('[data-testid="page-row"]')).toHaveCount(2);
  await expect(row(owner, 'Birinci alt')).toHaveAttribute('data-depth', '1');

  // Drag the first child onto the teamspace row: it moves to the teamspace's top level.
  const moved = owner.waitForResponse((r) => r.url().includes('/move') && r.ok());
  await row(owner, 'Birinci alt').locator('> .row').dragTo(teamspaceRow(owner, 'Genel').locator('> .row'));
  await moved;
  await expect(row(owner, 'Birinci alt')).toHaveAttribute('data-depth', '0');
  await expect(parentRow.locator('[data-testid="page-row"]')).toHaveCount(1);

  // Drag it between rows: above the parent (blue line), still at the top level.
  const before = owner.waitForResponse((r) => r.url().includes('/move') && r.ok());
  await row(owner, 'Birinci alt').locator('> .row').dragTo(parentRow.locator('> .row'), { targetPosition: { x: 40, y: 2 } });
  await before;
  const topLevel = teamspaceRow(owner, 'Genel').locator('> .children > [data-testid="page-row"]');
  await expect(topLevel.first()).toHaveAttribute('data-title', 'Birinci alt');

  // Rename through the row menu.
  await rowMenu(owner, row(owner, 'Birinci alt'), 'Yeniden adlandır');
  const input = owner.getByRole('textbox', { name: 'Yeniden adlandır' });
  await input.fill('Taşınan alt');
  await input.press('Enter');
  await expect(row(owner, 'Taşınan alt')).toBeVisible();

  // Trash the parent: it and its remaining child leave the sidebar; restore brings both back.
  await rowMenu(owner, parentRow, 'Sil');
  await expect(row(owner, TREE_TITLE)).toHaveCount(0);
  await expect(row(owner, 'İkinci alt')).toHaveCount(0);
  await sidebar(owner).getByRole('button', { name: 'Çöp kutusu' }).click();
  const trashItem = owner.getByTestId('trash-item').filter({ hasText: TREE_TITLE });
  await expect(trashItem).toBeVisible();
  await trashItem.getByRole('button', { name: 'Geri yükle' }).click();
  await owner.keyboard.press('Escape');
  await expect(row(owner, TREE_TITLE)).toBeVisible();
  await expect(row(owner, TREE_TITLE).locator('[data-testid="page-row"][data-title="İkinci alt"]')).toHaveCount(1);
});

test('a private page stays hidden from a member; teamspace pages reach the member live', async () => {
  await hoverClick(section(owner, 'private').locator('> .section-header'), 'Sayfa ekle');
  await typeTitle(owner, 'Gizli not');
  privateId = pageIdOf(owner);
  EXPECTED_BAD.push(new RegExp(`^member 404 GET /api/pages/${privateId}$`));
  await expect(section(owner, 'private').locator('[data-testid="page-row"][data-title="Gizli not"]')).toBeVisible();

  // The member sees the teamspace pages but not the private one, and its address says "not found".
  await member.goto('/');
  await expect(row(member, TREE_TITLE)).toBeVisible();
  await expect(anyRow(member, 'Gizli not')).toHaveCount(0);
  await member.goto(`/p/${privateId}`);
  await expect(member.getByTestId('page-not-found')).toContainText('Sayfa bulunamadı.');
  await member.goto('/');
  await expect(row(member, TREE_TITLE)).toBeVisible();

  // A new teamspace page shows up for the member within 3 s of coming back to their window
  // (switching back polls at once; a focused window polls every 10 s, R23).
  await hoverClick(teamspaceRow(owner, 'Genel').locator('> .row'), 'Sayfa ekle');
  await typeTitle(owner, 'Canlı sayfa');
  await comeBack(member);
  await expect(row(member, 'Canlı sayfa')).toBeVisible({ timeout: 3_000 });
});

test('dragging a page from Private into the teamspace shares it with the member', async () => {
  const moved = owner.waitForResponse((r) => r.url().includes('/move') && r.ok());
  await row(owner, 'Gizli not').locator('> .row').dragTo(teamspaceRow(owner, 'Genel').locator('> .row'));
  await moved;
  await expect(teamspaceRow(owner, 'Genel').locator('[data-testid="page-row"][data-title="Gizli not"]')).toBeVisible();
  // No nudge here: the member's focused window finds it at its next 10 s poll.
  await expect(row(member, 'Gizli not')).toBeVisible({ timeout: 12_000 });
});

test('favorites: a starred page appears under Favorites and survives a reload', async () => {
  await rowMenu(owner, row(owner, 'Canlı sayfa').first(), 'Favorilere ekle');
  await expect(section(owner, 'favorites').locator('[data-testid="page-row"][data-title="Canlı sayfa"]')).toBeVisible();
  await owner.reload();
  await expect(section(owner, 'favorites').locator('[data-testid="page-row"][data-title="Canlı sayfa"]')).toBeVisible();
});

test('tabs: cmd-T and middle-click open tabs, reload keeps them, cmd-W and cmd-shift-T close and reopen', async () => {
  const tabs = owner.getByTestId('tab');
  await row(owner, TREE_TITLE).first().locator('> .row').click();
  await expect(titleBox(owner)).toHaveText(TREE_TITLE);
  const start = await tabs.count();

  await owner.keyboard.press('ControlOrMeta+t');
  await expect(tabs).toHaveCount(start + 1);
  await expect(owner).toHaveURL(/\/$/);
  await row(owner, 'Canlı sayfa').first().locator('> .row').click();
  await expect(titleBox(owner)).toHaveText('Canlı sayfa');

  await row(owner, 'Taşınan alt').locator('> .row').click({ button: 'middle' });
  await expect(tabs).toHaveCount(start + 2);
  await expect(owner.getByTestId('tab').filter({ hasText: 'Taşınan alt' })).toHaveAttribute('aria-selected', 'true');

  // The emoji title is not cut in its tab.
  const treeTab = tabs.filter({ hasText: TREE_TITLE }).locator('.tab-title');
  expect(await treeTab.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await owner.reload();
  await expect(tabs).toHaveCount(start + 2);
  await expect(tabs.filter({ hasText: 'Canlı sayfa' })).toHaveCount(1);
  await expect(tabs.filter({ hasText: 'Taşınan alt' })).toHaveAttribute('aria-selected', 'true');
  await expect(titleBox(owner)).toHaveText('Taşınan alt');
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await owner.screenshot({ path: join(SHOTS, 'tabs.png') });
  }

  await owner.keyboard.press('ControlOrMeta+w');
  await expect(tabs).toHaveCount(start + 1);
  await owner.keyboard.press('ControlOrMeta+Shift+t');
  await expect(tabs).toHaveCount(start + 2);
  await expect(tabs.filter({ hasText: 'Taşınan alt' })).toHaveAttribute('aria-selected', 'true');
});

test('Son açılanlar lists opened pages, most recent first, and collapses like the other sections', async () => {
  await row(owner, TREE_TITLE).locator('> .row').click();
  await expect(titleBox(owner)).toHaveText(TREE_TITLE);
  await row(owner, 'Gizli not').locator('> .row').click();
  await expect(titleBox(owner)).toHaveText('Gizli not');
  const recents = section(owner, 'recents').locator('[data-testid="page-row"]');
  await expect(recents.nth(0)).toHaveAttribute('data-title', 'Gizli not');
  await expect(recents.nth(1)).toHaveAttribute('data-title', TREE_TITLE);
  await section(owner, 'recents').getByRole('button', { name: 'Son açılanlar' }).click();
  await expect(recents).toHaveCount(0);
  await section(owner, 'recents').getByRole('button', { name: 'Son açılanlar' }).click();
  await expect(recents.nth(0)).toHaveAttribute('data-title', 'Gizli not');
});

test('tab "+": a page picker (recent pages first, search, arrows and Enter) opens the page in a new tab; Escape opens nothing; only visible pages', async () => {
  const tabs = owner.getByTestId('tab');
  const add = owner.locator('.tab-strip').getByRole('button', { name: 'Yeni sekme' });
  const picker = owner.getByRole('dialog', { name: 'Yeni sekmede açılacak sayfa' });
  const start = await tabs.count();

  // Empty search: the recent pages, the latest first.
  await add.click();
  await expect(picker.getByText('Son açılanlar')).toBeVisible();
  await expect(picker.getByRole('combobox')).toBeFocused();
  await expect(picker.getByRole('option').first()).toHaveText('Gizli not');
  await owner.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(tabs).toHaveCount(start);

  // Search (Turkish folding), ↓ to the page, Enter: a new tab shows it.
  await add.click();
  await owner.keyboard.type('ALT');
  const titles = await picker.getByRole('option').allTextContents();
  expect(titles).toHaveLength(2);
  expect(titles).toEqual(expect.arrayContaining(['İkinci alt', 'Taşınan alt']));
  const index = (await picker.getByRole('option').allTextContents()).indexOf('İkinci alt');
  for (let i = 0; i < index; i++) await owner.keyboard.press('ArrowDown');
  await expect(picker.getByRole('option', { selected: true })).toHaveText('İkinci alt');
  await owner.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(tabs).toHaveCount(start + 1);
  await expect(tabs.filter({ hasText: 'İkinci alt' })).toHaveAttribute('aria-selected', 'true');
  await expect(titleBox(owner)).toHaveText('İkinci alt');
  if (SHOTS) {
    await add.click();
    await owner.screenshot({ path: join(SHOTS, 'tab-picker.png') });
    await owner.keyboard.press('Escape');
  }

  // The member's picker never lists a page they cannot see (the owner's private page).
  const me = await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me');
  await apiIn(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: me.user.id }, title: 'Sahibin sırrı' });
  await member.goto('/');
  await expect(row(member, 'Canlı sayfa')).toBeVisible();
  await member.locator('.tab-strip').getByRole('button', { name: 'Yeni sekme' }).click();
  const theirs = member.getByRole('dialog', { name: 'Yeni sekmede açılacak sayfa' });
  await member.keyboard.type('sırrı');
  await expect(theirs.getByText('Sonuç yok')).toBeVisible();
  await expect(theirs.getByRole('option')).toHaveCount(0);
  await member.keyboard.press('Escape');
});

test('trash: "Kalıcı olarak sil" asks first (it cannot be undone); Vazgeç keeps the page, confirming deletes it and its child for good', async () => {
  await hoverClick(teamspaceRow(owner, 'Genel').locator('> .row'), 'Sayfa ekle');
  await typeTitle(owner, 'Silinecek sayfa');
  const id = pageIdOf(owner);
  await hoverClick(row(owner, 'Silinecek sayfa').locator('> .row'), 'İçine sayfa ekle');
  await typeTitle(owner, 'Silinecek alt');
  await sidebar(owner).getByRole('button', { name: 'Ana sayfa' }).click();
  await rowMenu(owner, row(owner, 'Silinecek sayfa'), 'Sil');
  await expect(row(owner, 'Silinecek sayfa')).toHaveCount(0);

  await sidebar(owner).getByRole('button', { name: 'Çöp kutusu' }).click();
  const item = owner.getByTestId('trash-item').filter({ hasText: 'Silinecek sayfa' });
  await item.getByRole('button', { name: 'Kalıcı olarak sil' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Kalıcı olarak silinsin mi?' });
  await expect(confirm).toContainText('“Silinecek sayfa” ve altındaki her şey kalıcı olarak silinecek. Bu işlem geri alınamaz.');
  await expect(confirm.getByRole('button', { name: 'Vazgeç' })).toBeFocused();
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'trash-delete-confirm.png') });
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(item).toBeVisible();

  await item.getByRole('button', { name: 'Kalıcı olarak sil' }).click();
  const done = owner.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/trash/${id}`));
  await confirm.getByRole('button', { name: 'Evet, kalıcı olarak sil' }).click();
  expect((await done).status()).toBe(200);
  await expect(item).toHaveCount(0);
  await expect(owner.locator('.toast').filter({ hasText: 'Sayfa kalıcı olarak silindi.' })).toBeVisible();
  // Its child went with it: nothing of it is left in the trash.
  await expect(owner.getByTestId('trash-item').filter({ hasText: 'Silinecek' })).toHaveCount(0);
  await owner.keyboard.press('Escape');
  const trash = await apiIn<{ pages: { id: string }[] }>(owner, 'GET', '/api/trash');
  expect(trash.pages.map((p) => p.id)).not.toContain(id);
});

test('keyboard: arrows move through and open/close the tree, focus shows row actions; the tab strip has arrow keys', async () => {
  const parent = row(owner, TREE_TITLE).locator('> .row');
  await row(owner, 'Taşınan alt').locator('> .row').focus();
  await owner.keyboard.press('ArrowDown');
  await expect(parent).toBeFocused();
  await expect(parent.getByRole('button', { name: 'Sil, kopyala, yeniden adlandır ve daha fazlası' })).toBeVisible();
  await expect(parent).toHaveAttribute('aria-expanded', 'true');
  await owner.keyboard.press('ArrowLeft');
  await expect(parent).toHaveAttribute('aria-expanded', 'false');
  await expect(row(owner, 'İkinci alt')).toHaveCount(0);
  await owner.keyboard.press('ArrowRight');
  await expect(parent).toHaveAttribute('aria-expanded', 'true');
  await owner.keyboard.press('ArrowRight');
  await expect(row(owner, 'İkinci alt').locator('> .row')).toBeFocused();
  await owner.keyboard.press('ArrowLeft');
  await expect(parent).toBeFocused();
  await owner.keyboard.press('Enter');
  await expect(titleBox(owner)).toHaveText(TREE_TITLE);

  const tabs = owner.getByTestId('tab');
  const active = tabs.and(owner.locator('[aria-selected="true"]'));
  await active.focus();
  const index = await tabs.evaluateAll((els) => els.findIndex((el) => el.getAttribute('aria-selected') === 'true'));
  const count = await tabs.count();
  const next = tabs.nth((index + 1) % count);
  await owner.keyboard.press('ArrowRight');
  await expect(next).toBeFocused();
  await expect(next).toHaveAttribute('aria-selected', 'false');
  await expect(next).toHaveAttribute('tabindex', '0');
  await owner.keyboard.press('Enter');
  await expect(next).toHaveAttribute('aria-selected', 'true');
});

test('a collapsed sidebar opens again: the topbar button, the left edge peek and cmd-backslash from the page body', async () => {
  await row(owner, TREE_TITLE).locator('> .row').click();
  await expect(titleBox(owner)).toHaveText(TREE_TITLE);
  const docked = owner.locator('[data-testid="sidebar"]:not(.floating)');
  const floating = owner.locator('[data-testid="sidebar"].floating');
  const open = owner.getByTestId('topbar').getByRole('button', { name: 'Kenar çubuğunu aç' });
  /** 'open' when the open button itself is what a click at its centre hits, else what is drawn over it. */
  const hitsOpen = () =>
    open.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (at && el.contains(at)) return 'open';
      const path: string[] = [];
      for (let n: Element | null = at; n && path.length < 4; n = n.parentElement) path.push(`${n.tagName.toLowerCase()}.${[...n.classList].join('.')}`);
      return path.join(' < ');
    });

  // Mouse: collapse, then the topbar's open button is visible; hovering it peeks the sidebar
  // without covering it, so a click (after the peek has drawn) docks the sidebar again.
  await sidebar(owner).hover();
  await sidebar(owner).getByRole('button', { name: 'Kenar çubuğunu kapat' }).click();
  await expect(docked).toHaveCount(0);
  await expect(open).toBeVisible();
  await open.hover();
  await expect(floating).toBeVisible();
  expect(await hitsOpen()).toBe('open');
  await open.click();
  await expect(docked).toBeVisible();
  await expect(floating).toHaveCount(0);
  await expect(open).toHaveCount(0);

  // The left edge peeks the sidebar; leaving it hides the peek; the peek's own button docks it.
  await sidebar(owner).getByRole('button', { name: 'Kenar çubuğunu kapat' }).click();
  await expect(docked).toHaveCount(0);
  await owner.mouse.move(640, 400);
  await expect(floating).toHaveCount(0);
  await owner.mouse.move(1, 400);
  await expect(floating).toBeVisible();
  await owner.mouse.move(900, 400);
  await expect(floating).toHaveCount(0);
  await owner.mouse.move(1, 400);
  await expect(floating).toBeVisible();
  await floating.getByRole('button', { name: 'Kenar çubuğunu aç' }).click();
  await expect(docked).toBeVisible();
  await expect(floating).toHaveCount(0);

  // Keyboard, with the focus in the page body: cmd-backslash collapses, a reload keeps it
  // collapsed (with the open button there), and cmd-backslash opens it again.
  await owner.mouse.move(900, 400);
  await titleBox(owner).click();
  await owner.keyboard.press('ControlOrMeta+\\');
  await expect(docked).toHaveCount(0);
  await expect(floating).toHaveCount(0);
  await owner.reload();
  await expect(open).toBeVisible();
  await expect(docked).toHaveCount(0);
  await titleBox(owner).click();
  await owner.keyboard.press('ControlOrMeta+\\');
  await expect(docked).toBeVisible();
  await expect(floating).toHaveCount(0);

  // The macOS desktop app's layout (data-desktop, desktop/src/preload.js: a draggable tab strip
  // over the window buttons) changes none of it.
  await owner.evaluate(() => (document.documentElement.dataset.desktop = 'darwin'));
  await sidebar(owner).hover();
  await sidebar(owner).getByRole('button', { name: 'Kenar çubuğunu kapat' }).click();
  await open.hover();
  await expect(floating).toBeVisible();
  expect(await hitsOpen()).toBe('open');
  await open.click();
  await expect(docked).toBeVisible();
  await owner.evaluate(() => delete document.documentElement.dataset.desktop);
});

test('layout matches the parity values at 1280x800 and 1920x1080; light, dark and system themes; no console errors', async () => {
  await row(owner, TREE_TITLE).first().locator('> .row').click();
  for (const size of [
    { width: 1280, height: 800 },
    { width: 1920, height: 1080 },
  ]) {
    await owner.setViewportSize(size);
    const m = await measure(owner);
    near(m.sidebar, 270);
    near(m.column, 720);
    near(m.topbar, 44);
    near(m.row, 30);
    expect(m.titleSize).toBe('40px');
    expect(m.titleLine).toBe('48px');
    expect(m.titleWeight).toBe('700');
  }

  // Full width: 96 px on each side of the content.
  await owner.getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitemcheckbox', { name: 'Tam genişlik' }).click();
  await owner.keyboard.press('Escape');
  let m = await measure(owner);
  near(m.column, m.main - 192);
  await owner.getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitemcheckbox', { name: 'Tam genişlik' }).click();
  await owner.keyboard.press('Escape');
  m = await measure(owner);
  near(m.column, 720);

  // Resize the sidebar by dragging its edge, then collapse it with cmd-backslash.
  const handle = owner.getByTestId('sidebar-resize');
  const box = (await handle.boundingBox())!;
  await owner.mouse.move(box.x + box.width / 2, box.y + 200);
  await owner.mouse.down();
  await owner.mouse.move(box.x + box.width / 2 + 60, box.y + 200, { steps: 5 });
  await owner.mouse.up();
  near((await measure(owner)).sidebar, 330);
  await owner.keyboard.press('ControlOrMeta+\\');
  await expect(sidebar(owner)).toBeHidden();
  await owner.keyboard.press('ControlOrMeta+\\');
  await expect(sidebar(owner)).toBeVisible();
  await handle.dblclick();
  near((await measure(owner)).sidebar, 270);

  await owner.setViewportSize({ width: 1280, height: 800 });
  const bg = () => owner.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector('[data-testid="sidebar"]')!).backgroundColor]);
  // The theme lives in Ayarlar > Tercihler and is saved to the account (users.prefs, Task 13).
  const pick = async (label: string) => {
    await sidebar(owner).getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
    const settings = owner.getByRole('dialog', { name: 'Ayarlar' });
    await settings.getByRole('tab', { name: 'Tercihler' }).click();
    const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/users/') && r.ok());
    await settings.getByLabel('Tema').selectOption({ label });
    await saved;
    await owner.keyboard.press('Escape');
    await expect(settings).toBeHidden();
  };
  await owner.emulateMedia({ colorScheme: 'light' });
  await pick('Açık');
  expect(await bg()).toEqual(['rgb(255, 255, 255)', 'rgb(249, 248, 247)']);
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'light.png') });
  await pick('Koyu');
  expect(await bg()).toEqual(['rgb(25, 25, 25)', 'rgb(32, 32, 32)']);
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'dark.png') });
  // The account remembers it: with the local copy gone, a reload still comes up dark.
  expect((await apiIn<{ user: { prefs: { theme?: string } } }>(owner, 'GET', '/auth/me')).user.prefs.theme).toBe('dark');
  await owner.evaluate(() => localStorage.removeItem('ern.theme'));
  await owner.reload();
  await expect(sidebar(owner)).toBeVisible();
  await expect.poll(async () => (await bg())[0]).toBe('rgb(25, 25, 25)');
  await pick('Sistem');
  expect((await bg())[0]).toBe('rgb(255, 255, 255)');
  await owner.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await bg())[0]).toBe('rgb(25, 25, 25)');
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'system-dark.png') });
  await owner.emulateMedia({ colorScheme: 'light' });

  expect(errors).toEqual([]);
  const unexpected = badResponses.filter((line) => !EXPECTED_BAD.some((re) => re.test(line)));
  expect(unexpected).toEqual([]);
  expect(badResponses.filter((line) => line.endsWith('POST /auth/login'))).toHaveLength(1);
});
