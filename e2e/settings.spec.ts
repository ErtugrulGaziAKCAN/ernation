import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiIn, createWatch, joinViaUi, OWNER, section, SHOTS, sidebar, signInViaUi } from './helpers';

// Task 13: the settings window (Hesabım, Tercihler, Bağlantılar → Erişim
// anahtarları, Kişiler, Teamspace'ler). Runs last (playwright.config.ts): it
// changes a new member's role, password and sessions and finally disables
// them. The guest of share.spec.ts shows in Misafirler.

const NEWBIE = { email: 'yeni@ernation.test', name: 'Yeni Üye', password: 'e2e-sifre-yeni-1' };
const NEW_PASSWORD = 'e2e-sifre-yeni-2';
const GUEST_NAME = 'Misafir Kişi';
const SHARED = 'Paylaşılan Not';

// Deliberate ≥ 400 answers: a fresh context asks /auth/me while signed out;
// after "Tüm cihazlardan çıkış" and after being disabled, the newbie's open
// client gets 401s from its next tree or change-log request.
const { watch, errors, unexpected } = createWatch([
  /^(owner|newbie) 401 GET \/auth\/me$/,
  /^newbie 401 GET \/api\/(changes|tree)$/,
]);

test.describe.configure({ mode: 'serial' });

let contexts: BrowserContext[] = [];
let owner: Page;
let newbie: Page;
let browserRef: Browser;

async function open(browser: Browser, who: string) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  contexts.push(ctx);
  const page = await ctx.newPage();
  watch(page, who);
  return page;
}

const settings = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
const settingsRow = (page: Page) => sidebar(page).getByRole('button', { name: /^Ayarlar(, .+)?$/ });
async function openSettings(page: Page, tab: string) {
  await settingsRow(page).click();
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole('tab', { name: tab }).click();
}
const person = (page: Page, email: string) => settings(page).locator(`[data-testid="person-row"][data-email="${email}"]`);
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test.beforeAll(async ({ browser }) => {
  browserRef = browser;
  owner = await open(browser, 'owner');
  await signInViaUi(owner, OWNER);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  contexts = [];
});

test('Ayarlar opens from the sidebar as a window with a list on the left; arrows move through it; Escape closes it', async () => {
  await settingsRow(owner).click();
  const win = settings(owner);
  await expect(win).toBeVisible();
  const nav = win.getByRole('tablist', { name: 'Ayarlar bölümleri' });
  // The owner also gets Çalışma alanı > Genel (workspace name and icon), Notion'dan taşıma (Plan 8 Task 1) and Yedekler (Plan 9 Task 3).
  await expect(nav.getByRole('tab')).toHaveText(['Hesabım', 'Tercihler', 'Bağlantılar', 'Genel', 'Kişiler', "Teamspace'ler", "Notion'dan taşıma", 'Yedekler']);
  await expect(nav.getByRole('tab', { name: 'Hesabım' })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByTestId('settings-account')).toBeVisible();
  await nav.getByRole('tab', { name: 'Hesabım' }).focus();
  await owner.keyboard.press('ArrowDown');
  await expect(nav.getByRole('tab', { name: 'Tercihler' })).toBeFocused();
  await expect(win.getByTestId('settings-preferences')).toBeVisible();
  await owner.keyboard.press('End');
  await expect(nav.getByRole('tab', { name: 'Yedekler' })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByTestId('settings-backups')).toBeVisible();
  await owner.keyboard.press('ArrowUp');
  await expect(nav.getByRole('tab', { name: "Notion'dan taşıma" })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByTestId('settings-import')).toBeVisible();
  await owner.keyboard.press('ArrowUp');
  await expect(nav.getByRole('tab', { name: "Teamspace'ler" })).toHaveAttribute('aria-selected', 'true');
  await expect(win.locator('[data-testid="settings-teamspace"][data-name="Genel"]')).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(win).toBeHidden();
  await expect(settingsRow(owner)).toBeFocused();
});

test('Kişiler: the owner creates an invite, copies the link; a new context joins and shows as a member; the invite leaves Bekleyen davetler', async () => {
  await openSettings(owner, 'Kişiler');
  const win = settings(owner);
  await win.getByRole('button', { name: 'Üye ekle' }).click();
  const dialog = owner.getByRole('dialog', { name: 'Çalışma alanına davet et' });
  await dialog.getByLabel('E-posta').fill(NEWBIE.email);
  await dialog.getByLabel('Rol').selectOption('member');
  await dialog.getByRole('button', { name: 'Davet bağlantısı oluştur' }).click();
  const link = dialog.getByTestId('invite-link').getByRole('textbox');
  await expect(link).toHaveValue(/\/join#[A-Za-z0-9_-]{43}$/);
  const url = await link.inputValue();
  await dialog.getByRole('button', { name: 'Bağlantıyı kopyala' }).click();
  expect(await clipboard(owner)).toBe(url);
  await owner.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(win).toBeVisible();

  await win.getByRole('tab', { name: /^Bekleyen davetler/ }).click();
  await expect(win.locator(`[data-testid="invite-row"][data-email="${NEWBIE.email}"]`)).toContainText('Davet eden: Sahip Kişi');

  newbie = await open(browserRef, 'newbie');
  await newbie.goto('/login');
  await joinViaUi(newbie, await clipboard(owner), NEWBIE);
  await expect(section(newbie, 'teamspaces')).toBeVisible();

  await owner.keyboard.press('Escape');
  await openSettings(owner, 'Kişiler');
  await expect(person(owner, NEWBIE.email)).toContainText(NEWBIE.name);
  await expect(person(owner, NEWBIE.email)).toContainText('Üye');
  await settings(owner).getByRole('tab', { name: /^Bekleyen davetler/ }).click();
  await expect(settings(owner).locator(`[data-testid="invite-row"][data-email="${NEWBIE.email}"]`)).toHaveCount(0);
  await owner.keyboard.press('Escape');
});

test('Hesabım: the newbie renames themselves, picks an emoji, changes the password, signs out everywhere and signs in with the new one', async () => {
  await openSettings(newbie, 'Hesabım');
  const win = settings(newbie);
  const name = win.getByLabel('Tercih edilen ad');
  await name.fill('Yeni Üye Kişi');
  const saved = newbie.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/users/') && r.ok());
  await name.press('Enter');
  await saved;
  await expect(win.locator('.settings-nav-me-name')).toHaveText('Yeni Üye Kişi');
  await win.getByRole('button', { name: 'Profil simgesini değiştir' }).click();
  await newbie.getByRole('option', { name: 'Tilki', exact: true }).click();
  await expect(win.locator('.settings-nav-me .avatar')).toHaveText('🦊');

  await win.getByRole('button', { name: 'Şifreyi değiştir' }).click();
  const pw = newbie.getByRole('dialog', { name: 'Şifreyi değiştir' });
  await pw.getByLabel('Mevcut şifre').fill(NEWBIE.password);
  await pw.getByLabel('Yeni şifre', { exact: true }).fill('kisa');
  await pw.getByLabel('Yeni şifre (tekrar)').fill('kisa');
  await pw.getByRole('button', { name: 'Şifreyi değiştir' }).click();
  await expect(pw.getByRole('alert')).toHaveText('Şifre en az 8 karakter olmalı.');
  await pw.getByLabel('Yeni şifre', { exact: true }).fill(NEW_PASSWORD);
  await pw.getByLabel('Yeni şifre (tekrar)').fill(NEW_PASSWORD);
  await pw.getByRole('button', { name: 'Şifreyi değiştir' }).click();
  await expect(pw).toBeHidden({ timeout: 15_000 });
  await expect(newbie.getByText('Şifreniz değiştirildi.', { exact: false })).toBeVisible();

  await win.getByRole('button', { name: 'Tüm cihazlardan çıkış' }).click();
  await newbie.getByRole('dialog', { name: 'Tüm cihazlardan çıkış yapılsın mı?' }).getByRole('button', { name: 'Hepsinden çıkış yap' }).click();
  await expect(newbie).toHaveURL(/\/login/);
  expect((await newbie.context().cookies()).some((c) => c.name === 'ern_session' && c.value)).toBe(false);
  await signInViaUi(newbie, { email: NEWBIE.email, password: NEW_PASSWORD });
});

test('the owner turns the newbie into a guest: their open client loses Teamspace\'ler; back to member restores it', async () => {
  await openSettings(owner, 'Kişiler');
  const row = person(owner, NEWBIE.email);
  await row.getByRole('button', { name: 'Yeni Üye Kişi rolü' }).click();
  const menu = owner.getByRole('menu', { name: 'Yeni Üye Kişi rolü' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
  await menu.getByRole('menuitemradio', { name: /^Misafir/ }).click();
  await expect(owner.getByText('Yeni Üye Kişi artık Misafir.')).toBeVisible();
  // Their sidebar follows at the next poll (an `acl` row under u:<them>, then the tree with the new role).
  await expect(section(newbie, 'teamspaces')).toHaveCount(0, { timeout: 15_000 });
  await expect(section(newbie, 'private')).toHaveCount(0);

  await settings(owner).getByRole('tab', { name: /^Misafirler/ }).click();
  await person(owner, NEWBIE.email).getByRole('button', { name: 'Yeni Üye Kişi rolü' }).click();
  await owner.getByRole('menu', { name: 'Yeni Üye Kişi rolü' }).getByRole('menuitemradio', { name: /^Üye(?!lik)/ }).click();
  await expect(section(newbie, 'teamspaces')).toBeVisible({ timeout: 15_000 });
  await owner.keyboard.press('Escape');
});

test('Misafirler lists the guest with the page shared with them; Üyeler shows roles (screenshot)', async () => {
  await openSettings(owner, 'Kişiler');
  await settings(owner).getByRole('tab', { name: /^Misafirler/ }).click();
  const guestRow = settings(owner).locator('[data-testid="person-row"]', { hasText: GUEST_NAME });
  await expect(guestRow.getByRole('button', { name: SHARED })).toBeVisible();
  await settings(owner).getByRole('tab', { name: /^Üyeler/ }).click();
  await expect(person(owner, OWNER.email)).toContainText('Çalışma alanı sahibi');
  // The owner's own row: no menu (nobody disables themselves).
  await expect(person(owner, OWNER.email).getByRole('button', { name: /için seçenekler$/ })).toHaveCount(0);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await owner.screenshot({ path: join(SHOTS, 'settings-people.png') });
  }
  await owner.keyboard.press('Escape');
});

test('pending invites are revoked from the share menu and from Bekleyen davetler; the link stops working', async () => {
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user;
  const { page } = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: me.id }, title: 'İptal Denemesi' });
  await owner.goto(`/p/${page.id}`);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Paylaş', exact: true }).click();
  const menu = owner.getByRole('dialog', { name: 'Paylaş' });
  await menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' }).fill('iptal@ernation.test');
  await menu.getByRole('button', { name: 'Davet et', exact: true }).click();
  await expect(menu.locator('[data-testid="share-pending"][data-email="iptal@ernation.test"]')).toBeVisible();
  await menu.getByRole('button', { name: 'Daveti iptal et: iptal@ernation.test' }).click();
  await expect(menu.locator('[data-testid="share-pending"]')).toHaveCount(0);
  await owner.keyboard.press('Escape');

  const url = (await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: 'vazgec@ernation.test', role: 'guest' })).url;
  await openSettings(owner, 'Kişiler');
  await settings(owner).getByRole('tab', { name: /^Bekleyen davetler/ }).click();
  await settings(owner).getByRole('button', { name: 'Daveti iptal et: vazgec@ernation.test' }).click();
  await expect(owner.getByText('Davet iptal edildi.')).toBeVisible();
  await expect(settings(owner).locator('[data-testid="invite-row"]')).toHaveCount(0);
  // Outside the page (not a browser answer): the revoked link is unknown now.
  const join = await owner.request.post('/auth/join', { data: { token: url.slice(url.indexOf('#') + 1), name: 'X', key: 'A'.repeat(43), salt: 'A'.repeat(22) } });
  const status = join.status();
  expect(status).toBe(404);
  await owner.keyboard.press('Escape');
});

test('Erişim anahtarları: a new token is shown once with copy, works as Bearer, and revoking it ends it at once (screenshot, value masked)', async () => {
  await openSettings(owner, 'Bağlantılar');
  const win = settings(owner);
  await expect(win.getByRole('heading', { name: 'Erişim anahtarları' })).toBeVisible();
  await win.getByLabel('Anahtar adı').fill('E2E ajanı');
  await win.getByRole('button', { name: 'Anahtar oluştur' }).click();
  const field = win.getByTestId('new-token').getByRole('textbox');
  await expect(field).toHaveValue(/^ern_[A-Za-z0-9_-]{43}$/);
  const token = await field.inputValue();
  await win.getByRole('button', { name: 'Anahtarı kopyala' }).click();
  expect(await clipboard(owner)).toBe(token);
  await expect(win.locator('[data-testid="token-row"][data-label="E2E ajanı"]')).toContainText('Hiç kullanılmadı');
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await owner.screenshot({ path: join(SHOTS, 'settings-tokens.png'), mask: [field] });
  }
  const bearer = { authorization: `Bearer ${token}` };
  expect((await owner.request.get('/auth/me', { headers: bearer })).status()).toBe(200);

  // Shown once: reopening the section lists the token without its value.
  await owner.keyboard.press('Escape');
  await openSettings(owner, 'Bağlantılar');
  await expect(settings(owner).getByTestId('new-token')).toHaveCount(0);
  await expect(settings(owner).locator('[data-testid="token-row"][data-label="E2E ajanı"]')).toContainText('Son kullanım');
  await settings(owner).getByRole('button', { name: 'İptal et: E2E ajanı' }).click();
  await expect(settings(owner).locator('[data-testid="token-row"]')).toHaveCount(0);
  expect((await owner.request.get('/auth/me', { headers: bearer })).status()).toBe(401);
  await owner.keyboard.press('Escape');
});

test('disabling the newbie ends their session: their open client goes to the sign-in page', async () => {
  await openSettings(owner, 'Kişiler');
  const row = person(owner, NEWBIE.email);
  await row.getByRole('button', { name: 'Yeni Üye Kişi için seçenekler' }).click();
  await owner.getByRole('menuitem', { name: 'Devre dışı bırak' }).click();
  await expect(row).toContainText('Devre dışı');
  await expect(newbie).toHaveURL(/\/login/, { timeout: 15_000 });
  // Turning them back on leaves the old session gone.
  await row.getByRole('button', { name: 'Yeni Üye Kişi için seçenekler' }).click();
  await owner.getByRole('menuitem', { name: 'Yeniden etkinleştir' }).click();
  await expect(row).not.toContainText('Devre dışı');
  await owner.keyboard.press('Escape');
});

test('Çalışma alanı > Genel: the owner names the workspace and gives it an icon; the sidebar and the workspace menu show them', async () => {
  await openSettings(owner, 'Genel');
  const win = settings(owner);
  await win.getByLabel('Ad', { exact: true }).fill('Ekip Alanı');
  await win.getByLabel('Simge', { exact: true }).fill('🚀');
  await win.getByRole('button', { name: 'Kaydet' }).click();
  await expect(owner.getByText('Çalışma alanı kaydedildi.')).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(sidebar(owner).getByTestId('workspace-name')).toHaveText('Ekip Alanı');
  await expect(sidebar(owner).locator('.workspace-avatar')).toHaveText('🚀');
  await sidebar(owner).getByRole('button', { name: 'Çalışma alanı menüsü' }).click();
  await expect(owner.getByRole('menu', { name: 'Çalışma alanı menüsü' }).locator('.menu-account-name')).toHaveText('Ekip Alanı');
  await owner.keyboard.press('Escape');
});

test('Çalışma alanı > Genel: the owner sets the per-file upload limit; a value outside 1–100 is not sent', async () => {
  await openSettings(owner, 'Genel');
  const win = settings(owner);
  const limit = win.getByLabel('Dosya başına en çok (MB)');
  await expect(limit).toHaveValue('20');
  await limit.fill('0');
  await win.getByRole('button', { name: 'Kaydet' }).click();
  expect(await limit.evaluate((el: HTMLInputElement) => el.validity.rangeUnderflow)).toBe(true);
  await limit.fill('50');
  await win.getByRole('button', { name: 'Kaydet' }).click();
  await expect(owner.getByText('Çalışma alanı kaydedildi.')).toBeVisible();
  // The earlier test's "kaydedildi" toast may still be up, so wait for the stored value itself.
  await expect.poll(async () => (await apiIn<{ workspace: { max_file_mb: number } }>(owner, 'GET', '/api/tree')).workspace.max_file_mb).toBe(50);
  await apiIn(owner, 'PATCH', '/api/workspace', { max_file_mb: 20 });
  await owner.keyboard.press('Escape');
});

test('the owner stepping down from owner confirms first: Vazgeç keeps the role, confirming applies it', async () => {
  await openSettings(owner, 'Kişiler');
  // A second owner first (no confirmation: it is not the caller's own role).
  await person(owner, 'uye2@ernation.test').getByRole('button', { name: 'İkinci Üye rolü' }).click();
  await owner.getByRole('menu', { name: 'İkinci Üye rolü' }).getByRole('menuitemradio', { name: /^Çalışma alanı sahibi/ }).click();
  await expect(person(owner, 'uye2@ernation.test')).toContainText('Çalışma alanı sahibi');

  const mine = person(owner, OWNER.email);
  const pick = async () => {
    await mine.getByRole('button', { name: 'Sahip Kişi rolü' }).click();
    await owner.getByRole('menu', { name: 'Sahip Kişi rolü' }).getByRole('menuitemradio', { name: /^Üye(?!lik)/ }).click();
  };
  await pick();
  const confirm = owner.getByRole('dialog', { name: 'Sahiplikten ayrılmak istiyor musunuz?' });
  await expect(confirm).toContainText('çalışma alanı sahibi yetkilerinizi kaybedeceksiniz');
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toBeHidden();
  expect((await apiIn<{ user: { role: string } }>(owner, 'GET', '/auth/me')).user.role).toBe('owner');
  await expect(mine).toContainText('Çalışma alanı sahibi');

  await pick();
  await confirm.getByRole('button', { name: 'Sahiplikten ayrıl' }).click();
  await expect(owner.getByText('Sahip Kişi artık Üye.')).toBeVisible();
  expect((await apiIn<{ user: { role: string } }>(owner, 'GET', '/auth/me')).user.role).toBe('member');
  // The window follows the new role: no workspace Genel section for a member.
  await expect(settings(owner).getByRole('tab', { name: 'Genel' })).toHaveCount(0, { timeout: 15_000 });
  await owner.keyboard.press('Escape');
});

test('no console errors and no unexpected error answers', async () => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
