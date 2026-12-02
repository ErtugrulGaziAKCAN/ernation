import { expect, test, type BrowserContext, type Locator, type Page, type Request } from '@playwright/test';
import { seedViewsDb } from './database-fixtures';
import { pngBytes } from './fixtures/media';
import { apiIn, createWatch, MEMBER, OWNER, seedLargeDatabase, signInViaUi, uploadIn, networkQuiet } from './helpers';

// Plan 5 Task 12: the gallery view. A new "Galeri" view shows the page content preview and the
// title only; the preview follows "Kart önizlemesi" (cover, files, fit image); card sizes give
// their columns; shown properties and the page name; dragging a card reorders the database (the
// table shows the same order), refused in a sorted view, and across group sections changes the
// grouped property; "Büyük tablo" (3,000 rows) as a gallery keeps at most 15 rows of cards in the
// DOM (F4); the content previews of a window cost one previews request (F12); a member with
// `view` sees cards but cannot drag. createWatch fails the run on any console error,
// Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let big = '';
let db = '';
let tableView = '';
let galleryView = '';
let props: Record<string, string> = {};
/** Row ids of Görevler by title. */
const ids: Record<string, string> = {};
let coverFile = '';
let photo = '';

const gallery = (page: Page) => page.getByTestId('gallery');
const cards = (page: Page) => gallery(page).getByTestId('gallery-card');
const card = (page: Page, title: string) => gallery(page).locator(`[data-card="${ids[title]}"]`);
const isMove = (dbId: string) => (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${dbId}/rows/move`;
const isPreviews = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/pages/previews';
const viewsSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const patchView = (dbId: string, id: string, patch: Record<string, unknown>) => apiIn(owner, 'PATCH', `/api/databases/${dbId}/views`, { ops: [{ op: 'update', id, patch }] });
const addView = async (dbId: string, view: Record<string, unknown>) =>
  (await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${dbId}/views`, { ops: [{ op: 'add', view }] })).views.at(-1)!.id;

async function openView(page: Page, dbId: string, view: string) {
  await page.goto(`/p/${dbId}?v=${encodeURIComponent(view)}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(cards(page).first()).toBeVisible({ timeout: 15_000 });
}
/** Picks `name` (a radio or a checkbox) in the view's "⋯ › Düzen" menu, opening it when it is closed. */
async function layoutItem(page: Page, role: 'menuitemradio' | 'menuitemcheckbox', name: string) {
  const menu = page.getByRole('menu', { name: 'Düzen' });
  if (!(await menu.isVisible())) {
    await page.getByTestId('db-view-settings').click();
    await page.getByRole('menuitem', { name: /^Düzen/ }).click();
  }
  const saved = viewsSaved(page);
  await menu.getByRole(role, { name, exact: true }).click();
  await saved;
}
/** Drags `from` onto `to`'s left or right part, the pointer moving in steps. */
async function dragCard(page: Page, from: Locator, to: Locator, side: 'left' | 'right') {
  const a = (await from.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 20, a.y + a.height / 2 + 10, { steps: 5 });
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + (side === 'left' ? b.width * 0.2 : b.width * 0.8), b.y + b.height / 2, { steps: 12 });
  await page.mouse.up();
}
/** Görevler's rows in database order (its ungrouped, unsorted table view), all of them. */
async function dbOrder(): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { rows: { id: string }[]; next_cursor: string | null } = await apiIn(owner, 'POST', `/api/databases/${db}/query`, { view_id: tableView, page_size: 100, ...(cursor ? { cursor } : {}) });
    out.push(...page.rows.map((r) => r.id));
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}
const scrollTo = (page: Page, y: number) => page.getByTestId('page-view').evaluate((el, v) => (el.scrollTop = v), y);
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestIdleCallback(() => done(), { timeout: 2000 })));

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  // A closed teamspace: the member reaches only what is shared with them (Görevler, to view).
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Galeri Ekibi', access: 'closed' })).teamspace.id;
  big = await seedLargeDatabase(owner, { kind: 'teamspace', id: ts }, 3000);
  db = (await seedViewsDb(owner, ts)).id;
  await apiIn(owner, 'PATCH', `/api/databases/${db}/schema`, { ops: [{ op: 'add', property: { name: 'Dosyalar', type: 'files' } }] });
  const info = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] }; views: { id: string }[] } }>(owner, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(info.database.schema.properties.map((p) => [p.name, p.id]));
  tableView = info.database.views[0]!.id;
  let cursor: string | null = null;
  do {
    const page: { rows: { id: string; title: string }[]; next_cursor: string | null } = await apiIn(owner, 'POST', `/api/databases/${db}/query`, { page_size: 100, ...(cursor ? { cursor } : {}) });
    for (const r of page.rows) ids[r.title] = r.id;
    cursor = page.next_cursor;
  } while (cursor);
  // Görev 1 has a body; Görev 2 a colour cover, Görev 3 an uploaded image cover; Görev 4 a PDF and a photo in Dosyalar.
  await apiIn(owner, 'PUT', `/api/pages/${ids['Görev 1']}/content`, { mode: 'replace', markdown: '## Plan\n\nİlk içerik satırı.' });
  await apiIn(owner, 'PATCH', `/api/pages/${ids['Görev 2']}`, { cover: 'color:blue' });
  coverFile = await uploadIn(owner, ids['Görev 3']!, 'kapak.png', 'image/png', pngBytes(64, 32, [40, 120, 200]));
  await apiIn(owner, 'PATCH', `/api/pages/${ids['Görev 3']}`, { cover: `file:${coverFile.slice('/api/files/'.length)}` });
  photo = await uploadIn(owner, ids['Görev 4']!, 'foto.png', 'image/png', pngBytes(40, 80, [200, 80, 40]));
  await apiIn(owner, 'PATCH', `/api/pages/${ids['Görev 4']}/properties`, {
    values: { [props.Dosyalar!]: [{ name: 'taslak.pdf', url: 'https://ornek.test/taslak.pdf' }, { name: 'foto.png', url: photo }] },
  });
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('add a Galeri view: cards show the page content preview and the title only', async () => {
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-add-view').click();
  const add = owner.getByRole('dialog', { name: 'Görünüm ekle' });
  const saved = viewsSaved(owner);
  await add.locator('[data-testid="db-add-view-type"][data-type="gallery"]').click();
  await saved;
  await expect(cards(owner).first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => new URL(owner.url()).searchParams.get('v')).not.toBeNull();
  galleryView = new URL(owner.url()).searchParams.get('v')!;
  const first = card(owner, 'Görev 1');
  await expect(first.getByTestId('gallery-card-title')).toHaveText('Görev 1');
  await expect(first.getByTestId('gallery-preview')).toHaveAttribute('data-kind', 'content');
  await expect(first.getByTestId('gallery-content')).toContainText('İlk içerik satırı.');
  await expect(first.getByTestId('gallery-content')).toContainText('Plan');
  // Only the title: a new gallery hides every other property (Notion).
  await expect(gallery(owner).getByTestId('gallery-card-prop')).toHaveCount(0);
  // Cards are links to the row's page, inside list items.
  await expect(first).toHaveAttribute('href', `/p/${ids['Görev 1']}`);
  await expect(first.locator('xpath=..')).toHaveAttribute('role', 'listitem');
  await expect(gallery(owner).getByRole('list').first()).toBeVisible();
});

test('switch the preview to Sayfa kapağı and to the files property; fit image keeps the whole picture', async () => {
  await openView(owner, db, galleryView);
  await layoutItem(owner, 'menuitemradio', 'Sayfa kapağı');
  await expect(card(owner, 'Görev 2').getByTestId('gallery-preview')).toHaveAttribute('data-kind', 'fill');
  const cover = card(owner, 'Görev 3').getByTestId('gallery-preview').locator('img');
  await expect(cover).toHaveAttribute('src', coverFile);
  await expect.poll(() => cover.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(64);
  // No cover: an empty preview.
  await expect(card(owner, 'Görev 1').getByTestId('gallery-preview')).toHaveAttribute('data-kind', 'none');

  await layoutItem(owner, 'menuitemradio', 'Dosyalar ve medya: Dosyalar');
  const image = card(owner, 'Görev 4').getByTestId('gallery-preview').locator('img');
  // The PDF is skipped: the photo, through the access-checked /api/files address.
  await expect(image).toHaveAttribute('src', photo);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(40);
  await expect(image).toHaveCSS('object-fit', 'cover');
  await layoutItem(owner, 'menuitemcheckbox', 'Görseli sığdır');
  await expect(image).toHaveCSS('object-fit', 'contain');
  await owner.keyboard.press('Escape');
});

// The brief names 5 small columns at 1280 px; with its formula (max(1, ⌊(w + 16) / (min + 16)⌋), small
// 180 px) 5 columns need a gallery of 964 px or more, and the database page's content at a 1280 px
// window (sidebar and page padding) is narrower, so small gives 4 here. The formula is kept and the
// conflict is reported; this test checks both sizes against it at the gallery's own width.
test('card size Büyük gives 2 columns at 1280 px, Küçük follows the same formula', async () => {
  await openView(owner, db, galleryView);
  const width = await gallery(owner).evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const columns = (min: number) => String(Math.max(1, Math.floor((width + 16) / (min + 16))));
  console.log(`gallery: ${width} px wide at a 1280 px window`);
  await expect(gallery(owner)).toHaveAttribute('data-columns', columns(260));
  await layoutItem(owner, 'menuitemradio', 'Büyük');
  await expect(gallery(owner)).toHaveAttribute('data-columns', '2');
  const row = gallery(owner).locator('.gallery-row').first();
  await expect(row.getByTestId('gallery-card')).toHaveCount(2);
  await layoutItem(owner, 'menuitemradio', 'Küçük');
  await expect(gallery(owner)).toHaveAttribute('data-columns', columns(180));
  await expect(gallery(owner).locator('.gallery-row').first().getByTestId('gallery-card')).toHaveCount(Number(columns(180)));
  // Cards fill the row: the first row's last card ends at the gallery's right edge.
  const last = (await gallery(owner).locator('.gallery-row').first().getByTestId('gallery-card').last().boundingBox())!;
  const box = (await gallery(owner).boundingBox())!;
  expect(Math.abs(last.x + last.width - (box.x + box.width))).toBeLessThan(2);
  await layoutItem(owner, 'menuitemradio', 'Orta');
  await owner.keyboard.press('Escape');
});

test('show Durum and Tarih on cards from Properties', async () => {
  await openView(owner, db, galleryView);
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: /^Özellikler/ }).click();
  const panel = owner.getByRole('dialog', { name: 'Özellikler' });
  await expect(panel.getByText('Kartlarda gösterilenler')).toBeVisible();
  await expect(panel.getByText('Kartlarda gizli')).toBeVisible();
  for (const name of ['Durum', 'Tarih']) {
    const saved = viewsSaved(owner);
    await panel.getByRole('button', { name: `“${name}” özelliğini göster` }).click();
    await saved;
  }
  await owner.keyboard.press('Escape');
  const first = card(owner, 'Görev 1');
  await expect(first.locator(`[data-property="${props.Durum}"]`)).toHaveText('Başlanmadı');
  await expect(first.locator(`[data-property="${props.Tarih}"]`)).not.toBeEmpty();
  // In the view's order: Durum before Tarih.
  await expect(first.getByTestId('gallery-card-prop')).toHaveCount(2);
  await expect(first.getByTestId('gallery-card-prop').first()).toHaveAttribute('data-property', props.Durum!);
});

test('hide the page name', async () => {
  await openView(owner, db, galleryView);
  await expect(gallery(owner).getByTestId('gallery-card-title').first()).toBeVisible();
  await layoutItem(owner, 'menuitemcheckbox', 'Sayfa adını göster');
  await expect(gallery(owner).getByTestId('gallery-card-title')).toHaveCount(0);
  // The card keeps its name for assistive tech (review I6).
  await expect(gallery(owner).getByRole('link', { name: 'Görev 1', exact: true })).toHaveAttribute('data-card', ids['Görev 1']!);
  // The properties stay.
  await expect(card(owner, 'Görev 1').getByTestId('gallery-card-prop').first()).toBeVisible();
  await layoutItem(owner, 'menuitemcheckbox', 'Sayfa adını göster');
  await expect(card(owner, 'Görev 1').getByTestId('gallery-card-title')).toHaveText('Görev 1');
  await owner.keyboard.press('Escape');
});

test('drag the fourth card before the first; reload keeps the order; the table view (no sort) shows the same order', async () => {
  await openView(owner, db, galleryView);
  await expect(cards(owner).nth(3)).toHaveAttribute('data-card', ids['Görev 4']!);
  const moved = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
  await dragCard(owner, card(owner, 'Görev 4'), card(owner, 'Görev 1'), 'left');
  await moved;
  const order = async (page: Page) => (await cards(page).evaluateAll((els) => els.slice(0, 4).map((e) => e.getAttribute('data-card'))));
  const expected = ['Görev 4', 'Görev 1', 'Görev 2', 'Görev 3'].map((t) => ids[t]);
  await expect.poll(() => order(owner)).toEqual(expected);
  await owner.reload();
  await expect(cards(owner).first()).toBeVisible({ timeout: 15_000 });
  expect(await order(owner)).toEqual(expected);
  await owner.goto(`/p/${db}?v=${tableView}`);
  const titles = owner.getByTestId('db-table').locator('tbody tr[data-row] th[data-property="title"] [data-testid="db-cell-value"]');
  await expect(titles.first()).toHaveText('Görev 4', { timeout: 15_000 });
  await expect(titles.nth(1)).toHaveText('Görev 1');

  // The keyboard: ⌘/Ctrl+Shift+→ on a focused card moves it one place.
  await openView(owner, db, galleryView);
  await card(owner, 'Görev 4').focus();
  const again = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
  await owner.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowRight' : 'Control+Shift+ArrowRight');
  await again;
  await expect.poll(() => order(owner)).toEqual(['Görev 1', 'Görev 4', 'Görev 2', 'Görev 3'].map((t) => ids[t]));
  await expect(card(owner, 'Görev 4')).toBeFocused();
  const back = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
  await owner.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft');
  await back;
  await expect.poll(() => order(owner)).toEqual(expected);
});

test('a sorted gallery refuses the drag with the toast', async () => {
  await patchView(db, galleryView, { sorts: [{ property: props.Sayı, direction: 'descending' }] });
  await openView(owner, db, galleryView);
  const moves: Request[] = [];
  const onRequest = (r: Request) => void (isMove(db)(r) && moves.push(r));
  owner.on('request', onRequest);
  const firstTwo = cards(owner);
  await expect(firstTwo.first()).toHaveAttribute('data-card', ids['Görev 250']!);
  await dragCard(owner, firstTwo.nth(2), firstTwo.first(), 'left');
  await expect(owner.getByText('Sıralama açıkken satırlar elle taşınamaz.')).toBeVisible();
  await settled(owner);
  owner.off('request', onRequest);
  expect(moves).toHaveLength(0);
  await expect(firstTwo.first()).toHaveAttribute('data-card', ids['Görev 250']!);
  await patchView(db, galleryView, { sorts: [] });
});

test('group by Durum and drag a card into another section: its status changes', async () => {
  // Eight rows (Sayı < 8), two in each Durum option, so every section is on screen.
  // Short cards (no preview) so the four sections fit one window of rows (the grid is virtual).
  await patchView(db, galleryView, {
    group_by: { property: props.Durum },
    filter: { property: props.Sayı, condition: 'less_than', value: 8 },
    gallery: { preview: 'none', files_property: null, size: 'medium', fit_image: true, show_title: true },
  });
  await openView(owner, db, galleryView);
  const sections = gallery(owner).getByTestId('gallery-group');
  await expect(sections).toHaveCount(4);
  const lists = gallery(owner).getByTestId('gallery-list');
  const inList = () => lists.filter({ has: owner.locator(`[data-card="${ids['Görev 1']}"]`) });
  await expect(inList()).toHaveAttribute('aria-label', /Başlanmadı/);
  const moved = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
  await dragCard(owner, card(owner, 'Görev 1'), card(owner, 'Görev 2'), 'right');
  const sent = (await moved).request().postDataJSON() as { moves: { id: string; after: string | null; group?: { to: string } }[] };
  expect(sent.moves[0]).toMatchObject({ id: ids['Görev 1'], after: ids['Görev 2'], group: { property: props.Durum, from: 'bsl', to: 'sry' } });
  await expect(inList()).toHaveAttribute('aria-label', /Sürüyor/);
  const row = await apiIn<{ rows: { id: string; values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { ids: [ids['Görev 1']], page_size: 5 });
  expect(row.rows[0]!.values[props.Durum!]).toBe('sry');
  // "First of a section" (P5-R81): a drop on a section's heading, on the left half of its first card
  // and ⌘/Ctrl+Shift+← into first place each send `before` the section's first card, so the card is
  // first of THAT group and every other row of the database keeps its place (the ungrouped order).
  const firstOf = async (label: RegExp) => (await lists.evaluateAll((els, src) => {
    const re = new RegExp(src);
    const list = els.find((l) => re.test(l.getAttribute('aria-label') ?? ''));
    return list?.querySelector('[data-card]')?.getAttribute('data-card') ?? null;
  }, label.source));
  const checkFirst = async (title: string, label: RegExp, act: () => Promise<void>) => {
    const before = (await dbOrder()).filter((id) => id !== ids[title]);
    // The anchor is the section's first card as the gallery shows it.
    const anchor = await firstOf(label);
    expect(anchor).not.toBeNull();
    expect(anchor).not.toBe(ids[title]);
    const moved = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
    await act();
    const sent = (await moved).request().postDataJSON() as { moves: { after?: string | null; before?: string; group?: unknown }[] };
    expect(sent.moves[0]!.after).toBeUndefined();
    expect(sent.moves[0]!.before).toBe(anchor);
    expect(sent.moves[0]!.group).toBeDefined();
    await expect.poll(() => firstOf(label)).toBe(ids[title]);
    expect((await dbOrder()).filter((id) => id !== ids[title])).toEqual(before);
  };
  const heading = (key: string) => gallery(owner).locator(`[data-gallery-group="${key}"]`);
  await heading('bsl').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await checkFirst('Görev 5', /Sürüyor/, () => dragCard(owner, card(owner, 'Görev 5'), heading('sry'), 'right'));
  await checkFirst('Görev 6', /Tamamlandı/, async () => {
    // Sürüyor's heading at the top of the page, so its cards and Tamamlandı's are on screen together.
    await heading('sry').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    const tmmFirst = lists.filter({ has: owner.locator(`[data-card="${ids['Görev 3']}"]`) }).getByTestId('gallery-card').first();
    await dragCard(owner, card(owner, 'Görev 6'), tmmFirst, 'left');
  });
  await checkFirst('Görev 8', /Engelli/, async () => {
    await card(owner, 'Görev 8').focus();
    await owner.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft');
  });
  // Within a section the move still names its group (from = to): the store moves that entry only.
  await card(owner, 'Görev 2').focus();
  const within = owner.waitForResponse((r) => isMove(db)(r.request()) && r.ok());
  await owner.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowRight' : 'Control+Shift+ArrowRight');
  const step = (await within).request().postDataJSON() as { moves: unknown[] };
  expect(step.moves[0]).toMatchObject({ id: ids['Görev 2'], after: ids['Görev 1'], group: { property: props.Durum, from: 'sry', to: 'sry' } });
  await patchView(db, galleryView, { group_by: null, filter: null, gallery: { preview: 'files', files_property: props.Dosyalar, size: 'medium', fit_image: true, show_title: true } });
});

test('Büyük tablo as a gallery keeps at most 15 card rows in the DOM while scrolling', async () => {
  test.setTimeout(120_000);
  const view = await addView(big, { type: 'gallery', name: 'Galeri' });
  await openView(owner, big, view);
  const rowsInDom = () => gallery(owner).locator('.gallery-row').count();
  expect(await rowsInDom()).toBeLessThanOrEqual(15);
  const height = await owner.getByTestId('page-view').evaluate((el) => el.scrollHeight);
  // 3,000 rows in 1,000 rows of 3 cards (each over 150 px high): the scrollbar covers them all.
  await expect(gallery(owner)).toHaveAttribute('data-columns', '3');
  expect(height).toBeGreaterThan(150_000);
  let max = 0;
  for (const y of [2_000, 8_000, 20_000, height / 2]) {
    await scrollTo(owner, y);
    await expect(gallery(owner).getByTestId('gallery-placeholder')).toHaveCount(0, { timeout: 30_000 });
    max = Math.max(max, await rowsInDom());
  }
  console.log(`gallery: at most ${max} rows of cards drawn while scrolling 3,000 rows`);
  expect(max).toBeLessThanOrEqual(15);
  expect(max).toBeGreaterThan(0);
});

test('content previews of a window of cards cost one previews request', async () => {
  const view = await addView(db, { type: 'gallery', name: 'İçerik' });
  const calls: Request[] = [];
  // Only this view's cards count: the page before (the 3,000-row gallery of the last test, its own
  // previews still due under load) may send one more batch while this one opens (review M9 follow-up).
  const mine = new Set(Object.values(ids));
  const onRequest = (r: Request) => void (isPreviews(r) && ((r.postDataJSON() as { ids: string[] }).ids ?? []).some((id) => mine.has(id)) && calls.push(r));
  owner.on('request', onRequest);
  await openView(owner, db, view);
  await expect(card(owner, 'Görev 1').getByTestId('gallery-content')).toContainText('İlk içerik satırı.');
  // A second previews request would have been sent by now (review M9).
  await networkQuiet(owner);
  owner.off('request', onRequest);
  expect(calls).toHaveLength(1);
  const asked = (calls[0]!.postDataJSON() as { ids: string[] }).ids;
  expect(asked).toContain(ids['Görev 1']);
  expect(asked.length).toBeLessThanOrEqual(50);
});

test('a member with view sees cards but cannot drag', async () => {
  await openView(member, db, galleryView);
  const moves: Request[] = [];
  const onRequest = (r: Request) => void (isMove(db)(r) && moves.push(r));
  member.on('request', onRequest);
  const first = await cards(member).first().getAttribute('data-card');
  await expect(cards(member).first()).not.toHaveAttribute('title', /.+/);
  await dragCard(member, cards(member).nth(2), cards(member).first(), 'left');
  await settled(member);
  member.off('request', onRequest);
  expect(moves).toHaveLength(0);
  await expect(cards(member).first()).toHaveAttribute('data-card', first!);
  await expect(member.getByTestId('gallery-add-row')).toHaveCount(0);
  await expect(member.getByTestId('db-new-row')).toHaveCount(0);
});

test('a gallery card’s "⋯" deletes it with an undo toast and its right click duplicates it; a viewer gets neither (P5-R83 I3)', async () => {
  const view = await addView(db, { type: 'gallery', name: 'Kart işlemleri' });
  await openView(owner, db, view);
  const target = card(owner, 'Görev 3');
  await expect(target).toBeVisible();
  // "⋯" beside the card: "Çoğalt" and "Sil".
  const item = target.locator('xpath=..');
  await item.hover();
  await item.getByTestId('db-row-more').click();
  const menu = owner.getByRole('menu', { name: 'Görev 3: satır işlemleri' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Çoğalt', 'Sil']);
  const trashed = owner.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/pages/${ids['Görev 3']}` && r.ok());
  await menu.getByRole('menuitem', { name: 'Sil' }).click();
  await trashed;
  await expect(target).toHaveCount(0);
  // "Geri al" brings it back.
  const restored = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${ids['Görev 3']}/restore` && r.ok());
  await owner.getByRole('button', { name: 'Geri al' }).click();
  await restored;
  await expect(target).toBeVisible({ timeout: 10_000 });
  // A right click: the same menu at the pointer; "Çoğalt" puts the copy right after the card.
  const copied = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${ids['Görev 3']}/duplicate` && r.status() === 201);
  await target.click({ button: 'right' });
  await owner.getByRole('menu', { name: 'Görev 3: satır işlemleri' }).getByRole('menuitem', { name: 'Çoğalt' }).click();
  const copy = ((await (await copied).json()) as { page: { id: string } }).page.id;
  await expect(gallery(owner).locator(`[data-card="${copy}"]`)).toBeVisible({ timeout: 10_000 });
  const order = await cards(owner).evaluateAll((els) => els.map((e) => e.getAttribute('data-card')));
  expect(order.indexOf(copy)).toBe(order.indexOf(ids['Görev 3']!) + 1);
  await apiIn(owner, 'DELETE', `/api/pages/${copy}`);
  // A viewer: no "⋯", and a right click keeps the browser's own menu (no row menu).
  await openView(member, db, view);
  await cards(member).first().locator('xpath=..').hover();
  await expect(gallery(member).getByTestId('db-row-more')).toHaveCount(0);
  await cards(member).first().click({ button: 'right' });
  await expect(member.getByRole('menu', { name: /satır işlemleri$/ })).toHaveCount(0);
  await member.keyboard.press('Escape');
});
