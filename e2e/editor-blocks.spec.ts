import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 3 Task 6: the editor's block types. Each page is seeded through the content API
// (PUT /api/pages/:id/content, markdown) and opened by the owner, and for the live checks by
// the member too: our blocks draw from seeded content (callout, equations, mermaid, table of
// contents, breadcrumb, page link, subpage, mentions), the table of contents scrolls,
// numbered markers follow depth, a block dropped beside another makes columns for both,
// toggles stay local, table header / colour / merge survive a reload, the code block's
// language search, wrap and copy work, and an invalid equation keeps its source.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const block = (page: Page, type: string) => bodyOf(page).locator(`.bn-block-content[data-content-type="${type}"]`);
const blockWithText = (page: Page, text: string) => bodyOf(page).locator('.bn-block', { has: page.locator(`> .bn-block-content:has-text("${text}"), > .react-renderer > .bn-block-content:has-text("${text}")`) });

async function newPage(title: string, opts: { parent?: string; icon?: string } = {}): Promise<string> {
  const parent = opts.parent ? { kind: 'page', id: opts.parent } : { kind: 'teamspace', id: ts };
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent, title, ...(opts.icon ? { icon: opts.icon } : {}) })).page.id;
}

async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}

type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };
/** The page's blocks as the server keeps them (its D1 copy: poll, the room flushes it after a second here). */
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}

/** Opens the page and waits until its room synced. */
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** The drag handle of a block: hover the block, then the side menu's handle. */
async function dragHandle(page: Page, target: Locator) {
  await target.hover();
  const handle = page.locator('.bn-side-menu [draggable="true"]').first();
  await expect(handle).toBeVisible();
  return handle;
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Blok Ekibi', access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('each custom block renders from seeded content', async () => {
  const target = await newPage('Hedef sayfa', { icon: '🎯' });
  const showcase = await newPage('Vitrin');
  await write(
    showcase,
    [
      '# Blok vitrini',
      '<breadcrumb/>',
      '<table_of_contents/>',
      '<callout icon="🧪" color="blue_background">Callout metni</callout>',
      '$$',
      '\\int_0^1 x\\,dx = \\frac{1}{2}',
      '$$',
      'Satır içi $e^{i\\pi}+1=0$ denklem, <mention-user id="u-1">Ayşe Yılmaz</mention-user>, <mention-page id="' + target + '">eski ad</mention-page> ve <mention-date start="2026-03-14"/>.',
      '```mermaid',
      'graph TD',
      '  A["Başla"] --> B["Bitir"]',
      '```',
      `<page-link id="${target}">eski etiket</page-link>`,
      '<page-link id="00000000-0000-4000-8000-000000000000">Kayıp</page-link>',
    ].join('\n'),
  );
  // A new child page appends its subpage block to the parent's body.
  await newPage('Alt not', { parent: showcase, icon: '📎' });
  await open(owner, showcase);

  const crumbs = bodyOf(owner).getByTestId('breadcrumb-block');
  await expect(crumbs).toContainText('Blok Ekibi');
  await expect(crumbs.getByRole('link', { name: 'Vitrin' })).toHaveAttribute('aria-current', 'page');
  await expect(bodyOf(owner).getByTestId('toc-block').getByRole('button', { name: 'Blok vitrini' })).toBeVisible();
  const callout = block(owner, 'callout');
  await expect(callout).toContainText('Callout metni');
  await expect(callout.getByRole('button', { name: 'Simgeyi değiştir' })).toHaveText('🧪');
  // The icon button opens the emoji picker; the pick is the callout's icon for everyone.
  await callout.getByRole('button', { name: 'Simgeyi değiştir' }).click();
  await owner.getByRole('dialog', { name: 'Simge' }).getByRole('option', { name: 'Roket', exact: true }).click();
  await expect(callout.getByRole('button', { name: 'Simgeyi değiştir' })).toHaveText('🚀');
  await expect(bodyOf(owner).getByTestId('equation').locator('.katex-display')).toBeVisible();
  await expect(bodyOf(owner).getByTestId('inline-equation').locator('.katex')).toBeVisible();
  await expect(bodyOf(owner).getByTestId('mermaid')).toHaveAttribute('data-state', 'drawn', { timeout: 15_000 });
  await expect(bodyOf(owner).getByTestId('mermaid').locator('svg')).toContainText('Başla');
  const mentions = bodyOf(owner).getByTestId('mention');
  await expect(mentions.nth(0)).toHaveText('@Ayşe Yılmaz');
  await expect(mentions.nth(1)).toContainText('Hedef sayfa');
  await expect(mentions.nth(2)).toHaveText('@14 Mart 2026');
  // Page link and subpage: icon and title from the tree, not the stored label.
  const links = bodyOf(owner).getByTestId('page-link-block');
  await expect(links.nth(0)).toContainText('🎯');
  await expect(links.nth(0)).toContainText('Hedef sayfa');
  await expect(links.nth(1)).toHaveText('Erişilemeyen sayfa');
  await expect(links.nth(1)).toHaveAttribute('data-state', 'missing');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toContainText('📎');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toContainText('Alt not');

  // A plain click opens the page in this tab; ⌘/Ctrl-click opens it in a new tab.
  const tabs = owner.getByTestId('tab');
  const before = await tabs.count();
  await links.nth(0).click();
  await expect(owner).toHaveURL(new RegExp(`/p/${target}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('Hedef sayfa');
  await expect(tabs).toHaveCount(before);
  await owner.goBack();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await bodyOf(owner).getByTestId('subpage-block').click({ modifiers: ['ControlOrMeta'] });
  await expect(tabs).toHaveCount(before + 1);
  await expect(owner.getByTestId('page-title')).toHaveText('Alt not');
});

test('TOC click scrolls to the heading', async () => {
  const id = await newPage('Uzun sayfa');
  const filler = Array.from({ length: 50 }, (_, i) => `Dolgu satırı ${i + 1}`).join('\n\n');
  await write(id, ['<table_of_contents/>', '# Giriş', filler, '## Uzak başlık', 'Son satır'].join('\n\n'));
  await open(owner, id);
  const far = block(owner, 'heading').filter({ hasText: 'Uzak başlık' });
  await expect(far).not.toBeInViewport();
  await bodyOf(owner).getByTestId('toc-block').getByRole('button', { name: 'Uzak başlık' }).click();
  await expect(far).toBeInViewport();
  // H2 is indented one level under H1.
  const [h1, h2] = await Promise.all(
    ['Giriş', 'Uzak başlık'].map((name) => bodyOf(owner).getByTestId('toc-block').getByRole('button', { name }).evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft))),
  );
  expect(h2! - h1!).toBe(24);
});

test('a nested numbered list shows 1. then a. then i.', async () => {
  const id = await newPage('Numaralı');
  await write(id, ['1. Bir', '\t1. İç', '\t2. İç iki', '\t\t1. En iç', '\t\t\t1. Dördüncü', '2. İki'].join('\n'));
  await open(owner, id);
  const markers = await block(owner, 'numberedListItem').evaluateAll((els) => els.map((e) => getComputedStyle(e, '::before').content));
  expect(markers).toEqual(['"1."', '"a."', '"b."', '"i."', '"1."', '"2."']);
});

test('dragging a block beside another makes two columns, live for the second person', async () => {
  const id = await newPage('Sütunlar');
  await write(id, ['Sol blok', 'Sağ blok'].join('\n\n'));
  await open(owner, id);
  await open(member, id);
  const left = blockWithText(owner, 'Sol blok');
  const right = blockWithText(owner, 'Sağ blok');
  // Drag "Sağ blok" by its handle onto the right edge of "Sol blok" (the column drop cursor shows there).
  const handle = await dragHandle(owner, right);
  const from = (await handle.boundingBox())!;
  const to = (await left.boundingBox())!;
  await owner.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await owner.mouse.move(to.x + to.width - 6, to.y + to.height / 2, { steps: 8 });
  await owner.mouse.up();
  for (const page of [owner, member]) {
    await expect(bodyOf(page).locator('[data-node-type="column"]')).toHaveCount(2, { timeout: 5_000 });
    await expect(bodyOf(page).locator('[data-node-type="column"]').nth(0)).toContainText('Sol blok');
    await expect(bodyOf(page).locator('[data-node-type="column"]').nth(1)).toContainText('Sağ blok');
  }
  await expect.poll(async () => (await blocksOf(id)).map((b) => b.type)).toEqual(['columnList']);
});

test('toggle heading opens and closes', async () => {
  const id = await newPage('Açılır');
  await write(id, ['<details level="2"><summary>Açılır başlık</summary>', '\tGizli metin', '</details>'].join('\n'));
  await open(owner, id);
  await open(member, id);
  const hidden = bodyOf(owner).getByText('Gizli metin');
  await expect(hidden).toBeHidden();
  const button = bodyOf(owner).locator('.bn-toggle-button').first();
  await button.click();
  await expect(hidden).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  // The open state is this person's own: the other person's toggle stays closed.
  await expect(bodyOf(member).getByText('Gizli metin')).toBeHidden();
  await button.click();
  await expect(hidden).toBeHidden();
  // Nothing about it is stored in the page.
  expect((await blocksOf(id))[0]!.props).toEqual({ backgroundColor: 'default', textColor: 'default', textAlignment: 'left', level: 2, isToggleable: true });
});

test('table header row, cell color and merge persist after reload', async () => {
  const id = await newPage('Tablo');
  await write(id, ['| A | B | C |', '| --- | --- | --- |', '| 1 | 2 | 3 |', '| 4 | 5 | 6 |'].join('\n'));
  await open(owner, id);
  const table = block(owner, 'table');
  await expect(table.locator('th')).toHaveCount(3);

  // Header row off from the table's handle menu, then "Sayfaya sığdır".
  const handle = await dragHandle(owner, table);
  await handle.click();
  await owner.getByRole('menuitemcheckbox', { name: 'Başlık satırı' }).click();
  await expect(table.locator('th')).toHaveCount(0);

  // A cell background from the cell menu.
  await table.locator('td', { hasText: '5' }).click();
  await owner.locator('.bn-table-cell-handle').click();
  await owner.getByRole('menuitem', { name: 'Renk' }).hover();
  await owner.getByRole('menuitem', { name: 'Sarı' }).last().click();
  await owner.keyboard.press('Escape');
  await expect(table.locator('td', { hasText: '5' })).toHaveAttribute('data-background-color', 'yellow');

  // Merge "1" and "2": select both cells, then the toolbar's merge button.
  const one = table.locator('td', { hasText: '1' });
  const two = table.locator('td', { hasText: '2' });
  await one.click();
  await two.click({ modifiers: ['Shift'] });
  await owner.getByRole('button', { name: 'Hücreleri birleştir' }).click();
  await expect(table.locator('td[colspan="2"]')).toHaveCount(1);

  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(table.locator('th')).toHaveCount(0);
  await expect(table.locator('td[data-background-color="yellow"]')).toContainText('5');
  await expect(table.locator('td[colspan="2"]')).toContainText('1');
  await expect.poll(async () => ((await blocksOf(id))[0]!.content as { headerRows?: number }).headerRows).toBeUndefined();
});

test('fit to page width clears every column width', async () => {
  const id = await newPage('Genişlikler');
  await write(id, '<table header-rows="1" header-cols="0" widths="120,,80">\n<tr><td>A</td><td>B</td><td>C</td></tr>\n<tr><td>1</td><td>2</td><td>3</td></tr>\n</table>');
  await open(owner, id);
  const table = block(owner, 'table');
  const handle = await dragHandle(owner, table);
  await handle.click();
  await owner.getByRole('menuitemcheckbox', { name: 'Sayfaya sığdır' }).click();
  await expect.poll(async () => ((await blocksOf(id))[0]!.content as { columnWidths: unknown[] }).columnWidths).toEqual([null, null, null]);
});

test('code block language search, wrap and copy', async () => {
  await ownerCtx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const id = await newPage('Kod');
  await write(id, ['```text', 'const a = 1;', '```'].join('\n'));
  await open(owner, id);
  await open(member, id);
  const code = block(owner, 'codeBlock');
  await code.hover();
  await code.getByRole('button', { name: 'Dil: Plain Text' }).click();
  const search = owner.getByPlaceholder('Dil ara…');
  await expect(search).toBeFocused();
  await search.fill('pyth');
  await expect(owner.getByRole('option')).toHaveText(['Python']);
  await search.press('Enter');
  await expect(code.getByRole('button', { name: 'Dil: Python' })).toBeVisible();
  await expect(block(member, 'codeBlock').getByRole('button', { name: 'Dil: Python' })).toBeVisible();

  await code.hover();
  const wrap = code.getByRole('button', { name: 'Satırları kaydır' });
  await wrap.click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await expect(code.locator('pre')).toHaveCSS('white-space', 'pre-wrap');

  await code.hover();
  await code.getByRole('button', { name: 'Kopyala' }).click();
  await expect(code.getByRole('button', { name: 'Kopyalandı' })).toBeVisible();
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe('const a = 1;');

  // Caption: typed under the code, kept with the block.
  await code.hover();
  await code.getByPlaceholder('Başlık').fill('Örnek betik');
  await expect.poll(async () => (await blocksOf(id))[0]!.props).toMatchObject({ language: 'python', wrap: true, caption: 'Örnek betik' });
});

test('an invalid equation shows the error text and keeps its source', async () => {
  const id = await newPage('Denklem');
  await write(id, ['$$', 'a^2 + b^2 = c^2', '$$', 'Satır içi $a+b$ denklem.'].join('\n'));
  await open(owner, id);
  await open(member, id);
  const eq = bodyOf(owner).getByTestId('equation');
  await expect(eq.locator('.katex')).toBeVisible();
  await eq.click();
  const source = owner.getByRole('textbox', { name: 'LaTeX kaynağı' });
  await expect(source).toBeFocused();
  await source.fill('\\frac{1}{');
  await expect(owner.getByRole('alert')).toHaveText('Geçersiz denklem');
  await source.press('ControlOrMeta+Enter');
  await expect(source).toBeHidden();
  await expect(eq.getByTestId('equation-error')).toContainText('Geçersiz denklem');
  await expect(eq.getByTestId('equation-error')).toContainText('\\frac{1}{');
  await expect(bodyOf(member).getByTestId('equation-error')).toContainText('\\frac{1}{');
  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(bodyOf(owner).getByTestId('equation-error')).toContainText('\\frac{1}{');
  await expect.poll(async () => (await blocksOf(id))[0]!.props).toEqual({ latex: '\\frac{1}{' });

  // An inline equation is edited the same way; its new source is stored when the popup closes.
  await bodyOf(owner).getByTestId('inline-equation').click();
  const inline = owner.getByRole('textbox', { name: 'LaTeX kaynağı' });
  await inline.fill('x^3');
  await inline.press('ControlOrMeta+Enter');
  await expect(bodyOf(member).getByTestId('inline-equation').locator('.katex')).toContainText('x');
  await expect
    .poll(async () => ((await blocksOf(id))[1]!.content as { type: string; props?: { latex: string } }[]).find((c) => c.type === 'inlineEquation')?.props)
    .toEqual({ latex: 'x^3' });
});

test('an equation is edited with the keyboard alone', async () => {
  const id = await newPage('Klavye denklemi');
  await write(id, ['Önce gelen satır', '$$', 'a+b', '$$', 'Sonra gelen satır'].join('\n'));
  await open(owner, id);
  // The caret in the line above (by the pointer, as any caret placement), then keys only.
  await block(owner, 'paragraph').filter({ hasText: 'Önce gelen satır' }).locator('.bn-inline-content').click();
  await owner.keyboard.press('End');
  await owner.keyboard.press('ArrowDown');
  await owner.keyboard.press('Enter');
  const source = owner.getByRole('textbox', { name: 'LaTeX kaynağı' });
  await expect(source).toBeFocused();
  await expect(source).toHaveValue('a+b');
  await owner.keyboard.press('ControlOrMeta+a');
  await owner.keyboard.type('x^2+y^2');
  await owner.keyboard.press('ControlOrMeta+Enter');
  await expect(source).toBeHidden();
  await expect.poll(async () => (await blocksOf(id))[1]!.props).toEqual({ latex: 'x^2+y^2' });
  // Nothing else changed: Enter opened the source, it did not add a line.
  expect((await blocksOf(id)).map((b) => b.type)).toEqual(['paragraph', 'equation', 'paragraph']);
  // The preview is a named button in the tab order, opened with Enter as well.
  const preview = bodyOf(owner).getByRole('button', { name: /^Denklemi düzenle: x\^2\+y\^2$/ });
  await preview.focus();
  await owner.keyboard.press('Enter');
  await expect(source).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(source).toBeHidden();
  // "Tamam" closes it too (and its click does not open it again).
  await preview.click();
  await expect(source).toBeFocused();
  await owner.getByRole('button', { name: 'Tamam' }).click();
  await expect(source).toBeHidden();
  await owner.waitForTimeout(300);
  await expect(source).toBeHidden();
});

