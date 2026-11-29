import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Task 11: the web shell against `wrangler dev` with a fresh local D1
// (e2e/serve.mjs). One owner (bootstrapped with the run's throwaway
// BOOTSTRAP_SECRET) and one member, each in their own browser context.

const OWNER = { email: 'sahip@ernation.test', name: 'Sahip Kişi', password: 'e2e-sifre-sahip-1' };
const MEMBER = { email: 'uye@ernation.test', name: 'Üye Kişi', password: 'e2e-sifre-uye-1' };
const TREE_TITLE = 'İş Ağacı 🧪';
const SHOTS = process.env.SHOTS_DIR;

const secret = () => /BOOTSTRAP_SECRET=(.*)/.exec(readFileSync(join(__dirname, '.state', '.dev.vars'), 'utf8'))![1]!.trim();

/** A JSON API call from inside the page, so it carries the page's session cookie. */
async function apiIn<T>(page: Page, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  return page.evaluate(
    async ({ method, path, body, headers }) => {
      const res = await fetch(path, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
      return data;
    },
    { method, path, body, headers },
  );
}

const errors: string[] = [];
/** Every HTTP answer with status >= 400, as "<who> <status> <METHOD> <path>". */
const badResponses: string[] = [];
/** The only ones this run should cause: GET /auth/me while signed out, and the one wrong-password sign-in. */
const EXPECTED_BAD = [/^(owner|member) 401 GET \/auth\/me$/, /^owner 401 POST \/auth\/login$/];
const allowedUrls = new Set<string>();
function watchConsole(page: Page, who: string) {
  page.on('pageerror', (e) => errors.push(`${who} pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() < 400) return;
    const line = `${who} ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
    badResponses.push(line);
    if (EXPECTED_BAD.some((re) => re.test(line))) allowedUrls.add(r.url());
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // The browser logs a non-2xx fetch as "Failed to load resource" with that URL as the location;
    // only the expected answers above may do that.
    if (m.text().startsWith('Failed to load resource') && allowedUrls.has(m.location().url)) return;
    errors.push(`${who} console: ${m.text()} (${m.location().url})`);
  });
}

async function joinViaUi(page: Page, url: string, who: { name: string; password: string }) {
  await page.goto(new URL(url).pathname + new URL(url).hash);
  await page.getByLabel('Adınız').fill(who.name);
  await page.getByLabel('Şifre', { exact: true }).fill(who.password);
  await page.getByLabel('Şifre (tekrar)').fill(who.password);
  await page.getByRole('button', { name: 'Katıl' }).click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
}

const sidebar = (page: Page) => page.getByTestId('sidebar');
const TREES = '[data-testid="section-teamspaces"], [data-testid="section-shared"], [data-testid="section-private"]';
/** A page row in the page trees (not its copies under Son açılanlar or Favoriler). */
const row = (page: Page, title: string) => sidebar(page).locator(TREES).locator(`[data-testid="page-row"][data-title="${title}"]`);
/** Any row with that title anywhere in the sidebar. */
const anyRow = (page: Page, title: string) => sidebar(page).locator(`[data-testid="page-row"][data-title="${title}"]`);
const teamspaceRow = (page: Page, name: string) => sidebar(page).locator(`[data-testid="teamspace-row"][data-name="${name}"]`);
const section = (page: Page, key: string) => sidebar(page).getByTestId(`section-${key}`);
const titleBox = (page: Page) => page.getByTestId('page-title');

async function hoverClick(target: Locator, label: string) {
  await target.hover();
  await target.getByRole('button', { name: label, exact: true }).click();
}

/** Types a title into a freshly created page and waits until the sidebar shows it (saved). */
async function typeTitle(page: Page, title: string) {
  await expect(titleBox(page)).toBeFocused();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/pages/') && r.ok());
  await page.keyboard.insertText(title);
  await saved;
  await expect(row(page, title).first()).toBeVisible();
}

const pageIdOf = (page: Page) => /\/p\/([0-9a-f-]{36})/.exec(page.url())![1]!;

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
  await expect(section(owner, 'private').locator('[data-testid="page-row"][data-title="Gizli not"]')).toBeVisible();

  // The member sees the teamspace pages but not the private one, and its address says "not found".
  await member.goto('/');
  await expect(row(member, TREE_TITLE)).toBeVisible();
  await expect(anyRow(member, 'Gizli not')).toHaveCount(0);
  await member.goto(`/p/${privateId}`);
  await expect(member.getByTestId('page-not-found')).toContainText('Sayfa bulunamadı.');
  await member.goto('/');
  await expect(row(member, TREE_TITLE)).toBeVisible();

  // A new teamspace page shows up for the member within 3 s (changes polled every 2 s).
  await hoverClick(teamspaceRow(owner, 'Genel').locator('> .row'), 'Sayfa ekle');
  await typeTitle(owner, 'Canlı sayfa');
  await expect(row(member, 'Canlı sayfa')).toBeVisible({ timeout: 3_000 });
});

test('dragging a page from Private into the teamspace shares it with the member', async () => {
  const moved = owner.waitForResponse((r) => r.url().includes('/move') && r.ok());
  await row(owner, 'Gizli not').locator('> .row').dragTo(teamspaceRow(owner, 'Genel').locator('> .row'));
  await moved;
  await expect(teamspaceRow(owner, 'Genel').locator('[data-testid="page-row"][data-title="Gizli not"]')).toBeVisible();
  await expect(row(member, 'Gizli not')).toBeVisible({ timeout: 5_000 });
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
  const pick = async (label: string) => {
    await sidebar(owner).getByRole('button', { name: 'Çalışma alanı menüsü' }).click();
    await owner.getByRole('menuitemradio', { name: label }).click();
    await owner.keyboard.press('Escape');
  };
  await owner.emulateMedia({ colorScheme: 'light' });
  await pick('Açık');
  expect(await bg()).toEqual(['rgb(255, 255, 255)', 'rgb(249, 248, 247)']);
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'light.png') });
  await pick('Koyu');
  expect(await bg()).toEqual(['rgb(25, 25, 25)', 'rgb(32, 32, 32)']);
  if (SHOTS) await owner.screenshot({ path: join(SHOTS, 'dark.png') });
  await pick('Sistem');
  expect((await bg())[0]).toBe('rgb(255, 255, 255)');
  await owner.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await bg())[0]).toBe('rgb(25, 25, 25)');
  await owner.emulateMedia({ colorScheme: 'light' });

  expect(errors).toEqual([]);
  const unexpected = badResponses.filter((line) => !EXPECTED_BAD.some((re) => re.test(line)));
  expect(unexpected).toEqual([]);
  expect(badResponses.filter((line) => line.endsWith('POST /auth/login'))).toHaveLength(1);
});
