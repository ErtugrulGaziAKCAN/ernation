import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER } from './helpers';
import { phoneContext, phoneSignIn } from './phone-helpers';

// Mobile web plan, Phase 1: the shell on a phone (Chromium emulating a Pixel 7, 412 px wide). The
// project signs in as the owner of the run and works in its own teamspace; createWatch fails the
// run on any console error, CSP violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^phone 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let ts = '';

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(page, 'POST', '/api/teamspaces', { name: `Telefon Ekibi ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
});

test.afterAll(() => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('at 412 px the page has no horizontal overflow (scrollWidth ≤ innerWidth)', async () => {
  await page.goto('/');
  await expect(page.getByTestId('main')).toBeVisible();
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(innerWidth).toBe(412);
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
});

test('a focused input has a computed font-size ≥ 16px', async ({ browser }) => {
  // The sign-in form, as a signed-out phone sees it.
  const out = await phoneContext(browser);
  const anon = await out.newPage();
  watch(anon, 'phone');
  await anon.goto('/login');
  const input = anon.getByLabel('E-posta');
  await input.focus();
  const size = await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
  await out.close();
});
