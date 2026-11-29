import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWatch, OWNER, sidebar, SHOTS } from './helpers';

// Task 17: the AI connector's OAuth flow end to end in a real browser, the way
// the Claude app's custom connector goes through it: the client registers,
// the signed-out owner is sent to sign-in and back to ErNation's consent page,
// "İzin ver" sends a code to the client's redirect URI, the code becomes an
// access token, /mcp runs tools as the owner, and removing the app in
// Settings › Connections ends the connection at once.

// Deliberate ≥ 400 answers: the fresh context asks /auth/me while signed out.
const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

/**
 * A loopback redirect URI, allowed for native clients like Claude Code. It is on the dev
 * server itself, so the browser lands on the app (signed in) and the test reads the code.
 */
const REDIRECT = `http://localhost:${process.env.E2E_PORT ?? 8799}/e2e-callback`;
const CLIENT = 'E2E Ajan';

let ctx: BrowserContext;
let page: Page;
let accessToken = '';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await page.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    data: { jsonrpc: '2.0', id: 1, method, params },
  });
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  return { status: res.status(), body: text ? JSON.parse(line ? line.slice(5) : text) : null };
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  page = await ctx.newPage();
  watch(page, 'owner');
});

test.afterAll(async () => {
  await ctx.close();
});

test('register, sign in, allow on the consent page, exchange the code, call tools as the owner', async () => {
  const reg = await page.request.post('/register', {
    data: { client_name: CLIENT, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
  });
  expect(reg.status()).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const authorize = `/authorize?${new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'e2e-durum',
  })}`;

  // Signed out: the consent page sends the owner to sign in, then back.
  await page.goto(authorize);
  await expect(page).toHaveURL(/\/login\?next=%2Fauthorize/);
  await page.getByLabel('E-posta').fill(OWNER.email);
  await page.getByLabel('Şifre').fill(OWNER.password);
  await page.getByRole('button', { name: 'Devam et' }).click();

  await expect(page.getByRole('heading', { name: `${CLIENT} ErNation hesabınıza bağlanmak istiyor` })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`${CLIENT} wants to connect to your ErNation account`)).toBeVisible();
  await expect(page.getByText(OWNER.email)).toBeVisible();
  await expect(page.getByText('Erişim bu bilgisayardaki bir uygulamaya gönderilecek.')).toBeVisible();
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, 'task17-consent.png') });
  }
  const [redirected] = await Promise.all([
    page.waitForRequest((r) => r.url().startsWith(REDIRECT)),
    page.getByRole('button', { name: 'İzin ver · Allow' }).click(),
  ]);
  const callback = new URL(redirected.url());
  expect(callback.searchParams.get('state')).toBe('e2e-durum');
  expect(callback.searchParams.get('code')).toBeTruthy();

  const tok = await page.request.post('/token', {
    form: { grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: REDIRECT, client_id, code_verifier: verifier },
  });
  expect(tok.status()).toBe(200);
  accessToken = ((await tok.json()) as { access_token: string }).access_token;

  const self = await mcp(accessToken, 'tools/call', { name: 'get-self', arguments: {} });
  expect(self.status).toBe(200);
  expect(JSON.parse(self.body.result.content[0].text)).toMatchObject({ email: OWNER.email, connection: `${CLIENT} — OAuth` });
  const made = await mcp(accessToken, 'tools/call', { name: 'create-pages', arguments: { parent: { type: 'private' }, pages: [{ title: 'Bağlayıcıdan sayfa 🤖' }] } });
  expect(made.body.result.isError).toBe(false);
  // The new page reaches the owner's sidebar through the change log.
  await page.goto('/');
  await expect(sidebar(page).getByText('Bağlayıcıdan sayfa 🤖')).toBeVisible({ timeout: 15_000 });
});

test('Settings › Connections lists the app; removing it ends the connection at once', async () => {
  await sidebar(page).getByRole('button', { name: 'Ayarlar', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Ayarlar' });
  await settings.getByRole('tab', { name: 'Bağlantılar' }).click();
  const row = settings.locator(`[data-testid="connected-app-row"][data-name="${CLIENT}"]`);
  await expect(row).toBeVisible();
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task17-connected-apps.png') });
  await row.getByRole('button', { name: `Kaldır: ${CLIENT}` }).click();
  await expect(page.getByText('Uygulamanın bağlantısı kaldırıldı.')).toBeVisible();
  await expect(row).toHaveCount(0);
  expect((await mcp(accessToken, 'tools/list')).status).toBe(401);
});

test('no console errors and no unexpected error answers', async () => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
