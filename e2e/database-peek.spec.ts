import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { seedViewsDb } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 9: a row opens over its view as the view says (`open_in`): the side peek (half the
// window, at least 480 px) or the center one, with `?peek=<row>` in the address (Back closes it); its
// previous and next row (⌘⇧K / ⌘⇧J on a Mac, Ctrl+Shift or Alt alone elsewhere, F28, P5-R83 M5); Escape in a
// menu inside it closes the menu first (F20). The row page layout (pinned, hidden when empty, a
// relation as a table, masked per reader, F19); the database settings menu: lock, sub-items and
// "Alanları düzenle" with two editors at once (F17). createWatch fails the run on any console
// error, Content-Security-Policy violation or unexpected ≥ 400 answer.

// Two editors moving properties at once: one schema edit is built on the schema the other just
// changed and is refused (409 schema_conflict), then built again (F17).
const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^(owner|member) 409 PATCH \/api\/databases\/[0-9a-f-]{36}\/schema$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let memberId = '';
let db = '';
let projects = '';
let viewId = '';
let props: Record<string, string> = {};
/** Row ids by title: the Görev rows and the three Projeler rows. */
let ids: Record<string, string> = {};

const table = (page: Page) => page.getByTestId('db-table');
const rowTitled = (page: Page, title: string) =>
  table(page).locator('tbody tr[data-row]').filter({ has: page.locator(`th[data-property="title"] [data-testid="db-cell-value"]`, { hasText: new RegExp(`^${title}$`) }) });
const peek = (page: Page) => page.getByTestId('peek');
const peekParam = (page: Page) => new URL(page.url()).searchParams.get('peek');
const layoutSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/layout` && r.ok());
const schemaSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/schema` && r.ok());
const patchView = (patch: Record<string, unknown>) => apiIn(owner, 'PATCH', `/api/databases/${db}/views`, { ops: [{ op: 'update', id: viewId, patch }] });
const setLayout = (layout: unknown) => apiIn(owner, 'PATCH', `/api/databases/${db}/layout`, { layout });
const schemaNames = async () =>
  (await apiIn<{ database: { schema: { properties: { name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`)).database.schema.properties.map((p) => p.name);

async function openDb(page: Page) {
  await page.goto(`/p/${db}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(rowTitled(page, 'Görev 1')).toBeVisible({ timeout: 15_000 });
}
/** "Aç" on a row of the table: the row opens as the view says. */
async function openRow(page: Page, title: string) {
  const tr = rowTitled(page, title);
  await tr.hover();
  await tr.getByTestId('db-open-row').click();
}
/** The row page of `title`, in full. */
async function rowPage(page: Page, title: string) {
  await page.goto(`/p/${ids[title]}`);
  await expect(page.getByTestId('page-title')).toHaveText(title, { timeout: 15_000 });
}
/** The view bar's "⋯ › Veritabanı ayarları" menu. */
async function settingsMenu(page: Page): Promise<Locator> {
  await page.getByTestId('db-view-settings').click();
  await page.getByRole('menuitem', { name: 'Veritabanı ayarları' }).click();
  const menu = page.getByRole('menu', { name: 'Veritabanı ayarları' });
  await expect(menu).toBeVisible();
  return menu;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Önizleme Ekibi', access: 'open' })).teamspace.id;
  ({ id: db, projects } = await seedViewsDb(owner, ts));
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  // Projeler is the member's through their own grant only: the grants it copied from the open
  // teamspace (everyone, its members) leave, so a row closed to them is closed.
  const ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${projects}/share`, { principal: `u:${memberId}`, level: 'view' });
  const grants = (await apiIn<{ grants: { principal: string }[] }>(owner, 'GET', `/api/pages/${projects}/share`)).grants;
  for (const g of grants) {
    if (g.principal !== `u:${ownerId}` && g.principal !== `u:${memberId}` && !g.principal.startsWith('to:')) {
      await apiIn(owner, 'DELETE', `/api/pages/${projects}/share/${encodeURIComponent(g.principal)}`);
    }
  }
  const info = await apiIn<{ database: { views: { id: string }[]; schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`);
  viewId = info.database.views[0]!.id;
  props = Object.fromEntries(info.database.schema.properties.map((p) => [p.name, p.id]));
  for (const [dbId, size] of [[db, 100], [projects, 10]] as const) {
    const q = await apiIn<{ rows: { id: string; title: string }[] }>(owner, 'POST', `/api/databases/${dbId}/query`, { page_size: size });
    for (const r of q.rows) ids[r.title] = r.id;
  }
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('a click on a row title opens the side peek with ?peek=; Back closes it', async () => {
  await openDb(owner);
  await openRow(owner, 'Görev 1');
  await expect.poll(() => peekParam(owner)).toBe(ids['Görev 1']);
  const pk = peek(owner);
  await expect(pk).toHaveAttribute('data-mode', 'side');
  await expect(pk.getByTestId('page-title')).toHaveText('Görev 1');
  await expect(pk.getByTestId('row-properties')).toBeVisible();
  // Half of the 1280 px window (at least 480 px).
  const box = (await pk.boundingBox())!;
  expect(Math.abs(box.width - 640)).toBeLessThanOrEqual(2);
  // The database stays under it.
  await expect(owner.getByTestId('database-view')).toBeVisible();
  await owner.goBack();
  await expect(pk).toHaveCount(0);
  expect(peekParam(owner)).toBeNull();
  await expect(owner.getByTestId('database-view')).toBeVisible();
});

test('the next/previous shortcut moves between rows', async () => {
  await openDb(owner);
  await openRow(owner, 'Görev 1');
  const title = peek(owner).getByTestId('page-title');
  await expect(title).toHaveText('Görev 1');
  const mac = process.platform === 'darwin';
  /** Presses the peek's chord for J or K: ⌘⇧ on a Mac; elsewhere Ctrl+Shift when the page gets it, else Alt alone (F28, P5-R83 M5). */
  const press = async (letter: 'J' | 'K') => {
    if (mac) return owner.keyboard.press(`Meta+Shift+${letter}`);
    await owner.evaluate(() => {
      const w = window as unknown as { ctrlShift?: number; ctrlShiftWatch?: boolean };
      w.ctrlShift = 0;
      if (!w.ctrlShiftWatch) {
        w.ctrlShiftWatch = true;
        window.addEventListener('keydown', (e) => void (e.ctrlKey && e.shiftKey && /^Key[JK]$/.test(e.code) && (w.ctrlShift! += 1)), true);
      }
    });
    await owner.keyboard.press(`Control+Shift+${letter}`);
    const reached = await owner.evaluate(() => ((window as unknown as { ctrlShift: number }).ctrlShift ?? 0) > 0);
    test.info().annotations.push({ type: 'ctrl-shift-reaches-page', description: String(reached) });
    if (!reached) await owner.keyboard.press(`Alt+${letter}`);
  };
  await press('J');
  await expect(title).toHaveText('Görev 2');
  expect(peekParam(owner)).toBe(ids['Görev 2']);
  await press('J');
  await expect(title).toHaveText('Görev 3');
  await press('K');
  await expect(title).toHaveText('Görev 2');
  // The buttons say the same.
  await peek(owner).getByTestId('peek-prev').click();
  await expect(title).toHaveText('Görev 1');
  await expect(peek(owner).getByTestId('peek-prev')).toBeDisabled();
  // The disabled arrow hands focus to the panel, not the page (review m9).
  await expect(peek(owner)).toBeFocused();
  // Another row opened while the peek is open replaces it (review m2): Back below still closes the peek.
  await rowTitled(owner, 'Görev 4').locator('th[data-property="title"] [data-testid="db-cell-value"]').focus();
  await owner.keyboard.press('Space');
  await expect(title).toHaveText('Görev 4');
  // Moving replaced the address: one Back closes the peek.
  await owner.goBack();
  await expect(peek(owner)).toHaveCount(0);

  // At the end of the loaded rows (100 a page), the next page loads first.
  await owner.goto(`/p/${db}?v=${viewId}&peek=${ids['Görev 100']}`);
  await expect(title).toHaveText('Görev 100', { timeout: 15_000 });
  await expect(peek(owner).getByTestId('peek-next')).toBeEnabled();
  await peek(owner).getByTestId('peek-next').click();
  await expect(title).toHaveText('Görev 101');
});

test('Esc in an open cell menu closes the menu, not the peek', async () => {
  await openDb(owner);
  await openRow(owner, 'Görev 1');
  const pk = peek(owner);
  await pk.getByTestId('row-properties').locator(`[data-property="${props['Durum']}"]`).getByTestId('db-cell-value').click();
  const picker = owner.getByRole('listbox', { name: 'Durum' });
  await expect(picker).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(pk).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(pk).toHaveCount(0);
  expect(peekParam(owner)).toBeNull();
});

test('open_in center opens the dialog; full opens the row page', async () => {
  await patchView({ open_in: 'center' });
  await openDb(owner);
  await openRow(owner, 'Görev 3');
  const pk = peek(owner);
  await expect(pk).toHaveAttribute('data-mode', 'center');
  await expect(pk).toHaveAttribute('aria-modal', 'true');
  await expect(pk.getByTestId('page-title')).toHaveText('Görev 3');
  const box = (await pk.boundingBox())!;
  expect(Math.abs(box.width - 970)).toBeLessThanOrEqual(2);
  expect(Math.abs(box.y - 48)).toBeLessThanOrEqual(2);
  await pk.getByTestId('peek-close').click();
  await expect(pk).toHaveCount(0);
  expect(peekParam(owner)).toBeNull();

  await patchView({ open_in: 'full' });
  await openDb(owner);
  await openRow(owner, 'Görev 3');
  await expect.poll(() => new URL(owner.url()).pathname).toBe(`/p/${ids['Görev 3']}`);
  await expect(owner.getByTestId('page-title')).toHaveText('Görev 3');
  await expect(peek(owner)).toHaveCount(0);
  await patchView({ open_in: 'side' });
});

test('the layout editor pins Durum to the header and hides empty Metin; every row page follows', async () => {
  // Görev 2's Metin is emptied; Görev 1 keeps its text.
  await apiIn(owner, 'PATCH', `/api/pages/${ids['Görev 2']}/properties`, { values: { [props['Metin']!]: null } });
  await openDb(owner);
  await (await settingsMenu(owner)).getByRole('menuitem', { name: 'Sayfa düzeni' }).click();
  const editor = owner.getByTestId('row-layout-editor');
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('Bu düzen veritabanındaki bütün sayfalarda geçerli.');
  let saved = layoutSaved(owner);
  await editor.locator(`[data-testid="layout-row"][data-property="${props['Durum']}"]`).getByTestId('layout-pin').click();
  await saved;
  saved = layoutSaved(owner);
  await editor.locator(`[data-testid="layout-row"][data-property="${props['Metin']}"]`).getByTestId('layout-visibility').selectOption('hide_empty');
  await saved;
  await owner.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);

  await rowPage(owner, 'Görev 2');
  await expect(owner.getByTestId('row-pinned').locator(`.row-pinned-prop[data-property="${props['Durum']}"]`)).toBeVisible();
  await expect(owner.getByTestId('row-properties').locator(`[data-property="${props['Durum']}"]`)).toHaveCount(0);
  await expect(owner.getByTestId('row-properties').locator(`[data-property="${props['Metin']}"]`)).toHaveCount(0);
  await expect(owner.getByTestId('row-more')).toHaveText('1 alan daha');
  await owner.getByTestId('row-more').click();
  await expect(owner.getByTestId('row-hidden').locator(`.row-prop[data-property="${props['Metin']}"]`)).toBeVisible();
  // A row whose Metin holds text shows it; the header is the same.
  await rowPage(owner, 'Görev 1');
  await expect(owner.getByTestId('row-pinned').locator(`.row-pinned-prop[data-property="${props['Durum']}"]`)).toBeVisible();
  await expect(owner.getByTestId('row-properties').locator(`.row-prop[data-property="${props['Metin']}"]`)).toBeVisible();
  await expect(owner.getByTestId('row-more')).toHaveCount(0);
  // The member's row pages follow it too.
  await rowPage(member, 'Görev 2');
  await expect(member.getByTestId('row-pinned').locator(`.row-pinned-prop[data-property="${props['Durum']}"]`)).toBeVisible();
  await expect(member.getByTestId('row-more')).toHaveText('1 alan daha');
  await setLayout({});
});

test('a relation shown as a table lists the related Projeler rows and hides the one the member cannot see', async () => {
  const projectIds = ['Web sitesi', 'Mobil uygulama', 'Pazarlama'].map((t) => ids[t]!);
  await apiIn(owner, 'PATCH', `/api/pages/${ids['Görev 1']}/properties`, { values: { [props['Proje']!]: projectIds } });
  await apiIn(owner, 'PUT', `/api/pages/${ids['Pazarlama']}/share`, { principal: `u:${memberId}`, level: 'none' });
  await setLayout({ relations: { [props['Proje']!]: 'table' } });

  await rowPage(owner, 'Görev 1');
  const ownTable = owner.getByTestId('relation-table');
  await expect(ownTable.locator('tbody tr')).toHaveCount(3);
  await expect(owner.getByTestId('relation-hidden')).toHaveCount(0);

  await rowPage(member, 'Görev 1');
  const view = member.getByTestId('relation-view');
  await expect(view.getByTestId('relation-table').locator('tbody tr')).toHaveCount(2);
  await expect(view.getByTestId('relation-table')).toContainText('Web sitesi');
  await expect(view.getByTestId('relation-table')).toContainText('Mobil uygulama');
  await expect(view.getByTestId('relation-hidden')).toHaveText('Erişiminiz olmayan 1 sayfa');
  await expect(view).not.toContainText('Pazarlama');
});

test('a member who sees a related row but not its database still sees the relation table row', async () => {
  // Projeler closes to the member; its "Web sitesi" row stays shared with them alone.
  await apiIn(owner, 'DELETE', `/api/pages/${projects}/share/u:${memberId}`);
  await apiIn(owner, 'PUT', `/api/pages/${ids['Web sitesi']}/share`, { principal: `u:${memberId}`, level: 'view' });
  const read = member.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${projects}/rows/read`);
  await rowPage(member, 'Görev 1');
  expect((await read).ok()).toBe(true);
  const view = member.getByTestId('relation-view');
  await expect(view.getByTestId('relation-table').locator('tbody tr')).toHaveCount(1);
  await expect(view.getByTestId('relation-table')).toContainText('Web sitesi');
  await expect(view.getByTestId('relation-hidden')).toHaveText('Erişiminiz olmayan 2 sayfa');
  // No way to pick: they cannot search that database.
  await expect(view.getByTestId('relation-add')).toHaveCount(0);
  await setLayout({});
});

test('lock the database: view and property controls disappear for the owner too, cells stay editable; unlock', async () => {
  await openDb(owner);
  await expect(owner.getByTestId('db-add-property')).toBeVisible();
  await (await settingsMenu(owner)).getByRole('menuitem', { name: 'Veritabanını kilitle' }).click();
  const banner = owner.getByTestId('lock-banner');
  await expect(banner).toContainText('Bu veritabanı kilitli. Görünümler ve alanlar değiştirilemez; satırlar düzenlenebilir.');
  await expect(owner.getByTestId('db-add-property')).toHaveCount(0);
  await expect(owner.getByTestId('db-add-view')).toHaveCount(0);
  await owner.getByTestId('db-view-settings').click();
  await expect(owner.getByRole('menuitem', { name: 'Düzen' })).toHaveCount(0);
  await expect(owner.getByRole('menuitem', { name: 'Veritabanı ayarları' })).toBeVisible();
  await owner.keyboard.press('Escape');
  // A cell still edits.
  await rowTitled(owner, 'Görev 5').locator(`[data-property="${props['Durum']}"] [data-testid="db-cell-value"]`).click();
  await expect(owner.getByRole('listbox', { name: 'Durum' })).toBeVisible();
  await owner.keyboard.press('Escape');
  // The settings menu keeps "Alanları düzenle" off while locked.
  const menu = await settingsMenu(owner);
  await expect(menu.getByRole('menuitem', { name: 'Alanları düzenle' })).toBeDisabled();
  await menu.getByRole('menuitem', { name: 'Veritabanı kilidini aç' }).click();
  await expect(banner).toHaveCount(0);
  await expect(owner.getByTestId('db-add-property')).toBeVisible();
  // The member (edit_content) gets no lock control.
  await openDb(member);
  const memberMenu = await settingsMenu(member);
  await expect(memberMenu.getByRole('menuitem', { name: 'Veritabanını kilitle' })).toBeDisabled();
  await member.keyboard.press('Escape');
});

test('an edit member gets no lock: disabled in the settings menu, absent from the topbar "⋯"; the owner has both (P5-R71)', async () => {
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit' });
  await openDb(member);
  const menu = await settingsMenu(member);
  await expect(menu.getByRole('menuitem', { name: 'Veritabanını kilitle' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: 'Alanları düzenle' })).toBeEnabled();
  await member.keyboard.press('Escape');
  await member.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await expect(member.getByRole('menuitemcheckbox', { name: 'Tam genişlik' })).toBeVisible();
  await expect(member.getByRole('menuitem', { name: /kilitle/ })).toHaveCount(0);
  await member.keyboard.press('Escape');
  await openDb(owner);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await expect(owner.getByRole('menuitem', { name: 'Veritabanını kilitle' })).toBeVisible();
  await owner.keyboard.press('Escape');
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
});

test('sub-items on from the settings menu', async () => {
  await openDb(owner);
  const saved = schemaSaved(owner);
  await (await settingsMenu(owner)).getByRole('menuitemcheckbox', { name: 'Alt öğeler' }).click();
  await saved;
  await expect.poll(async () => (await schemaNames()).includes('Üst öğe')).toBe(true);
  await expect(table(owner).getByRole('columnheader', { name: /Üst öğe/ })).toBeVisible();
  const menu = await settingsMenu(owner);
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Alt öğeler' })).toHaveAttribute('aria-checked', 'true');
  const off = schemaSaved(owner);
  await menu.getByRole('menuitemcheckbox', { name: 'Alt öğeler' }).click();
  await off;
});

test('two owners move properties in Alanları düzenle at once: both moves kept', async () => {
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'full' });
  const before = await schemaNames();
  const at = (n: string) => before.indexOf(n);
  // Sayı goes one up (before Etiketler), Metin one down (after Sorumlu).
  expect(at('Etiketler') + 1).toBe(at('Sayı'));
  expect(at('Metin') + 1).toBe(at('Sorumlu'));
  for (const page of [owner, member]) {
    await openDb(page);
    await (await settingsMenu(page)).getByRole('menuitem', { name: 'Alanları düzenle' }).click();
    await expect(page.getByTestId('db-fields')).toBeVisible();
  }
  const handle = (page: Page, name: string) => page.getByTestId('db-fields').locator(`[data-property="${props[name]}"]`).getByTestId('db-fields-handle');
  await handle(owner, 'Sayı').focus();
  await handle(member, 'Metin').focus();
  const saves = [schemaSaved(owner), schemaSaved(member)];
  await Promise.all([owner.keyboard.press('ControlOrMeta+Shift+ArrowUp'), member.keyboard.press('ControlOrMeta+Shift+ArrowDown')]);
  await Promise.all(saves);
  await expect.poll(schemaNames).toEqual(
    (() => {
      const want = before.filter((n) => n !== 'Sayı' && n !== 'Metin');
      want.splice(want.indexOf('Etiketler'), 0, 'Sayı');
      want.splice(want.indexOf('Sorumlu') + 1, 0, 'Metin');
      return want;
    })(),
  );
  // Both panels show the order both moves made.
  for (const page of [owner, member]) {
    await expect(page.getByTestId('db-fields').getByTestId('db-fields-row').nth(at('Etiketler'))).toHaveAttribute('data-property', props['Sayı']!);
  }
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
});

test('the peek’s "⋯" duplicates the row (the copy opens in the peek) and deletes it (the peek closes, "Geri al" brings it back) (P5-R83 I3)', async () => {
  await openDb(owner);
  await openRow(owner, 'Görev 5');
  await expect.poll(() => peekParam(owner)).toBe(ids['Görev 5']);
  const pk = peek(owner);
  await pk.getByTestId('peek-more').click();
  const menu = owner.getByRole('menu', { name: 'Diğer' });
  await expect(menu.getByRole('menuitem', { name: 'Çoğalt' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Sil' })).toBeVisible();
  const copied = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${ids['Görev 5']}/duplicate` && r.status() === 201);
  await menu.getByRole('menuitem', { name: 'Çoğalt' }).click();
  const copy = ((await (await copied).json()) as { page: { id: string } }).page.id;
  await expect.poll(() => peekParam(owner)).toBe(copy);
  await expect(pk.getByTestId('page-title')).toHaveText('Görev 5');
  // The copy is in the table, right after the row.
  await expect(rowTitled(owner, 'Görev 5')).toHaveCount(2, { timeout: 10_000 });
  // "Sil" on the copy: the peek closes and the row leaves the table at once.
  await pk.getByTestId('peek-more').click();
  const trashed = owner.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/pages/${copy}` && r.ok());
  await owner.getByRole('menu', { name: 'Diğer' }).getByRole('menuitem', { name: 'Sil' }).click();
  await trashed;
  await expect(pk).toHaveCount(0);
  await expect(rowTitled(owner, 'Görev 5')).toHaveCount(1);
  await owner.getByRole('button', { name: 'Geri al' }).click();
  await expect(rowTitled(owner, 'Görev 5')).toHaveCount(2, { timeout: 10_000 });
  await apiIn(owner, 'DELETE', `/api/pages/${copy}`);
  await expect(rowTitled(owner, 'Görev 5')).toHaveCount(1, { timeout: 10_000 });
});

test('the table’s row handle, Shift+F10 and the "⋯" beside "Aç" open the row menu (P5-R83 I3, re-review N5)', async () => {
  await openDb(owner);
  const tr = rowTitled(owner, 'Görev 6');
  await tr.hover();
  await tr.getByTestId('db-row-handle').click();
  const menu = owner.getByRole('menu', { name: 'Görev 6: satır işlemleri' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Çoğalt', 'Sil']);
  await owner.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  // From the keyboard: Shift+F10 on the row's "Aç".
  await tr.getByTestId('db-open-row').focus();
  await owner.keyboard.press('Shift+F10');
  await expect(menu).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  // And with Tab: "⋯" right after "Aç", named, opened by Enter and by Space (re-review N5).
  await tr.getByTestId('db-open-row').focus();
  await owner.keyboard.press('Tab');
  const more = tr.getByTestId('db-row-menu');
  await expect(more).toBeFocused();
  await expect(more).toHaveAccessibleName('Görev 6: satır işlemleri');
  await expect(more).toBeVisible();
  await owner.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await owner.keyboard.press('Space');
  await expect(menu).toBeVisible();
  await owner.keyboard.press('Escape');
});
