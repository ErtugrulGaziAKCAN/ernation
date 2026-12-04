import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiIn, createWatch, OWNER, SHOTS, sidebar, signInViaUi } from './helpers';

// Plan 7 Task 1: a new access token's capabilities (Settings › Bağlantılar, Notion's grouping)
// and what they let the token do on /api and /v1.

// A fresh context asks /auth/me while signed out (a deliberate 401).
const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;

const settings = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
async function openConnections(page: Page) {
  await sidebar(page).getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  await expect(settings(page)).toBeVisible();
  await settings(page).getByRole('tab', { name: 'Bağlantılar' }).click();
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
});

test.afterAll(async () => {
  await ctx.close();
});

test('Yetenekler: a read-only token is listed as "Salt okunur", reads through /v1 and /api, and every write is refused', async () => {
  await openConnections(owner);
  const win = settings(owner);
  const caps = win.getByTestId('token-capabilities');
  await expect(caps.getByRole('group', { name: 'İçerik' }).getByRole('checkbox')).toHaveCount(3);
  // Every capability is on by default, the user information radio on "E-postalı".
  for (const name of ['İçerik okuma', 'İçerik güncelleme', 'İçerik ekleme', 'Yorum okuma', 'Yorum ekleme']) await expect(caps.getByLabel(name)).toBeChecked();
  await expect(caps.getByRole('radiogroup', { name: 'Kullanıcı bilgisi' }).getByLabel('E-postalı')).toBeChecked();

  // Nothing chosen: the button stays disabled and says why.
  await win.getByLabel('Anahtar adı').fill('Atlas okuyucu');
  for (const name of ['İçerik okuma', 'İçerik güncelleme', 'İçerik ekleme', 'Yorum okuma', 'Yorum ekleme']) await caps.getByLabel(name).uncheck();
  await caps.getByLabel('Yok').check();
  await expect(caps.getByText('En az bir yetenek seçin.')).toBeVisible();
  await expect(win.getByRole('button', { name: 'Anahtar oluştur' })).toBeDisabled();

  await caps.getByLabel('İçerik okuma').check();
  await win.getByRole('button', { name: 'Anahtar oluştur' }).click();
  const field = win.getByTestId('new-token').getByRole('textbox');
  await expect(field).toHaveValue(/^ern_[A-Za-z0-9_-]{43}$/);
  const token = await field.inputValue();
  const row = win.locator('[data-testid="token-row"][data-label="Atlas okuyucu"]');
  await expect(row.getByTestId('token-caps')).toHaveText('Salt okunur');
  // The form is back to every capability for the next token.
  await expect(caps.getByLabel('İçerik güncelleme')).toBeChecked();
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await owner.screenshot({ path: join(SHOTS, 'settings-token-capabilities.png'), mask: [field] });
  }

  const bearer = { authorization: `Bearer ${token}` };
  const me = await owner.request.get('/v1/users/me', { headers: { ...bearer, 'notion-version': '2025-09-03' } });
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({ object: 'user', type: 'bot', name: 'Atlas okuyucu' });
  expect((await owner.request.get('/api/changes', { headers: bearer })).status()).toBe(200);
  const people = await owner.request.get('/v1/users', { headers: { ...bearer, 'notion-version': '2025-09-03' } });
  expect(people.status()).toBe(403);
  expect(await people.json()).toMatchObject({ object: 'error', code: 'restricted_resource', ernation_code: 'capability_missing' });
  const write = await owner.request.post('/api/pages', { headers: bearer, data: { title: 'Yazılamaz', parent: { kind: 'private', id: 'x' } } });
  expect(write.status()).toBe(403);
  expect(await write.json()).toMatchObject({ code: 'capability_missing', params: { capability: 'update_content' } });

  // A token with every capability says so; revoking both leaves the list as it was.
  await win.getByLabel('Anahtar adı').fill('Tam ajan');
  await win.getByRole('button', { name: 'Anahtar oluştur' }).click();
  await expect(win.locator('[data-testid="token-row"][data-label="Tam ajan"]').getByTestId('token-caps')).toHaveText('Tüm yetenekler');
  await win.getByRole('button', { name: 'İptal et: Tam ajan' }).click();
  await win.getByRole('button', { name: 'İptal et: Atlas okuyucu' }).click();
  await expect(win.locator('[data-testid="token-row"][data-label="Atlas okuyucu"]')).toHaveCount(0);
  expect((await owner.request.get('/api/changes', { headers: bearer })).status()).toBe(401);
  await owner.keyboard.press('Escape');
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('MCP query mode sql answers through the ernation-sql Worker (Plan 7 Task 8): a count and a sum over a new database', async () => {
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'private', id: me },
    title: 'SQL sayımı',
    properties: [{ name: 'Puan', type: 'number' }],
  });
  const db = made.page.id;
  const puan = made.database.schema.properties.find((p) => p.name === 'Puan')!.id;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Bir', values: { [puan]: 3 } }, { title: 'İki', values: { [puan]: 4 } }] });
  const { token, id: tokenId } = await apiIn<{ token: string; id: string }>(owner, 'POST', '/api/tokens', { label: 'SQL ajanı' });
  const res = await owner.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'query', arguments: { mode: 'sql', data_sources: [`collection://${db}`], query: `SELECT count(*), sum("Puan") FROM "collection://${db}"` } },
    },
  });
  expect(res.status()).toBe(200);
  const body = await res.text();
  const result = JSON.parse(body.includes('data: ') ? body.split('data: ').pop()! : body).result as { content: { text: string }[]; isError?: boolean };
  expect(result.isError ?? false, body).toBe(false);
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ rows: [[2, 7]], has_more: false });
  await apiIn(owner, 'DELETE', `/api/tokens/${tokenId}`);
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
