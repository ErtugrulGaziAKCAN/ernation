import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  anyRow, apiIn, comeBack, createWatch, hoverClick, joinViaUi, MEMBER, OWNER, pageIdOf, row, section, SHOTS, sidebar, signInViaUi, teamspaceRow, titleBox, typeTitle,
} from './helpers';

// Task 12: the Paylaş menu (Notion's levels, people, groups, guest invites,
// inheritance) and the teamspace screens (browse, create, settings). Runs
// after shell.spec.ts (playwright.config.ts projects) and signs its owner and
// member in; a second member and a guest join here.

const MEMBER2 = { email: 'uye2@ernation.test', name: 'İkinci Üye', password: 'e2e-sifre-uye-2' };
const GUEST = { email: 'misafir@ernation.test', name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' };
const SHARED = 'Paylaşılan Not';

// Every new browser context asks /auth/me once while signed out. The page taken away from the member
// is read once more when its tab shows it (Plan 4 P4-R35: a page the tree does not hold is read with
// GET /api/pages/:id): 404 is its "not found", allowed for that page alone once it is taken away.
const EXPECTED = [/^(owner|member|member2|guest) 401 GET \/auth\/me$/];
const { watch, errors, unexpected } = createWatch(EXPECTED);

test.describe.configure({ mode: 'serial' });

let contexts: BrowserContext[] = [];
let owner: Page;
let member: Page;
let member2: Page;
let browserRef: Browser;
let sharedId = '';

async function open(browser: Browser, who: string, clipboard = false) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (clipboard) await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  contexts.push(ctx);
  const page = await ctx.newPage();
  watch(page, who);
  return page;
}

const shareMenu = (page: Page) => page.getByRole('dialog', { name: 'Paylaş' });
const shareRow = (page: Page, name: string) => shareMenu(page).locator(`[data-testid="share-row"][data-name="${name}"]`);
const paylas = (page: Page) => page.getByTestId('topbar').getByRole('button', { name: 'Paylaş', exact: true });
async function openShare(page: Page) {
  await paylas(page).click();
  await expect(shareMenu(page)).toBeVisible();
  // Loaded: the invite box and the people list are there.
  await expect(shareMenu(page).getByTestId('share-list')).toBeVisible();
}
async function pickLevel(page: Page, opener: ReturnType<Page['getByRole']>, level: string) {
  await opener.click();
  await page.getByRole('menu', { name: 'İzin seviyesi' }).getByRole('menuitemradio', { name: new RegExp(`^${level}`) }).click();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  browserRef = browser;
  owner = await open(browser, 'owner', true);
  member = await open(browser, 'member');
  member2 = await open(browser, 'member2');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const invite = await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: MEMBER2.email, role: 'member' });
  await member2.goto('/login');
  await joinViaUi(member2, invite.url, MEMBER2);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  contexts = [];
});

test('the owner shares a private page with a member at "Yorum yapabilir"; it shows under Paylaşılanlar, read-only', async () => {
  await sidebar(owner).getByRole('button', { name: 'Yeni sayfa', exact: true }).click();
  await typeTitle(owner, SHARED);
  sharedId = pageIdOf(owner);
  await openShare(owner);
  const menu = shareMenu(owner);
  // Focus starts in the search box; a second press on Paylaş closes the menu and Paylaş keeps focus.
  await expect(menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' })).toBeFocused();
  await paylas(owner).click();
  await expect(shareMenu(owner)).toHaveCount(0);
  await openShare(owner);
  // A private page is shared with people only: no "everyone" row, no teamspace suggestions.
  await expect(menu.getByText('Çalışma alanındaki herkes')).toHaveCount(0);
  const box = menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' });
  await box.fill('Genel');
  await expect(menu.getByRole('option')).toHaveCount(0);
  // Only its owner is on it so far.
  await expect(menu.locator('[data-testid="share-row"]')).toHaveCount(1);
  // The caller's own row: "(Siz)", and read-only for a private page's owner.
  await expect(shareRow(owner, OWNER.name)).toContainText(`${OWNER.name} (Siz)`);
  await expect(shareRow(owner, OWNER.name)).toContainText('Tam erişim');
  await expect(shareRow(owner, OWNER.name).getByRole('button')).toHaveCount(0);

  await box.fill('üye');
  await menu.getByRole('option', { name: new RegExp(MEMBER.name) }).click();
  await menu.getByRole('button', { name: 'Davet seviyesi' }).click();
  const levels = owner.getByRole('menu', { name: 'İzin seviyesi' });
  // Notion's names with a line each; "İçerik düzenleyebilir" only on databases.
  await expect(levels.getByRole('menuitemradio')).toHaveText([
    /^Tam erişim.*paylaşabilir/,
    /^Düzenleyebilir/,
    /^Yorum yapabilir/,
    /^Görüntüleyebilir/,
  ]);
  await expect(levels.getByText('İçerik düzenleyebilir')).toHaveCount(0);
  await levels.getByRole('menuitemradio', { name: /^Yorum yapabilir/ }).click();
  await menu.getByRole('button', { name: 'Davet et', exact: true }).click();
  await expect(shareRow(owner, MEMBER.name)).toContainText('Yorum yapabilir');
  await expect(menu.getByTestId('share-inherit')).toContainText('Bu sayfanın kendi izinleri var');
  await owner.keyboard.press('Escape');
  await expect(shareMenu(owner)).toHaveCount(0);
  await expect(paylas(owner)).toBeFocused();

  await comeBack(member);
  await expect(section(member, 'shared').locator(`[data-testid="page-row"][data-title="${SHARED}"]`)).toBeVisible({ timeout: 10_000 });
  await row(member, SHARED).locator('> .row').click();
  await expect(titleBox(member)).toHaveText(SHARED);
  await expect(titleBox(member)).toHaveAttribute('contenteditable', 'false');
  // The live body is connected (read-only for "Yorum yapabilir"): the next test takes the access away from an open room.
  await expect(member.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(member.getByTestId('read-only-chip')).toBeVisible();
  // Read-only menu for the member: the dialog takes focus, their own row has no picker; Escape gives focus back to Paylaş.
  await openShare(member);
  await expect(shareMenu(member)).toBeFocused();
  await expect(shareRow(member, MEMBER.name)).toContainText(`${MEMBER.name} (Siz)`);
  await expect(shareRow(member, MEMBER.name)).toContainText('Yorum yapabilir');
  await expect(shareMenu(member).getByRole('button', { name: /izin seviyesi/ })).toHaveCount(0);
  await member.keyboard.press('Escape');
  await expect(shareMenu(member)).toHaveCount(0);
  await expect(paylas(member)).toBeFocused();
});

test('"Erişim yok" takes the page away from the member at their next tree refresh; its URL shows "Sayfa bulunamadı"', async () => {
  await openShare(owner);
  EXPECTED.push(new RegExp(`^member 404 GET /api/pages/${sharedId}$`));
  await pickLevel(owner, shareRow(owner, MEMBER.name).getByRole('button', { name: `${MEMBER.name} için izin seviyesi` }), 'Erişim yok');
  await expect(shareRow(owner, MEMBER.name)).toHaveCount(0);
  await owner.keyboard.press('Escape');

  await comeBack(member);
  await expect(anyRow(member, SHARED)).toHaveCount(0, { timeout: 10_000 });
  await expect(member.getByText('Sayfa bulunamadı.')).toBeVisible();
  await member.goto(`/p/${sharedId}`);
  await expect(member.getByText('Sayfa bulunamadı.')).toBeVisible();
});

test('sharing with an unknown email shows a copyable guest invite link; the guest joins and sees only that page', async () => {
  await openShare(owner);
  const menu = shareMenu(owner);
  await menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' }).fill(GUEST.email);
  await expect(menu.getByRole('option', { name: `Davet et: ${GUEST.email}` })).toBeVisible();
  await pickLevel(owner, menu.getByRole('button', { name: 'Davet seviyesi' }), 'Görüntüleyebilir');
  await menu.getByRole('button', { name: 'Davet et', exact: true }).click();
  const link = menu.getByRole('textbox', { name: 'Davet bağlantısı' });
  await expect(link).toHaveValue(/\/join#[A-Za-z0-9_-]{43}$/);
  const url = await link.inputValue();
  await menu.getByRole('button', { name: 'Davet bağlantısını kopyala' }).click();
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(url);
  // The invite waits in the list until it is used.
  await expect(menu.locator(`[data-testid="share-pending"][data-email="${GUEST.email}"]`)).toContainText('Davet bekliyor');
  // The page's own link is copyable too.
  await menu.getByRole('button', { name: 'Bağlantıyı kopyala', exact: true }).click();
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(new URL(`/p/${sharedId}`, owner.url()).href);
  await owner.keyboard.press('Escape');

  const guest = await open(browserRef, 'guest');
  await guest.goto('/login');
  await joinViaUi(guest, url, GUEST);
  await expect(section(guest, 'shared').locator(`[data-testid="page-row"][data-title="${SHARED}"]`)).toBeVisible();
  await expect(sidebar(guest).locator('[data-testid="page-row"]')).toHaveCount(1);
  await expect(section(guest, 'teamspaces')).toHaveCount(0);
  await expect(section(guest, 'private')).toHaveCount(0);
  await row(guest, SHARED).locator('> .row').click();
  await expect(titleBox(guest)).toHaveText(SHARED);
  await expect(titleBox(guest)).toHaveAttribute('contenteditable', 'false');

  // The owner now sees the guest as a person on the page, no longer as a pending invite.
  await openShare(owner);
  await expect(shareRow(owner, GUEST.name)).toContainText('Görüntüleyebilir');
  await expect(shareMenu(owner).locator('[data-testid="share-pending"]')).toHaveCount(0);
  await owner.keyboard.press('Escape');
});

test('a member creates a closed teamspace; another member sees it in the browser without "Katıl"; the owner adds them', async () => {
  // The member creates it from the Teamspace'ler section.
  await hoverClick(section(member, 'teamspaces').locator('.section-header'), 'Teamspace oluştur');
  const create = member.getByRole('dialog', { name: 'Yeni teamspace' });
  await create.getByLabel('Teamspace adı').fill('Kapalı Ekip');
  await create.getByRole('radio', { name: /^Kapalı/ }).check();
  await create.getByRole('button', { name: 'Teamspace oluştur' }).click();
  await expect(create).toHaveCount(0);
  await expect(teamspaceRow(member, 'Kapalı Ekip')).toBeVisible();
  await apiIn(member, 'POST', '/api/teamspaces', { name: 'Açık Kulüp', access: 'open' });

  // The second member: listed, closed, no Katıl; an open one can be joined.
  await sidebar(member2).getByRole('button', { name: "Teamspace'lere göz at" }).click();
  const browse = member2.getByRole('dialog', { name: "Teamspace'lere göz at" });
  const closedRow = browse.locator('[data-testid="ts-browse-row"][data-name="Kapalı Ekip"]');
  await expect(closedRow).toContainText('Kapalı');
  await expect(closedRow.getByRole('button', { name: 'Katıl' })).toHaveCount(0);
  const openRow = browse.locator('[data-testid="ts-browse-row"][data-name="Açık Kulüp"]');
  await openRow.getByRole('button', { name: 'Katıl' }).click();
  await expect(openRow.getByRole('button', { name: 'Katıl' })).toHaveCount(0);
  await expect(openRow).toContainText('Üyesiniz');
  await member2.keyboard.press('Escape');
  await expect(teamspaceRow(member2, 'Kapalı Ekip')).toHaveCount(0);

  // The workspace owner opens its settings from the browser and adds the second member.
  await sidebar(owner).getByRole('button', { name: "Teamspace'lere göz at" }).click();
  const ownerBrowse = owner.getByRole('dialog', { name: "Teamspace'lere göz at" });
  await ownerBrowse.locator('[data-testid="ts-browse-row"][data-name="Kapalı Ekip"]').getByRole('button', { name: 'Ayarlar' }).click();
  const settings = owner.getByRole('dialog', { name: 'Kapalı Ekip ayarları' });
  await expect(settings.getByRole('tab', { name: 'Genel' })).toHaveAttribute('aria-selected', 'true');
  await expect(settings.getByLabel('Teamspace adı')).toHaveValue('Kapalı Ekip');
  await settings.getByRole('tab', { name: 'Üyeler' }).click();
  await expect(settings.locator('[data-testid="ts-member"]')).toHaveCount(1);
  await settings.getByRole('combobox', { name: 'Üye ekle' }).fill('ikinci');
  await settings.getByRole('option', { name: new RegExp(MEMBER2.name) }).click();
  await settings.getByRole('button', { name: 'Ekle', exact: true }).click();
  await expect(settings.locator(`[data-testid="ts-member"][data-name="${MEMBER2.name}"]`)).toContainText('Üye');
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await expect(owner.locator('.toast')).toHaveCount(0, { timeout: 10_000 });
    await owner.screenshot({ path: join(SHOTS, 'teamspace-settings.png') });
  }
  await settings.getByRole('tab', { name: 'İzinler' }).click();
  await expect(settings.getByTestId('ts-level-owners')).toContainText('Tam erişim');
  await expect(settings.getByTestId('ts-level-everyone')).toContainText('Erişim yok');
  // The level menu by keyboard: Enter opens it on the checked level, arrows move, Enter picks, focus returns to the trigger.
  const membersLevel = settings.getByRole('button', { name: 'Teamspace üyeleri: İzin seviyesi' });
  await membersLevel.focus();
  await owner.keyboard.press('Enter');
  const levelMenu = owner.getByRole('menu', { name: 'İzin seviyesi' });
  await expect(levelMenu.getByRole('menuitemradio', { name: /^Tam erişim/ })).toBeFocused();
  await owner.keyboard.press('End');
  await expect(levelMenu.getByRole('menuitemradio', { name: /^Görüntüleyebilir/ })).toBeFocused();
  await owner.keyboard.press('Home');
  await owner.keyboard.press('ArrowDown');
  await expect(levelMenu.getByRole('menuitemradio', { name: /^Düzenleyebilir/ })).toBeFocused();
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/teamspaces/') && r.ok());
  await owner.keyboard.press('Enter');
  await saved;
  await expect(levelMenu).toHaveCount(0);
  await expect(membersLevel).toBeFocused();
  await expect(membersLevel).toHaveText('Düzenleyebilir');
  // Escape on the menu closes only the menu.
  await owner.keyboard.press('Space');
  await expect(levelMenu).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(levelMenu).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(membersLevel).toBeFocused();
  // aria-modal: Tab and Shift+Tab stay inside the window.
  const inside = () => owner.evaluate(() => !!document.activeElement?.closest('[role="dialog"][aria-modal="true"]'));
  for (let i = 0; i < 12; i++) {
    await owner.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
  for (let i = 0; i < 12; i++) {
    await owner.keyboard.press('Shift+Tab');
    expect(await inside()).toBe(true);
  }
  await owner.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);

  await comeBack(member2);
  await expect(teamspaceRow(member2, 'Kapalı Ekip')).toBeVisible({ timeout: 10_000 });

  // Leaving a teamspace from its settings closes the window.
  await hoverClick(teamspaceRow(member2, 'Açık Kulüp').locator('> .row'), 'Teamspace seçenekleri');
  await member2.getByRole('menuitem', { name: 'Teamspace ayarları' }).click();
  const own = member2.getByRole('dialog', { name: 'Açık Kulüp ayarları' });
  await own.getByRole('tab', { name: 'Üyeler' }).click();
  await own.getByRole('button', { name: 'Ayrıl' }).click();
  await expect(own).toHaveCount(0);
});

test('on a teamspace page the menu shows the groups and "everyone"; a child inherits, customizes and goes back with "Devralmaya dön"', async () => {
  await hoverClick(teamspaceRow(owner, 'Genel').locator('> .row'), 'Sayfa ekle');
  await typeTitle(owner, 'Ekip Planı');
  await hoverClick(row(owner, 'Ekip Planı').locator('> .row'), 'İçine sayfa ekle');
  await typeTitle(owner, 'Alt Plan');
  await openShare(owner);
  const menu = shareMenu(owner);
  await expect(menu.getByTestId('share-inherit')).toHaveText(/Üst sayfadan devralınıyor: Ekip Planı/);
  await expect(menu.locator('[data-testid="share-row"][data-principal="w"]')).toContainText('Çalışma alanındaki herkes');
  await expect(menu.locator('[data-testid="share-row"][data-principal="w"]')).toContainText('Görüntüleyebilir');
  await expect(menu.locator('[data-testid="share-row"][data-name="Genel üyeleri"]')).toContainText('Tam erişim');
  // The owner reaches it through the teamspace groups: a read-only "(Siz)" row leads the list.
  await expect(menu.locator('[data-testid="share-row"]').first()).toContainText(`${OWNER.name} (Siz)`);
  await expect(shareRow(owner, OWNER.name).getByRole('button')).toHaveCount(0);

  await menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' }).fill('ikinci');
  await menu.getByRole('option', { name: new RegExp(MEMBER2.name) }).click();
  await menu.getByRole('button', { name: 'Davet et', exact: true }).click();
  await expect(shareRow(owner, MEMBER2.name)).toContainText('Düzenleyebilir');
  await expect(menu.getByTestId('share-inherit')).toContainText('Bu sayfanın kendi izinleri var');
  if (SHOTS) {
    await expect(owner.locator('.toast')).toHaveCount(0, { timeout: 10_000 });
    await owner.screenshot({ path: join(SHOTS, 'share-menu.png') });
    // Task 16: the same menu in the dark theme (the account follows the system).
    await owner.emulateMedia({ colorScheme: 'dark' });
    await owner.screenshot({ path: join(SHOTS, 'share-menu-dark.png') });
    await owner.emulateMedia({ colorScheme: 'light' });
  }

  await menu.getByRole('button', { name: 'Devralmaya dön' }).click();
  await expect(menu.getByTestId('share-inherit')).toHaveText(/Üst sayfadan devralınıyor: Ekip Planı/);
  await expect(shareRow(owner, MEMBER2.name)).toHaveCount(0);
  await owner.keyboard.press('Escape');
});

test('no console errors and no unexpected error answers', async () => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
