import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ERRORS } from '../shared/src/errors';
import { apiIn, createWatch, MEMBER, OWNER, section, SHOTS, sidebar, signInViaUi } from './helpers';

// Task 15: the interface in English and Turkish. The owner (a Turkish
// browser) picks English in Settings > Preferences: it applies at once, stays
// after a reload and is saved to the account. The member's browser is English
// and has no choice saved, so it is English from the sign-in page on. Server
// errors (404 page, 403 toast, a used invite) come in English by code; no
// Turkish server text shows anywhere.

const SHARED_TITLE = 'Language test page';
const GUEST = { email: 'guest-en@ernation.test', name: 'Guest Person', password: 'e2e-guest-pass-1' };

// Deliberate ≥ 400 answers: fresh contexts ask /auth/me while signed out; one
// wrong password; a page id that does not exist; a rename the server refuses
// (the member's tree is held stale on purpose); the second use of an invite.
const { watch, errors, unexpected } = createWatch([
  /^(owner|member|guest|late) 401 GET \/auth\/me$/,
  /^member 401 POST \/auth\/login$/,
  /^owner 404 GET \/api\/pages\/[0-9a-f-]+(\/share)?$/,
  /^member 403 PATCH \/api\/pages\/[0-9a-f-]+$/,
  /^late 410 POST \/auth\/join$/,
  /^member 400 PATCH \/api\/users\/[0-9a-f-]+$/,
]);

test.describe.configure({ mode: 'serial' });

let contexts: BrowserContext[] = [];
let owner: Page;
let browserRef: Browser;
let sharedId: string;
let member: Page;

async function open(browser: Browser, who: string, locale: string) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale, colorScheme: 'light' });
  contexts.push(ctx);
  const page = await ctx.newPage();
  watch(page, who);
  return page;
}

/** No Turkish error text of the server anywhere on the page. */
async function noTurkishServerText(page: Page) {
  const text = await page.locator('body').innerText();
  expect(Object.values(ERRORS).filter((t) => text.includes(t))).toEqual([]);
}

const settingsDialog = (page: Page, name: string) => page.getByRole('dialog', { name });
const lang = (page: Page) => page.evaluate(() => document.documentElement.lang);

test.beforeAll(async ({ browser }) => {
  browserRef = browser;
  owner = await open(browser, 'owner', 'tr-TR');
  await signInViaUi(owner, OWNER);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  contexts = [];
});

test('a Turkish browser starts in Turkish; choosing English in Preferences switches at once, is saved and survives a reload (screenshots)', async () => {
  await expect(sidebar(owner).getByRole('button', { name: 'Ayarlar', exact: true })).toBeVisible();
  expect(await lang(owner)).toBe('tr');

  await sidebar(owner).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  await settingsDialog(owner, 'Ayarlar').getByRole('tab', { name: 'Tercihler' }).click();
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/users/') && r.ok());
  await settingsDialog(owner, 'Ayarlar').getByLabel('Dil', { exact: true }).selectOption({ label: 'English' });
  // At once, without a reload: the open window, its tabs and the sidebar behind it.
  const settings = settingsDialog(owner, 'Settings');
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('tab')).toHaveText(['My account', 'Preferences', 'Connections', 'People', 'Teamspaces']);
  await expect(settings.getByLabel('Language', { exact: true })).toHaveValue('en');
  await expect(settings.getByLabel('Theme', { exact: true })).toBeVisible();
  expect(await lang(owner)).toBe('en');
  await saved;
  await expect(owner.getByText('Preference saved.')).toBeVisible();
  expect((await apiIn<{ user: { prefs: { lang?: string } } }>(owner, 'GET', '/auth/me')).user.prefs.lang).toBe('en');
  await noTurkishServerText(owner);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await owner.screenshot({ path: join(SHOTS, 'en-settings.png') });
  }
  await owner.keyboard.press('Escape');

  // The sidebar in English.
  for (const name of ['Search', 'Home', 'Inbox', 'Settings', 'Trash']) {
    await expect(sidebar(owner).getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect(section(owner, 'private')).toContainText('Private');
  await expect(section(owner, 'teamspaces')).toContainText('Teamspaces');

  // Stays after a reload; with the local copy gone the account still says English.
  await owner.reload();
  await expect(sidebar(owner).getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  expect(await lang(owner)).toBe('en');
  await owner.evaluate(() => localStorage.removeItem('ern.lang'));
  await owner.reload();
  await expect(sidebar(owner).getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  expect(await lang(owner)).toBe('en');
});

test('the share menu is English; a missing page shows the English not-found view (screenshot)', async () => {
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user;
  const created = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: me.id }, title: SHARED_TITLE });
  sharedId = created.page.id;
  await owner.goto(`/p/${sharedId}`);
  await expect(owner.getByTestId('page-title')).toHaveText(SHARED_TITLE);
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'en-shell.png') });

  await owner.getByTestId('topbar').getByRole('button', { name: 'Share', exact: true }).click();
  const share = owner.getByRole('dialog', { name: 'Share' });
  await expect(share).toBeVisible();
  await expect(share).toContainText('People with access');
  await expect(share).toContainText('Private page: only you have access.');
  await expect(share.getByPlaceholder('Add people by email or name')).toBeVisible();
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'en-share.png') });
  await owner.keyboard.press('Escape');

  await owner.goto(`/p/${crypto.randomUUID()}`);
  await expect(owner.getByTestId('page-not-found')).toContainText('Page not found.');
  await expect(owner.getByTestId('page-not-found')).toContainText('Back to Home');
  await noTurkishServerText(owner);
});

test('an English browser with no saved choice gets English sign-in errors and an English 403 toast', async () => {
  member = await open(browserRef, 'member', 'en-US');
  await member.goto('/login');
  expect(await lang(member)).toBe('en');
  await member.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(member.getByRole('alert')).toHaveText('Enter your email and password.');
  await member.getByLabel('Email').fill(MEMBER.email);
  await member.getByLabel('Password').fill('not-the-password');
  await member.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(member.getByRole('alert')).toHaveText('Incorrect email or password.');
  await noTurkishServerText(member);
  await member.getByLabel('Password').fill(MEMBER.password);
  await member.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(sidebar(member).getByRole('button', { name: 'Settings', exact: true })).toBeVisible({ timeout: 15_000 });

  // The owner shares the page with the member (full access); it shows under Shared.
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${sharedId}/share`, { principal: `u:${memberId}`, level: 'full' });
  await member.reload();
  const sharedRow = section(member, 'shared').locator(`[data-testid="page-row"][data-title="${SHARED_TITLE}"]`);
  await expect(sharedRow).toBeVisible();

  // Hold the member's tree as it is (the change log answers "nothing new"), then take edit away:
  // the member's rename reaches the server, which refuses with 403.
  await member.route('**/api/changes**', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { changes: unknown[]; more: boolean };
    await route.fulfill({ response: res, json: { ...body, changes: [], more: false } });
  });
  await apiIn(owner, 'PUT', `/api/pages/${sharedId}/share`, { principal: `u:${memberId}`, level: 'view' });
  await sharedRow.hover();
  await sharedRow.getByRole('button', { name: 'Delete, duplicate, rename, and more', exact: true }).click();
  await member.getByRole('menuitem', { name: 'Rename' }).click();
  const input = member.getByRole('textbox', { name: 'Rename' });
  await input.fill('Renamed');
  const refused = member.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/api/pages/${sharedId}`));
  await input.press('Enter');
  expect((await refused).status()).toBe(403);
  await expect(member.getByText('You don’t have permission to do this.')).toBeVisible();
  await noTurkishServerText(member);
  await member.unroute('**/api/changes**');
});

test('a refused language change rolls back to the browser language without a local copy; the error is in that language', async () => {
  await member.route('**/api/users/**', (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 400, json: { error: 'Geçersiz tercihler.', code: 'invalid_prefs' } })
      : route.fallback(),
  );
  await sidebar(member).getByRole('button', { name: 'Settings', exact: true }).click();
  await settingsDialog(member, 'Settings').getByRole('tab', { name: 'Preferences' }).click();
  await settingsDialog(member, 'Settings').getByLabel('Language', { exact: true }).selectOption({ label: 'Türkçe' });
  // Turkish for a moment, then back to English (the browser's) once the server refuses.
  await expect(member.getByText('Invalid preferences.')).toBeVisible();
  await expect(settingsDialog(member, 'Settings').getByLabel('Language', { exact: true })).toHaveValue('en');
  expect(await lang(member)).toBe('en');
  expect(await member.evaluate(() => localStorage.getItem('ern.lang'))).toBeNull();
  await member.unroute('**/api/users/**');
  await member.keyboard.press('Escape');
});

test('a used invite link answers in English on the join page', async () => {
  const { url } = await apiIn<{ url: string }>(owner, 'PUT', `/api/pages/${sharedId}/share`, { principal: GUEST.email, level: 'view' });
  const join = async (page: Page) => {
    await page.goto(new URL(url).pathname + new URL(url).hash);
    expect(await lang(page)).toBe('en');
    await page.getByLabel('Your name').fill(GUEST.name);
    await page.getByLabel('Password', { exact: true }).fill(GUEST.password);
    await page.getByLabel('Confirm password').fill(GUEST.password);
    await page.getByRole('button', { name: 'Join', exact: true }).click();
  };
  const guest = await open(browserRef, 'guest', 'en-GB');
  await join(guest);
  await expect(sidebar(guest)).toBeVisible({ timeout: 15_000 });
  await expect(sidebar(guest).getByRole('button', { name: 'Settings', exact: true })).toBeVisible();

  const late = await open(browserRef, 'late', 'en-US');
  await join(late);
  await expect(late.getByRole('alert')).toHaveText('This invite link has already been used.');
  await noTurkishServerText(late);
});

test('switching back to Türkçe applies at once', async () => {
  await sidebar(owner).getByRole('button', { name: 'Settings', exact: true }).click();
  await settingsDialog(owner, 'Settings').getByRole('tab', { name: 'Preferences' }).click();
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/users/') && r.ok());
  await settingsDialog(owner, 'Settings').getByLabel('Language', { exact: true }).selectOption({ label: 'Türkçe' });
  await expect(settingsDialog(owner, 'Ayarlar')).toBeVisible();
  await expect(sidebar(owner).getByRole('button', { name: 'Çöp kutusu', exact: true })).toBeVisible();
  expect(await lang(owner)).toBe('tr');
  await saved;
  await expect(owner.getByText('Tercih kaydedildi.')).toBeVisible();
  expect((await apiIn<{ user: { prefs: { lang?: string } } }>(owner, 'GET', '/auth/me')).user.prefs.lang).toBe('tr');
  await owner.keyboard.press('Escape');
});

test('no console errors and no unexpected error answers', async () => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
