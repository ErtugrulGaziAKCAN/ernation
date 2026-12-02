import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, row, sidebar, signInViaUi, titleBox } from './helpers';

// Plan 6 Task 13: shell findings of the Plan 5 smoke. The settings window works down to a 375 px
// window (its list becomes a strip above the section, rows and the People toolbar wrap); Home's
// "Yeni sayfa" makes one page however it is pressed again, and what is typed while it opens lands
// in its title; a sidebar page row opens its "⋯" menu on a right-click at the pointer and on
// Shift+F10 / the context-menu key; a page in the trash says so in a banner with "Geri yükle" and
// "Kalıcı olarak sil" (after a confirmation) for whoever may do them. createWatch fails the run on
// any console error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([
  /^(owner|member|admin) 401 GET \/auth\/me$/,
  // A page deleted for good is read back (its tab, the proof it is gone): missing on purpose.
  /^owner 404 GET \/api\/pages\/[0-9a-f-]{36}$/,
]);

// The workspace's owner by now (settings.spec.ts hands ownership to them; signup.spec.ts signs them in so).
const ADMIN = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let adminCtx: BrowserContext;
let owner: Page;
let member: Page;
let admin: Page;
let ts = '';
let memberId = '';

const settings = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
const settingsRow = (page: Page) => sidebar(page).getByRole('button', { name: /^Ayarlar(, .+)?$/ });
const banner = (page: Page) => page.getByTestId('trash-banner');

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}

/** True when `inner` lies wholly inside `outer` (CSS px, half a pixel of rounding). */
async function inside(inner: ReturnType<Page['locator']>, outer: ReturnType<Page['locator']>) {
  const a = (await inner.boundingBox())!;
  const b = (await outer.boundingBox())!;
  return a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.width <= b.x + b.width + 0.5 && a.y + a.height <= b.y + b.height + 0.5;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  adminCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  admin = await adminCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  watch(admin, 'admin');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  await signInViaUi(admin, ADMIN);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Cila Ekibi ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  await adminCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('settings at 375 px: the list is a strip above the section, the password hint keeps whole lines, the People toolbar fits', async () => {
  await admin.goto('/');
  await expect(sidebar(admin)).toBeVisible({ timeout: 15_000 });
  await settingsRow(admin).click();
  const win = settings(admin);
  await expect(win).toBeVisible();
  await admin.setViewportSize({ width: 375, height: 720 });
  try {
    // The window fits the screen; the list sits above the section, not beside it.
    const box = (await win.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    const nav = win.getByRole('tablist', { name: 'Ayarlar bölümleri' });
    const content = win.getByRole('tabpanel').first();
    const navBox = (await nav.boundingBox())!;
    const contentBox = (await content.boundingBox())!;
    expect(navBox.y + navBox.height).toBeLessThanOrEqual(contentBox.y + 0.5);
    expect(contentBox.width).toBeGreaterThan(300);
    // Every tab is reachable from the strip, and the arrows move along it.
    await win.getByRole('tab', { name: 'Hesabım' }).click();
    await expect(win.getByRole('tab', { name: 'Hesabım' })).toBeFocused();
    await admin.keyboard.press('ArrowRight');
    await expect(win.getByRole('tab', { name: 'Tercihler' })).toBeFocused();
    await expect(win.getByRole('tab', { name: 'Tercihler' })).toHaveAttribute('aria-selected', 'true');
    await win.getByRole('tab', { name: 'Hesabım' }).click();

    // Hesabım: the password hint is a line of words, not a word a line (Notion's narrow settings stack the row).
    const hint = win.locator('.settings-row-hint', { hasText: 'Şifreyle giriş için bir şifre belirleyin ya da değiştirin.' });
    await expect(hint).toBeVisible();
    const lines = await hint.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines).toBeLessThanOrEqual(2);
    // Nothing in the section runs out sideways.
    const panel = win.locator('.settings-content');
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    const button = win.getByRole('button', { name: 'Şifreyi değiştir' });
    expect(await inside(button, panel)).toBe(true);

    // Kişiler: the tabs, the search and "Üye ekle" are all on screen inside the section.
    await win.getByRole('tab', { name: 'Kişiler' }).click();
    const people = win.getByTestId('settings-people');
    await expect(people).toBeVisible();
    const search = people.getByRole('textbox', { name: 'Ad ya da e-posta ile arayın' });
    const add = people.getByRole('button', { name: 'Üye ekle' });
    await expect(search).toBeVisible();
    await expect(add).toBeVisible();
    expect(await inside(search, panel)).toBe(true);
    expect(await inside(add, panel)).toBe(true);
    expect((await search.boundingBox())!.width).toBeGreaterThanOrEqual(120);
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await search.fill('uye@');
    await expect(people.locator('[data-testid="person-row"]')).toHaveCount(1);
    await admin.keyboard.press('Escape');
    await expect(win).toHaveCount(0);
  } finally {
    await admin.setViewportSize({ width: 1280, height: 800 });
  }
});

test('Home "Yeni sayfa": one page however often it is pressed while it opens; keys typed meanwhile land in its title', async () => {
  await owner.goto('/');
  const home = owner.getByTestId('home-view');
  await expect(home).toBeVisible({ timeout: 15_000 });
  let posts = 0;
  const count = (r: { method(): string; url(): string }) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/pages') posts++;
  };
  owner.on('request', count);
  // The create is slow on purpose: the user keeps typing while it runs.
  const slow = async (route: Route) => {
    if (route.request().method() === 'POST') await new Promise((done) => setTimeout(done, 1200));
    await route.continue();
  };
  await owner.route('**/api/pages', slow);
  try {
    const button = home.getByRole('button', { name: 'Yeni sayfa' });
    await button.click();
    // A second press (Enter on the button, a double click) makes no second page.
    await owner.keyboard.press('Enter');
    await button.click({ force: true }).catch(() => undefined);
    // Keys a keyboard sends (Playwright types letters off the US layout as bare text input, which
    // a button never receives: the Turkish letters come once the title has the focus).
    await owner.keyboard.type('Erken not');
    await expect(titleBox(owner)).toBeFocused({ timeout: 10_000 });
    await expect(titleBox(owner)).toHaveText('Erken not');
    // The title is saved and the page is in the sidebar under that name.
    await expect(row(owner, 'Erken not')).toHaveCount(1, { timeout: 10_000 });
    await owner.keyboard.type(' ve sonrası');
    await expect(titleBox(owner)).toHaveText('Erken not ve sonrası');
    expect(posts).toBe(1);
  } finally {
    owner.off('request', count);
    await owner.unroute('**/api/pages', slow);
  }
});

test('a right-click on a sidebar page opens its "⋯" menu at the pointer; Shift+F10 and the context-menu key open it from the keyboard', async () => {
  await newPage('Sağ tık sayfası');
  await owner.goto('/');
  const target = row(owner, 'Sağ tık sayfası').locator('> .row');
  await expect(target).toBeVisible({ timeout: 15_000 });
  // On the title, once the row stands still (the sidebar may still be opening its sections).
  const offset = { x: 60, y: 10 };
  const before = owner.url();
  await target.click({ button: 'right', position: offset });
  const box = (await target.boundingBox())!;
  const at = { x: box.x + offset.x, y: box.y + offset.y };
  const menu = owner.getByRole('menu', { name: 'Sağ tık sayfası' });
  await expect(menu).toBeVisible();
  // At the pointer (Notion's context menu), not under the row's "⋯": its corner there, below it or,
  // near the window's bottom, above it.
  const menuBox = (await menu.boundingBox())!;
  expect(Math.abs(menuBox.x - at.x)).toBeLessThanOrEqual(12);
  const below = Math.abs(menuBox.y - at.y) <= 12;
  const above = Math.abs(menuBox.y + menuBox.height - at.y) <= 12;
  expect(below || above, `menu ${JSON.stringify(menuBox)} at ${JSON.stringify(at)}`).toBe(true);
  // The same items as "⋯", the first one focused.
  for (const item of ['Favorilere ekle', 'Bağlantıyı kopyala', 'Yeniden adlandır', 'Taşı', 'Sil', 'Yeni sekmede aç']) {
    await expect(menu.getByRole('menuitem', { name: item, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  // The page did not open (a right-click is not a click).
  expect(owner.url()).toBe(before);
  await owner.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(target).toBeFocused();

  // The keyboard: Shift+F10 and the context-menu key on the focused row.
  await owner.keyboard.press('Shift+F10');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(target).toBeFocused();
  await owner.keyboard.press('ContextMenu');
  await expect(menu).toBeVisible();
  // An item works from there: "Yeniden adlandır" opens the rename field.
  await menu.getByRole('menuitem', { name: 'Yeniden adlandır', exact: true }).click();
  const field = owner.getByRole('textbox', { name: 'Yeniden adlandır' });
  await expect(field).toBeVisible();
  await owner.keyboard.press('Escape');
});

test('a page in the trash shows "Bu sayfa çöp kutusunda." with Geri yükle and Kalıcı olarak sil (asked first); a reader without full access sees no buttons', async () => {
  const id = await newPage('Çöpteki sayfa');
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'edit' });
  await apiIn(owner, 'DELETE', `/api/pages/${id}`);

  // The member may edit it but not restore or delete it: the banner alone.
  await member.goto(`/p/${id}`);
  await expect(banner(member)).toBeVisible({ timeout: 15_000 });
  await expect(banner(member)).toContainText('Bu sayfa çöp kutusunda.');
  await expect(banner(member).getByRole('button')).toHaveCount(0);

  await owner.goto(`/p/${id}`);
  await expect(banner(owner)).toBeVisible({ timeout: 15_000 });
  await expect(banner(owner)).toContainText('Bu sayfa çöp kutusunda.');
  await expect(titleBox(owner)).toHaveAttribute('aria-readonly', 'true');
  const restored = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/pages/${id}/restore`));
  await banner(owner).getByRole('button', { name: 'Geri yükle' }).click();
  expect((await restored).status()).toBe(200);
  await expect(banner(owner)).toHaveCount(0);
  await expect(titleBox(owner)).toHaveAttribute('aria-readonly', 'false');
  await expect(row(owner, 'Çöpteki sayfa')).toHaveCount(1);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(owner.getByTestId('editor-body')).toHaveAttribute('contenteditable', 'true', { timeout: 15_000 });

  // In the trash again: "Kalıcı olarak sil" asks first; Vazgeç keeps it, confirming deletes it for good.
  await apiIn(owner, 'DELETE', `/api/pages/${id}`);
  await owner.reload();
  await expect(banner(owner)).toBeVisible({ timeout: 15_000 });
  await banner(owner).getByRole('button', { name: 'Kalıcı olarak sil' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Kalıcı olarak silinsin mi?' });
  await expect(confirm).toContainText('“Çöpteki sayfa” ve altındaki her şey kalıcı olarak silinecek. Bu işlem geri alınamaz.');
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(banner(owner)).toBeVisible();
  await banner(owner).getByRole('button', { name: 'Kalıcı olarak sil' }).click();
  const purged = owner.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/trash/${id}`));
  await confirm.getByRole('button', { name: 'Evet, kalıcı olarak sil' }).click();
  expect((await purged).status()).toBe(200);
  await expect(owner.locator('.toast').filter({ hasText: 'Sayfa kalıcı olarak silindi.' })).toBeVisible();
  await expect(owner.getByTestId('home-view')).toBeVisible();
  const trash = await apiIn<{ pages: { id: string }[] }>(owner, 'GET', '/api/trash');
  expect(trash.pages.map((p) => p.id)).not.toContain(id);
});
