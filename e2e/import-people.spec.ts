import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createWatch, joinViaUi, sidebar, signInViaUi, stateDir } from './helpers';

// Plan 8 Task 2: people of the Notion import. The owner sees the import's people without an account
// under Ayarlar › Kişiler › "Taşımadan gelen kişiler", invites one with "Davet et" (the email the
// entry waits for is prefilled) and the person who joins takes the entry over; a sign-up request
// that took one over says so, and rejecting it gives the entry back. Runs after signup.spec.ts,
// whose owner is İkinci Üye.
const OWNER = { email: 'uye2@ernation.test', name: 'İkinci Üye', password: 'e2e-sifre-uye-2' };

// Deliberate answers: a fresh context asks /auth/me signed out.
const { watch, errors, unexpected } = createWatch([/^(owner|stranger|joiner) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
const ids = { joined: crypto.randomUUID(), rejected: crypto.randomUUID() };

/** Two placeholders as `POST /api/import/users` makes them, written straight into the run's local D1. */
function seedPlaceholders() {
  const root = join(__dirname, '..');
  const row = (id: string, name: string, email: string) =>
    `('${id}', 'notion-${crypto.randomUUID()}@placeholder.invalid', '${name}', 'member', ${Date.now()}, ${Date.now()}, 1, 'notion:${crypto.randomUUID()}', '${email}')`;
  const sql = `INSERT INTO users (id, email, name, role, created_at, disabled_at, placeholder, source, claim_email) VALUES
    ${row(ids.joined, 'Taşınan Kişi', 'tasinan@ernation.test')}, ${row(ids.rejected, 'Reddedilen Kişi', 'reddedilen@ernation.test')}`;
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'), '--command', sql],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
}

const settings = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
async function openPeople(page: Page) {
  await page.keyboard.press('Escape');
  await sidebar(page).getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  await settings(page).getByRole('tab', { name: 'Kişiler', exact: true }).click();
  return settings(page);
}
const imported = (page: Page) => settings(page).getByTestId('imported-people');

async function newPage(browser: Browser, who: string) {
  const c = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const page = await c.newPage();
  watch(page, who);
  return { c, page };
}

test.beforeAll(async ({ browser }) => {
  seedPlaceholders();
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('"Davet et" invites an imported person with their email; joining takes the entry over', async ({ browser }) => {
  const win = await openPeople(owner);
  const section = imported(owner);
  await expect(section.getByRole('heading', { name: 'Taşımadan gelen kişiler' })).toBeVisible();
  const entry = section.locator(`[data-testid="imported-person"][data-id="${ids.joined}"]`);
  await expect(entry).toContainText('Taşınan Kişi');
  await expect(entry).toContainText('tasinan@ernation.test');
  // Not among the members while it has no account.
  await expect(win.locator('[data-testid="person-row"][data-email="tasinan@ernation.test"]')).toHaveCount(0);

  await entry.getByRole('button', { name: 'Davet et: Taşınan Kişi' }).click();
  const dialog = owner.getByRole('dialog', { name: 'Çalışma alanına davet et' });
  await expect(dialog.getByLabel('E-posta')).toHaveValue('tasinan@ernation.test');
  await dialog.getByRole('button', { name: 'Davet bağlantısı oluştur' }).click();
  const link = dialog.getByTestId('invite-link').getByRole('textbox');
  await expect(link).toHaveValue(/\/join#[A-Za-z0-9_-]{43}$/);
  const url = await link.inputValue();
  await owner.keyboard.press('Escape');

  const { c, page } = await newPage(browser, 'joiner');
  await page.goto('/login');
  await joinViaUi(page, url, { name: 'Yazdığı Ad', password: 'e2e-sifre-tasinan-1' });
  await c.close();

  await openPeople(owner);
  // The same person (the import's id and name) is now a member; the section no longer lists them.
  const member = settings(owner).locator('[data-testid="person-row"][data-email="tasinan@ernation.test"]');
  await expect(member).toContainText('Taşınan Kişi');
  await expect(member).toContainText('Üye');
  await expect(imported(owner).locator(`[data-testid="imported-person"][data-id="${ids.joined}"]`)).toHaveCount(0);
  await expect(imported(owner).locator(`[data-testid="imported-person"][data-id="${ids.rejected}"]`)).toBeVisible();
});

test('a sign-up that took over an imported person says so; rejecting it gives the entry back', async ({ browser }) => {
  const { c, page } = await newPage(browser, 'stranger');
  await page.goto('/signup');
  await page.getByLabel('Adınız').fill('Başkası');
  await page.getByLabel('E-posta').fill('Reddedilen@Ernation.test');
  await page.getByLabel('Şifre', { exact: true }).fill('e2e-sifre-reddedilen-1');
  await page.getByRole('button', { name: 'Hesap oluştur' }).click();
  await expect(page.getByRole('heading', { name: 'Onay bekleniyor' })).toBeVisible({ timeout: 20_000 });
  await c.close();

  const win = await openPeople(owner);
  await expect(imported(owner).locator(`[data-testid="imported-person"][data-id="${ids.rejected}"]`)).toHaveCount(0);
  await win.getByRole('tab', { name: /^Katılma istekleri/ }).click();
  const row = win.locator('[data-testid="signup-row"][data-email="reddedilen@ernation.test"]');
  await expect(row.getByTestId('signup-claimed')).toHaveText('Taşımadan gelen kişiyi üstlenir');
  await row.getByRole('button', { name: 'Reddet' }).click();
  const confirm = owner.getByRole('dialog', { name: 'İstek reddedilsin mi?' });
  await expect(confirm).toContainText('Notion’dan gelen kişi kaydı silinmez');
  await confirm.getByRole('button', { name: 'Reddet' }).click();
  await expect(row).toHaveCount(0);

  await win.getByRole('tab', { name: /^Üyeler/ }).click();
  await expect(imported(owner).locator(`[data-testid="imported-person"][data-id="${ids.rejected}"]`)).toContainText('reddedilen@ernation.test');
});
