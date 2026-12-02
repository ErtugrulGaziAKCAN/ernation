import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pdfBytes, pngBytes, wavBytes } from './fixtures/media';
import { apiIn, createWatch, OWNER, signInViaUi, stateDir, uploadIn } from './helpers';

const PORT = process.env.E2E_PORT ?? '8799';

/** A 480×320 picture, wider than a handle drag and narrower than the page column. */
const PNG = pngBytes(480, 320, [64, 128, 192]);

// Plan 3 Task 9: media blocks, bookmarks, page icons and covers. Files go up through the
// editor's own file chooser (POST /api/files) or are seeded through the same route; the link
// preview of a bookmark is answered by a fixture (page.route), since the Worker refuses local
// addresses, and a local address shows the bare card. Also the carries of Task 7: the file
// toolbar, a click at a line's end above an atom block, and the caret after "/Sayfa".

const { watch, errors, unexpected } = createWatch([
  /^(owner|viewer) 401 GET \/auth\/me$/,
  // The bookmark of a local address: the Worker's address guard refuses it on purpose.
  /^owner 422 GET \/api\/link-preview$/,
  // The purged page's file, asked for on purpose after the purge.
  /^owner 404 HEAD \/api\/files\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/,
]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';
let MOD = 'Control';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const blockEl = (page: Page, type: string) => bodyOf(page).locator(`.bn-block-content[data-content-type="${type}"]`);
const toolbar = (page: Page) => page.locator('.ern-toolbar');
/** The block of that type when it is the selected node (the class sits on its node view, around the block content). */
const selectedNode = (page: Page, type: string) => blockEl(page, type).locator('xpath=ancestor-or-self::*[contains(@class, "ProseMirror-selectednode")]');
const menu = (page: Page) => page.getByTestId('suggestion-menu');

async function newPage(title: string, opts: { parent?: string; icon?: string } = {}): Promise<string> {
  const parent = opts.parent ? { kind: 'page', id: opts.parent } : { kind: 'teamspace', id: ts };
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent, title, ...(opts.icon ? { icon: opts.icon } : {}) })).page.id;
}
async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}
type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}
const textOf = (b: Block): string => (Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c.text ?? '').join('') : '');

/**
 * Dates a trashed page's deletion `days` back, in the run's local D1 (e2e/serve.mjs's
 * `--persist-to`), so the next cron run purges it and no other page.
 */
function backdateTrash(pageId: string, days: number) {
  const root = join(__dirname, '..');
  const at = Date.now() - days * 86_400_000;
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'), '--command', `UPDATE pages SET trashed_at = ${at} WHERE id = '${pageId}'`],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
}

/** Uploads a file to a page as the owner. */
const upload = (pageId: string, name: string, mime: string, bytes: Buffer) => uploadIn(owner, pageId, name, mime, bytes);

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** The caret at the end of the block showing `text`. */
async function caretAtEnd(page: Page, text: string) {
  await bodyOf(page).locator('.bn-block-content', { hasText: text }).first().locator('.bn-inline-content').first().click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
}

/** Types "/" + query in the current line and picks the first match. */
async function slash(page: Page, query: string, expectTitle: string) {
  await page.keyboard.type('/');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.type(query);
  await expect(menu(page).getByRole('option').first()).toContainText(expectTitle);
  await page.keyboard.press('Enter');
  await expect(menu(page)).toBeHidden();
}

/** Selects a media block (a click on it, also when it is selected already), so the toolbar shows its buttons. */
async function selectMedia(page: Page, block: Locator) {
  await block.click({ position: { x: 8, y: 8 } });
  await expect(toolbar(page)).toBeVisible();
}

const until = async <T>(fn: () => Promise<T>, want: (v: T) => boolean, timeout = 10_000): Promise<T> => {
  let v!: T;
  await expect.poll(async () => want((v = await fn())), { timeout }).toBe(true);
  return v;
};

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  MOD = (await owner.evaluate(() => /mac/i.test(navigator.platform))) ? 'Meta' : 'Control';
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Medya Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('upload an image by file chooser, resize, caption, align, alt; reload keeps all', async () => {
  const id = await newPage('Görselli sayfa');
  await write(id, 'İlk satır');
  await open(owner, id);
  await caretAtEnd(owner, 'İlk satır');
  await owner.keyboard.press('Enter');
  await slash(owner, 'görsel', 'Görsel');
  // The file panel opens on its own: Yükle / Bağlantı, then the browser's file chooser.
  const panel = owner.getByRole('dialog', { name: 'Görsel ekle' });
  await expect(panel.getByRole('tab', { name: 'Yükle' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByRole('tab', { name: 'Bağlantı' })).toBeVisible();
  const chooser = owner.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Dosya seç' }).click();
  await (await chooser).setFiles({ name: 'manzara.png', mimeType: 'image/png', buffer: PNG });
  const img = blockEl(owner, 'image').locator('img');
  await expect(img).toHaveAttribute('src', /^\/api\/files\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
  await expect(panel).toHaveCount(0);

  // Resize: drag the right handle 120 px to the left.
  const image = blockEl(owner, 'image');
  await image.hover();
  const handle = image.getByRole('button', { name: 'Genişliği değiştir' }).last();
  await expect(handle).toBeVisible();
  const before = (await image.locator('.ern-media-frame').boundingBox())!.width;
  const hb = (await handle.boundingBox())!;
  await owner.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(hb.x - 120, hb.y + hb.height / 2, { steps: 6 });
  await owner.mouse.up();
  await expect.poll(async () => (await image.locator('.ern-media-frame').boundingBox())!.width).toBeLessThan(before - 60);

  // The toolbar of a file block: Başlık, Değiştir, İndir and the image's own buttons, no text styles.
  await selectMedia(owner, img);
  for (const name of ['Başlık', 'Değiştir', 'İndir', 'Sola hizala', 'Ortala', 'Sağa hizala', 'Alternatif metin', 'Bağlantı ekle']) {
    await expect(toolbar(owner).getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect(toolbar(owner).getByRole('button', { name: 'Kalın' })).toHaveCount(0);

  await toolbar(owner).getByRole('button', { name: 'Başlık', exact: true }).click();
  await owner.getByRole('dialog', { name: 'Başlık' }).getByRole('textbox', { name: 'Başlık' }).fill('Göl kıyısı');
  await owner.keyboard.press('Enter');
  await expect(image.locator('figcaption')).toHaveText('Göl kıyısı');

  await selectMedia(owner, img);
  await toolbar(owner).getByRole('button', { name: 'Ortala', exact: true }).click();
  await expect(image).toHaveAttribute('data-text-alignment', 'center');
  await selectMedia(owner, img);
  await toolbar(owner).getByRole('button', { name: 'Alternatif metin', exact: true }).click();
  await owner.getByRole('dialog', { name: 'Alternatif metin' }).getByRole('textbox', { name: 'Alternatif metin' }).fill('Sakin bir göl');
  await owner.keyboard.press('Enter');
  await expect(img).toHaveAttribute('alt', 'Sakin bir göl');

  await selectMedia(owner, img);
  await toolbar(owner).getByRole('button', { name: 'Bağlantı ekle', exact: true }).click();
  await owner.getByRole('dialog', { name: 'Bağlantı ekle' }).getByRole('textbox', { name: 'Bağlantı ekle' }).fill('https://gol.example.test/rehber');
  await owner.keyboard.press('Enter');
  await expect(image.locator('a.ern-media-link')).toHaveAttribute('href', 'https://gol.example.test/rehber');

  const saved = await until(
    () => blocksOf(id),
    (b) => b.some((x) => x.type === 'image' && x.props.alt === 'Sakin bir göl' && x.props.link !== ''),
  );
  const stored = saved.find((b) => b.type === 'image')!;
  expect(stored.props).toMatchObject({ name: 'manzara.png', caption: 'Göl kıyısı', textAlignment: 'center', alt: 'Sakin bir göl', link: 'https://gol.example.test/rehber' });
  expect(Number(stored.props.previewWidth)).toBeGreaterThan(0);
  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(img).toHaveAttribute('alt', 'Sakin bir göl');
  await expect(image.locator('figcaption')).toHaveText('Göl kıyısı');
  await expect(image).toHaveAttribute('data-text-alignment', 'center');
  expect(Math.round((await image.locator('.ern-media-frame').boundingBox())!.width)).toBe(Math.round(Number(stored.props.previewWidth)));

  // "Değiştir" opens the file panel again for this block.
  await selectMedia(owner, img);
  await toolbar(owner).getByRole('button', { name: 'Değiştir', exact: true }).click();
  await expect(owner.getByRole('dialog', { name: 'Görsel ekle' })).toBeVisible();
  await owner.keyboard.press('Escape');
});

test('image full-screen and download', async () => {
  const id = await newPage('Tam ekran');
  const url = await upload(id, 'kuş.png', 'image/png', PNG);
  await write(id, `<image src="${url}" name="kuş.png" alt="Bir kuş"/>`);
  await open(owner, id);
  const image = blockEl(owner, 'image');
  await image.hover();
  await image.getByRole('button', { name: 'Tam ekran' }).click();
  const viewer = owner.getByRole('dialog', { name: 'Görsel görüntüleyici' });
  await expect(viewer.getByRole('img', { name: 'Bir kuş' })).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await image.hover();
  await image.getByRole('button', { name: 'Tam ekran' }).click();
  const download = owner.waitForEvent('download');
  await viewer.getByRole('link', { name: 'İndir' }).click();
  const d = await download;
  expect(d.suggestedFilename()).toBe('kuş.png');
  expect(readFileSync(await d.path())).toEqual(PNG);
  await viewer.getByRole('button', { name: 'Kapat' }).click();
  await expect(viewer).toHaveCount(0);
});

test('video and audio play controls render', async () => {
  const id = await newPage('Oynatıcılar');
  const video = await upload(id, 'klip.mp4', 'video/mp4', Buffer.from('not really a video'));
  const audio = await upload(id, 'ses.wav', 'audio/wav', wavBytes());
  await write(id, `<video src="${video}" name="klip.mp4"/>\n\n<audio src="${audio}" name="ses.wav"/>`);
  await open(owner, id);
  const v = blockEl(owner, 'video').locator('video');
  await expect(v).toHaveAttribute('src', video);
  await expect(v).toHaveAttribute('controls', '');
  const a = blockEl(owner, 'audio').locator('audio');
  await expect(a).toHaveAttribute('src', audio);
  await expect(a).toHaveAttribute('controls', '');
  // The audio is real: the browser reads its length.
  await expect.poll(() => a.evaluate((el: HTMLAudioElement) => el.duration)).toBeCloseTo(0.1, 2);
});

test('PDF shows an inline viewer', async ({ playwright }) => {
  const id = await newPage('Belgeli sayfa');
  const bytes = pdfBytes();
  const url = await upload(id, 'rapor.pdf', 'application/pdf', bytes);
  await write(id, `<pdf src="${url}" name="rapor.pdf"/>`);
  const served = owner.waitForResponse((r) => r.url().endsWith(url));
  await open(owner, id);
  const pdf = blockEl(owner, 'pdf');
  const frame = pdf.locator('iframe');
  await expect(frame).toHaveAttribute('src', url);
  await expect(frame).toHaveAttribute('title', 'rapor.pdf');
  const res = await served;
  expect(res.headers()['content-type']).toBe('application/pdf');
  expect(res.headers()['content-disposition']).toBe('inline');
  await expect(pdf.getByRole('link', { name: 'Aç' })).toHaveAttribute('href', url);
  const download = owner.waitForEvent('download');
  await pdf.getByRole('link', { name: 'İndir' }).click();
  expect(readFileSync(await (await download).path())).toEqual(bytes);

  // The PDF viewer itself, under the file's CSP (default-src 'none'; frame-ancestors 'self'):
  // the headless shell above has none (it downloads PDFs), so full Chromium (Playwright's
  // `chromium` channel, the engine of Chrome and Electron) opens the page. The viewer takes the
  // frame (its embedder page, not a download or an error page), in the block and opened alone.
  const full = await playwright.chromium.launch({ channel: 'chromium' });
  try {
    const fullCtx = await full.newContext({ locale: 'tr-TR', baseURL: new URL(owner.url()).origin, viewport: { width: 1280, height: 800 } });
    const viewer = await fullCtx.newPage();
    watch(viewer, 'viewer');
    const downloads: string[] = [];
    viewer.on('download', (d) => downloads.push(d.url()));
    await signInViaUi(viewer, OWNER);
    await open(viewer, id);
    const embedded = async (f: { content(): Promise<string> }) => /<body[^>]*background-color/.test(await f.content());
    await expect.poll(async () => {
      const f = viewer.frames().find((x) => x.url().endsWith(url));
      return f ? embedded(f) : false;
    }, { timeout: 15_000 }).toBe(true);
    await viewer.goto(url);
    await expect.poll(() => embedded(viewer.mainFrame()), { timeout: 15_000 }).toBe(true);
    expect(downloads).toEqual([]);
  } finally {
    await full.close();
  }
});

test('file block downloads the same bytes', async () => {
  const id = await newPage('Ekli sayfa');
  const bytes = Buffer.from('Bütçe;Tutar\nKira;1200\n', 'utf8');
  const url = await upload(id, 'bütçe.csv', 'text/csv', bytes);
  await write(id, `<file src="${url}" name="bütçe.csv"/>`);
  await open(owner, id);
  const file = blockEl(owner, 'file');
  await expect(file.getByTestId('file-row')).toContainText('bütçe.csv');
  await expect(file.getByTestId('file-row')).toContainText(/\d+ (bayt|B)/);
  const download = owner.waitForEvent('download');
  await file.getByRole('link', { name: 'İndir' }).click();
  const d = await download;
  expect(d.suggestedFilename()).toBe('bütçe.csv');
  expect(readFileSync(await d.path())).toEqual(bytes);
});

test('bookmark from a pasted URL against a local test page', async () => {
  const id = await newPage('Yer imli sayfa');
  await write(id, 'Okuma listesi:');
  await open(owner, id);
  let previews = 0;
  await owner.route('**/api/link-preview?**', async (route) => {
    const asked = new URL(route.request().url()).searchParams.get('url');
    if (asked !== 'https://bilgi.example.test/makale') return route.fallback();
    previews++;
    await route.fulfill({
      json: {
        url: asked,
        title: 'Göller üzerine bir makale',
        description: 'Tatlı su göllerinin kısa tarihi.',
        image: 'https://bilgi.example.test/kapak.png',
        icon: 'https://bilgi.example.test/favicon.png',
      },
    });
  });
  await owner.route('https://bilgi.example.test/*.png', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  const pasteUrl = async (url: string) => {
    await caretAtEnd(owner, 'Okuma listesi:');
    await bodyOf(owner).evaluate((el, u) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', u);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, url);
    await owner.getByRole('menu', { name: 'Yapıştırma seçenekleri' }).getByRole('menuitem', { name: 'Yer imi oluştur' }).click();
  };
  await pasteUrl('https://bilgi.example.test/makale');
  const card = bodyOf(owner).getByTestId('bookmark-card').first();
  await expect(card).toContainText('Göller üzerine bir makale');
  await expect(card).toContainText('Tatlı su göllerinin kısa tarihi.');
  await expect(card).toContainText('bilgi.example.test/makale');
  await expect(card.locator('img.ern-bookmark-image')).toHaveAttribute('src', 'https://bilgi.example.test/kapak.png');
  await expect(card).toHaveAttribute('href', 'https://bilgi.example.test/makale');
  const stored = await until(
    () => blocksOf(id),
    (b) => b.some((x) => x.type === 'bookmark' && x.props.title !== ''),
  );
  expect(stored.find((b) => b.type === 'bookmark')!.props).toEqual({
    url: 'https://bilgi.example.test/makale',
    title: 'Göller üzerine bir makale',
    description: 'Tatlı su göllerinin kısa tarihi.',
    image: 'https://bilgi.example.test/kapak.png',
    icon: 'https://bilgi.example.test/favicon.png',
  });
  // Asked once, not again on a reload.
  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(card).toContainText('Göller üzerine bir makale');
  expect(previews).toBe(1);

  // A local address: the Worker refuses it (422), and the card shows the bare address.
  await pasteUrl(`http://localhost:${PORT}/gizlilik`);
  const bare = bodyOf(owner).getByTestId('bookmark-card').filter({ hasText: `localhost:${PORT}/gizlilik` });
  await expect(bare).toBeVisible();
  await expect(bare).toHaveAttribute('href', `http://localhost:${PORT}/gizlilik`);
  await expect(bare.locator('img')).toHaveCount(0);

  // The slash item: an empty bookmark asks for the address.
  await caretAtEnd(owner, 'Okuma listesi:');
  await owner.keyboard.press('Enter');
  await slash(owner, 'yer imi', 'Yer imi');
  const input = bodyOf(owner).getByRole('textbox', { name: 'Yer imi' });
  await expect(input).toBeFocused();
  await input.fill('https://bilgi.example.test/makale');
  await bodyOf(owner).getByRole('button', { name: 'Yer imi oluştur' }).click();
  await expect(bodyOf(owner).getByTestId('bookmark-card')).toHaveCount(3);
  expect(previews).toBe(2);
});

test('icon picker: emoji search, random, Lucide icon with color, upload, link; sidebar and tab show it', async () => {
  const id = await newPage('Simgeli sayfa');
  await open(owner, id);
  await owner.locator('.page-header').hover();
  await owner.getByRole('button', { name: 'Simge ekle' }).click();
  const icon = owner.locator('.page-header').getByRole('button', { name: 'Simge', exact: true });
  await expect(icon).toBeVisible();
  const sidebarIcon = owner.getByTestId('sidebar').locator(`[data-testid="section-teamspaces"] [data-testid="page-row"][data-page-id="${id}"] .row-icon-glyph`).first();
  const tabIcon = owner.locator('[data-testid="tab"][aria-selected="true"] .tab-icon');
  const stored = async () => (await apiIn<{ page: { icon: string | null } }>(owner, 'GET', `/api/pages/${id}`)).page.icon;

  await icon.click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await expect(picker.getByRole('tab', { name: 'Emoji' })).toHaveAttribute('aria-selected', 'true');
  for (const t of ['Simgeler', 'Yükle', 'Bağlantı']) await expect(picker.getByRole('tab', { name: t })).toBeVisible();
  // The filter knows Turkish names.
  await picker.getByRole('searchbox', { name: 'Filtrele…' }).fill('roket');
  await picker.getByRole('option', { name: 'Roket', exact: true }).click();
  await expect(icon).toHaveText('🚀');
  await expect(sidebarIcon).toHaveText('🚀');
  await expect(tabIcon).toHaveText('🚀');
  await until(stored, (v) => v === '🚀');

  await icon.click();
  await picker.getByRole('button', { name: 'Rastgele' }).click();
  await until(stored, (v) => !!v && v !== '🚀');

  // Simgeler: a colour, then an icon.
  await icon.click();
  await picker.getByRole('tab', { name: 'Simgeler' }).click();
  await picker.getByRole('radio', { name: 'Mavi' }).click();
  await picker.getByRole('searchbox', { name: 'Filtrele…' }).fill('rocket');
  await picker.getByRole('option', { name: 'rocket', exact: true }).click();
  await until(stored, (v) => v === 'icon:rocket:blue');
  await expect(icon.locator('svg.ern-lucide')).toHaveAttribute('data-color', 'blue');
  await expect(sidebarIcon.locator('svg.ern-lucide')).toBeVisible();
  await expect(tabIcon.locator('svg.ern-lucide')).toBeVisible();

  // Yükle: an image of this page.
  await icon.click();
  await picker.getByRole('tab', { name: 'Yükle' }).click();
  await expect(picker).toContainText('280 × 280');
  const chooser = owner.waitForEvent('filechooser');
  await picker.getByRole('button', { name: 'Görsel yükle' }).click();
  await (await chooser).setFiles({ name: 'simge.png', mimeType: 'image/png', buffer: PNG });
  const fileIcon = await until(stored, (v) => !!v?.startsWith('file:'));
  expect(fileIcon).toMatch(new RegExp(`^file:${id}/[0-9a-f-]{36}$`));
  await expect(icon.locator('img')).toHaveAttribute('src', `/api/files/${fileIcon!.slice(5)}`);
  await expect(sidebarIcon.locator('img')).toHaveAttribute('src', `/api/files/${fileIcon!.slice(5)}`);
  await expect(tabIcon.locator('img')).toBeVisible();

  // Bağlantı: an https address; http is refused in the form.
  await owner.route('https://simge.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await icon.click();
  await picker.getByRole('tab', { name: 'Bağlantı' }).click();
  const link = picker.getByRole('textbox', { name: 'Bağlantı' });
  await link.fill('http://simge.example.test/logo.png');
  await owner.keyboard.press('Enter');
  await expect(picker.getByRole('alert')).toBeVisible();
  await link.fill('https://simge.example.test/logo.png');
  await owner.keyboard.press('Enter');
  await until(stored, (v) => v === 'url:https://simge.example.test/logo.png');
  await expect(sidebarIcon.locator('img')).toHaveAttribute('src', 'https://simge.example.test/logo.png');

  // Kaldır.
  await icon.click();
  await picker.getByRole('tab', { name: 'Emoji' }).click();
  await picker.getByRole('button', { name: 'Kaldır' }).click();
  await until(stored, (v) => v === null);
  await expect(icon).toHaveCount(0);
});

test('cover upload and link', async () => {
  const id = await newPage('Kapaklı medya');
  await open(owner, id);
  await owner.locator('.page-header').hover();
  await owner.getByRole('button', { name: 'Kapak ekle' }).click();
  const cover = owner.getByTestId('page-cover');
  await expect(cover).toBeVisible();
  const stored = async () => (await apiIn<{ page: { cover: string | null } }>(owner, 'GET', `/api/pages/${id}`)).page.cover;

  await cover.hover();
  await owner.getByRole('button', { name: 'Kapağı değiştir' }).click();
  const picker = owner.getByRole('dialog', { name: 'Kapak' });
  await expect(picker.getByRole('tab', { name: 'Galeri' })).toHaveAttribute('aria-selected', 'true');
  await picker.getByRole('tab', { name: 'Yükle' }).click();
  await expect(picker).toContainText('1500');
  const chooser = owner.waitForEvent('filechooser');
  await picker.getByRole('button', { name: 'Görsel yükle' }).click();
  await (await chooser).setFiles({ name: 'kapak.png', mimeType: 'image/png', buffer: PNG });
  const file = await until(stored, (v) => !!v?.startsWith('file:'));
  await expect(cover.locator('img')).toHaveAttribute('src', `/api/files/${file!.slice(5)}`);

  await owner.route('https://kapak.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await cover.hover();
  await owner.getByRole('button', { name: 'Kapağı değiştir' }).click();
  await picker.getByRole('tab', { name: 'Bağlantı' }).click();
  await picker.getByRole('textbox', { name: 'Bağlantı' }).fill('https://kapak.example.test/manzara.png');
  await owner.keyboard.press('Enter');
  await until(stored, (v) => v === 'url:https://kapak.example.test/manzara.png');
  await expect(cover.locator('img')).toHaveAttribute('src', 'https://kapak.example.test/manzara.png');
  await owner.reload();
  await expect(owner.getByTestId('page-cover').locator('img')).toHaveAttribute('src', 'https://kapak.example.test/manzara.png');
});

test('the icon picker makes no request outside the app origin', async () => {
  const id = await newPage('Dışarı istek yok');
  await open(owner, id);
  const origin = new URL(owner.url()).origin;
  const outside: string[] = [];
  const onRequest = (r: { url(): string }) => {
    const u = new URL(r.url());
    if (u.protocol !== 'data:' && u.protocol !== 'blob:' && u.origin !== origin) outside.push(r.url());
  };
  owner.on('request', onRequest);
  await owner.locator('.page-header').hover();
  await owner.getByRole('button', { name: 'Simge ekle' }).click();
  await owner.locator('.page-header').getByRole('button', { name: 'Simge', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await expect(picker.getByRole('option').first()).toBeVisible();
  // The named emoji data is there: the Turkish search filters it (the fixed fallback set has no names).
  await picker.getByRole('searchbox', { name: 'Filtrele…' }).fill('kalp');
  await expect(picker.getByRole('option', { name: 'Kırmızı kalp', exact: true })).toBeVisible();
  await expect.poll(() => picker.getByRole('option').count()).toBeLessThan(60);
  await expect(picker.getByRole('option', { name: '🚀' })).toHaveCount(0);
  await picker.getByRole('tab', { name: 'Simgeler' }).click();
  await expect(picker.locator('svg.ern-lucide').first()).toBeVisible();
  await picker.getByRole('searchbox', { name: 'Filtrele…' }).fill('star');
  await picker.getByRole('option', { name: 'star', exact: true }).click();
  await expect(owner.locator('.page-header svg.ern-lucide')).toBeVisible();
  owner.off('request', onRequest);
  expect(outside).toEqual([]);
});

test('an upload over the limit shows the file_too_large text', async () => {
  const id = await newPage('Büyük dosya');
  await open(owner, id);
  await bodyOf(owner).locator('.bn-inline-content').first().click();
  await slash(owner, 'dosya', 'Dosya');
  const panel = owner.getByRole('dialog', { name: 'Dosya ekle' });
  let posted = 0;
  owner.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/files')) posted++;
  });
  const chooser = owner.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Dosya seç' }).click();
  await (await chooser).setFiles({ name: 'büyük.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(21 * 1024 * 1024 + 1) });
  await expect(panel.getByRole('alert')).toHaveText('Dosya çok büyük (en çok 20 MB).');
  expect(posted).toBe(0);
  await owner.keyboard.press('Escape');
});

test('a click at the right end of a line above an image or a divider does not swallow typing', async () => {
  const id = await newPage('Atom tıklaması');
  const url = await upload(id, 'nokta.png', 'image/png', PNG);
  await write(id, ['Görselin üstü', `<image src="${url}" name="nokta.png" width="240"/>`, 'Ayracın üstü', '---', 'Son satır'].join('\n\n'));
  await open(owner, id);
  for (const [line, type] of [['Görselin üstü', 'image'], ['Ayracın üstü', 'divider']] as const) {
    const block = bodyOf(owner).locator('.bn-block-content', { hasText: line }).first();
    const box = (await block.boundingBox())!;
    // The last pixels at the right end of the line, just past its bottom edge: the top padding
    // of the atom block below, which used to select that block.
    await owner.mouse.click(box.x + box.width - 2, box.y + box.height + 1);
    await expect(blockEl(owner, type).locator('xpath=ancestor::*[contains(@class,"ProseMirror-selectednode")]')).toHaveCount(0);
    await owner.keyboard.type('xy');
    await expect(bodyOf(owner).locator('.bn-block-content', { hasText: `${line}xy` })).toHaveCount(1);
  }
});

test('after "/Sayfa" the caret is on a new empty line after the subpage', async () => {
  const id = await newPage('Sayfa imleci');
  await write(id, 'Birinci satır\n\nİkinci satır');
  await open(owner, id);
  await caretAtEnd(owner, 'Birinci satır');
  await owner.keyboard.press('Enter');
  await slash(owner, 'sayfa', 'Sayfa');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  await owner.keyboard.type('Yeni satır');
  const blocks = await until(
    () => blocksOf(id),
    (b) => b.some((x) => textOf(x) === 'Yeni satır'),
  );
  expect(blocks.map((b) => (b.type === 'subpage' ? 'subpage' : textOf(b)))).toEqual(['Birinci satır', 'subpage', 'Yeni satır', 'İkinci satır']);
  // Undo still takes the typing back first.
  await owner.keyboard.press(`${MOD}+z`);
  await expect(bodyOf(owner).locator('.bn-block-content', { hasText: 'Yeni satır' })).toHaveCount(0);
});

// Task 9 fix round 1.

test('a click on an already selected image keeps it selected, with its toolbar', async () => {
  const id = await newPage('İkinci tık');
  const url = await upload(id, 'göl.png', 'image/png', PNG);
  await write(id, `Üst satır\n\n<image src="${url}" name="göl.png"/>`);
  await open(owner, id);
  const img = blockEl(owner, 'image').locator('img');
  await img.click({ position: { x: 20, y: 20 } });
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  // Again on the same spot, at once (the browser counts it as a second click).
  await img.click({ position: { x: 20, y: 20 } });
  await owner.waitForTimeout(300);
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  await img.dblclick({ position: { x: 30, y: 30 } });
  await owner.waitForTimeout(300);
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  await expect(toolbar(owner).getByRole('button', { name: 'Başlık', exact: true })).toBeVisible();
});

test('the rename box shows a Lucide icon as an icon, not its stored value', async () => {
  const id = await newPage('Simgeli yeniden adlandırma', { icon: 'icon:rocket:blue' });
  await open(owner, id);
  const rowEl = owner.getByTestId('sidebar').locator(`[data-testid="section-teamspaces"] [data-testid="page-row"][data-page-id="${id}"] > .row`).first();
  await rowEl.hover();
  await rowEl.getByRole('button', { name: 'Sil, kopyala, yeniden adlandır ve daha fazlası', exact: true }).click();
  await owner.getByRole('menuitem', { name: 'Yeniden adlandır', exact: true }).click();
  const box = owner.getByRole('dialog', { name: 'Yeniden adlandır' });
  await expect(box.locator('svg.ern-lucide')).toBeVisible();
  await expect(box).not.toContainText('icon:');
  await owner.keyboard.press('Escape');
});

test('a dropped file over the limit shows the file_too_large text and leaves no empty block', async () => {
  const id = await newPage('Bırakılan dosya');
  await write(id, 'Bırakma satırı');
  await open(owner, id);
  const line = bodyOf(owner).locator('.bn-block-content', { hasText: 'Bırakma satırı' }).first();
  const box = (await line.boundingBox())!;
  await bodyOf(owner).evaluate((el, at) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(21 * 1024 * 1024 + 1)], 'büyük.png', { type: 'image/png' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
  }, { x: box.x + 20, y: box.y + box.height / 2 });
  await expect(owner.getByText('Dosya çok büyük (en çok 20 MB).')).toBeVisible();
  await expect(blockEl(owner, 'image')).toHaveCount(0);
});

test('a PDF from another site shows a link card with "Aç", not a frame', async () => {
  const id = await newPage('Dış PDF');
  await write(id, '<pdf src="https://belge.example.test/kılavuz.pdf" name="kılavuz.pdf"/>');
  await open(owner, id);
  const pdf = blockEl(owner, 'pdf');
  await expect(pdf.getByRole('link', { name: 'Aç' })).toHaveAttribute('href', 'https://belge.example.test/kılavuz.pdf');
  await expect(pdf).toContainText('kılavuz.pdf');
  await expect(pdf.locator('iframe')).toHaveCount(0);
  await expect(pdf.getByRole('link', { name: 'İndir' })).toHaveCount(0);
});

test('media links take https only, with the invalid-link text', async () => {
  const id = await newPage('Bağlantılı medya');
  await write(id, 'Medya satırı');
  await open(owner, id);
  await caretAtEnd(owner, 'Medya satırı');
  await owner.keyboard.press('Enter');
  await slash(owner, 'görsel', 'Görsel');
  const panel = owner.getByRole('dialog', { name: 'Görsel ekle' });
  await panel.getByRole('tab', { name: 'Bağlantı' }).click();
  await panel.getByRole('textbox', { name: 'Bağlantı' }).fill('http://resim.example.test/a.png');
  await owner.keyboard.press('Enter');
  await expect(panel.getByRole('alert')).toHaveText('Geçerli bir https bağlantısı yapıştırın.');
  await owner.route('https://resim.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await panel.getByRole('textbox', { name: 'Bağlantı' }).fill('https://resim.example.test/a.png');
  await owner.keyboard.press('Enter');
  await expect(blockEl(owner, 'image').locator('img')).toHaveAttribute('src', 'https://resim.example.test/a.png');
  // A stored http address (an AI or an import wrote it) is not loaded.
  const other = await newPage('Eski medya');
  await write(other, '<image src="http://resim.example.test/b.png" name="b.png"/>\n\n<image src="/api/files/../../auth/me" name="c.png"/>');
  await open(owner, other);
  await expect(blockEl(owner, 'image').locator('img')).toHaveCount(0);
});

test('icon picker keyboard: named options, arrows across categories, the tab stop follows, colours select on arrows', async () => {
  const id = await newPage('Klavye simgesi', { icon: '📋' });
  await open(owner, id);
  await owner.locator('.page-header').getByRole('button', { name: 'Simge', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await expect(picker.getByRole('option', { name: 'Roket', exact: true })).toBeAttached();
  const first = picker.getByRole('option').first();
  await first.focus();
  const focusedName = () => owner.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  // Down from the first row moves one row down, in the same column.
  const x0 = (await first.boundingBox())!.x;
  await owner.keyboard.press('ArrowDown');
  const down = owner.locator(':focus');
  expect(Math.round((await down.boundingBox())!.x)).toBe(Math.round(x0));
  // Into the next category: the column is kept even when the row above was short.
  for (let i = 0; i < 40; i++) await owner.keyboard.press('ArrowDown');
  const a = (await owner.locator(':focus').boundingBox())!;
  expect(Math.abs(a.x - x0)).toBeLessThan(2);
  // Tab away and back: the same option takes the focus again.
  const name = await focusedName();
  await owner.keyboard.press('Shift+Tab');
  await owner.keyboard.press('Tab');
  expect(await focusedName()).toBe(name);
  // Simgeler: arrows on the colours select them.
  await picker.getByRole('tab', { name: 'Simgeler' }).click();
  await picker.getByRole('radio', { name: 'Varsayılan' }).focus();
  await owner.keyboard.press('ArrowRight');
  await expect(picker.getByRole('radio', { name: 'Gri' })).toHaveAttribute('aria-checked', 'true');
  await expect(picker.getByRole('radio', { name: 'Gri' })).toBeFocused();
  await owner.keyboard.press('Escape');
});

test('an unknown Lucide name draws the page glyph', async () => {
  const id = await newPage('Bilinmeyen simge', { icon: 'icon:no-such-icon-xyz:blue' });
  await open(owner, id);
  await expect(owner.locator('.page-header .page-icon svg')).toBeVisible();
  await expect(owner.locator(`[data-testid="page-row"][data-page-id="${id}"] .row-icon-glyph svg`).first()).toBeVisible();
});

test('an upload answer of an unexpected shape shows the unexpected-error text', async () => {
  const id = await newPage('Tuhaf yanıt');
  await open(owner, id);
  await owner.route('**/api/files?**', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ status: 201, json: { file: { url: 'https://başka.example.test/x.png' } } }) : route.fallback(),
  );
  await owner.locator('.page-header').hover();
  await owner.getByRole('button', { name: 'Simge ekle' }).click();
  await owner.locator('.page-header').getByRole('button', { name: 'Simge', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await picker.getByRole('tab', { name: 'Yükle' }).click();
  const chooser = owner.waitForEvent('filechooser');
  await picker.getByRole('button', { name: 'Görsel yükle' }).click();
  await (await chooser).setFiles({ name: 'simge.png', mimeType: 'image/png', buffer: PNG });
  await expect(picker.getByRole('alert')).toHaveText('Beklenmeyen bir hata oluştu.');
  await owner.unroute('**/api/files?**');
  await owner.keyboard.press('Escape');
});

test('an image block pasted into another page gets its own copy, which outlives the first page', async () => {
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const from = await newPage('Kaynak sayfa');
  const to = await newPage('Hedef sayfa');
  const url = await upload(from, 'taşınan.png', 'image/png', PNG);
  await write(from, `Kaynak satırı\n\n<image src="${url}" name="taşınan.png"/>`);
  await write(to, 'Hedef satırı');
  await open(owner, from);
  await blockEl(owner, 'image').locator('img').click({ position: { x: 20, y: 20 } });
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  await owner.keyboard.press(`${MOD}+c`);
  await open(owner, to);
  await caretAtEnd(owner, 'Hedef satırı');
  await owner.keyboard.press('Enter');
  const copied = owner.waitForResponse((r) => r.url().endsWith('/api/files/copy') && r.status() === 201, { timeout: 10_000 });
  await owner.keyboard.press(`${MOD}+v`);
  await copied;
  const img = blockEl(owner, 'image').locator('img');
  await expect(img).toHaveAttribute('src', new RegExp(`^/api/files/${to}/[0-9a-f-]{36}$`));
  await until(() => blocksOf(to), (b) => b.some((x) => x.type === 'image' && String(x.props.url).startsWith(`/api/files/${to}/`)));
  // The first page is deleted for good: trashed, dated 31 days back in the local D1 (only this
  // page), then the daily cron runs at today's time and purges it with its files.
  await apiIn(owner, 'DELETE', `/api/pages/${from}`);
  backdateTrash(from, 31);
  const cron = await owner.request.get(`/cdn-cgi/handler/scheduled?time=${Date.now()}`);
  expect(cron.ok()).toBe(true);
  // The first page's file is gone (asked on purpose: the one 404 this spec expects).
  await expect.poll(() => owner.evaluate((u) => fetch(u, { method: 'HEAD', cache: 'no-store' }).then((r) => r.status), url)).toBe(404);
  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
});

// Task 9 fix round 2.

test('a press in the top padding of a selected image puts the caret on the line above', async () => {
  const id = await newPage('Seçili kenar');
  const url = await upload(id, 'göl.png', 'image/png', PNG);
  await write(id, `Kenarın üstü\n\n<image src="${url}" name="göl.png"/>`);
  await open(owner, id);
  await blockEl(owner, 'image').locator('img').click({ position: { x: 20, y: 20 } });
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  const box = (await blockEl(owner, 'image').boundingBox())!;
  await owner.mouse.click(box.x + box.width - 2, box.y + 1);
  await expect(selectedNode(owner, 'image')).toHaveCount(0);
  await owner.keyboard.type('xy');
  await expect(bodyOf(owner).locator('.bn-block-content', { hasText: 'Kenarın üstüxy' })).toHaveCount(1);
});

test('a second click on a selected linked image keeps it selected; a plain click on a bookmark card opens its page in a new tab', async () => {
  const id = await newPage('Bağlantılı seçim');
  const url = await upload(id, 'göl.png', 'image/png', PNG);
  await write(
    id,
    [
      `<image src="${url}" name="göl.png" link="https://gol.example.test/rehber"/>`,
      '<bookmark url="https://bilgi.example.test/makale" title="Göller"/>',
    ].join('\n\n'),
  );
  await open(owner, id);
  await ctx.route('https://bilgi.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Göller</title>' }));
  const popups: string[] = [];
  const onPopup = (p: Page) => void popups.push(p.url());
  owner.on('popup', onPopup);
  // A linked image: a plain click selects it, a second one keeps it selected, nothing opens.
  const img = blockEl(owner, 'image').locator('img');
  await img.click({ position: { x: 20, y: 20 } });
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  await img.click({ position: { x: 20, y: 20 } });
  await owner.waitForTimeout(300);
  await expect(selectedNode(owner, 'image')).toHaveCount(1);
  expect(popups).toEqual([]);
  // A bookmark card (Notion): a plain click opens its page in a new tab, while editing too.
  const opened = owner.waitForEvent('popup');
  await bodyOf(owner).getByTestId('bookmark-card').click({ position: { x: 20, y: 20 } });
  const tab = await opened;
  expect(tab.url()).toBe('https://bilgi.example.test/makale');
  await tab.close();
  owner.off('popup', onPopup);
  await ctx.unroute('https://bilgi.example.test/**');
});

test('icon picker: a click on an option resets the column arrows aim at', async () => {
  const id = await newPage('Sütun hedefi', { icon: '📋' });
  await open(owner, id);
  await owner.locator('.page-header').getByRole('button', { name: 'Simge', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await expect(picker.getByRole('option', { name: 'Roket', exact: true })).toBeAttached();
  await picker.getByRole('option').first().focus();
  await owner.keyboard.press('ArrowDown');
  // A click on an option in another column, then ↓: the move starts from the clicked column.
  const options = picker.getByRole('option');
  const target = options.nth(5 * 12 + 7);
  await target.scrollIntoViewIfNeeded();
  const x = (await target.boundingBox())!.x;
  await target.evaluate((el: HTMLElement) => el.focus());
  await target.dispatchEvent('mousedown');
  await owner.keyboard.press('ArrowDown');
  expect(Math.abs((await owner.locator(':focus').boundingBox())!.x - x)).toBeLessThan(2);
  await owner.keyboard.press('Escape');
});
