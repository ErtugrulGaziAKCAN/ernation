import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER, signInViaUi } from './helpers';

// The web app's Content-Security-Policy (final fix wave F8, web/public/_headers): every page the
// static assets serve carries it, and the app works under it: the editor with KaTeX, Mermaid,
// Lucide icons and the emoji picker, the sign-in page with its Google button. Every spec's watch
// (helpers.ts) also fails on any `securitypolicyviolation`, so the PDF viewer, uploads, covers
// and the rest are held to it in their own specs; this one proves the listener sees one.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

let ctx: BrowserContext;
let owner: Page;

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

const POLICY = /script-src 'self';.*object-src 'none'; base-uri 'none';.*frame-ancestors 'none'/;

test('the app, its routes and the legal pages carry the policy; inline script does not run', async () => {
  for (const path of ['/', '/p/00000000-0000-4000-8000-000000000000', '/gizlilik.html', '/boot.js']) {
    const res = await owner.request.get(path);
    expect(res.headers()['content-security-policy'], path).toMatch(POLICY);
  }
  // The sign-in page (Google button) under the policy, then a script injected inline: blocked and reported.
  await owner.goto('/login');
  await expect(owner.getByRole('link', { name: /Google/ })).toBeVisible();
  const before = errors.length;
  const seen = owner.evaluate(
    () => new Promise<string>((resolve) => document.addEventListener('securitypolicyviolation', (e) => resolve(e.violatedDirective), { once: true })),
  );
  await owner.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.ernInline = true';
    document.head.append(s);
  });
  expect(await seen).toMatch(/^script-src/);
  expect(await owner.evaluate(() => (window as unknown as { ernInline?: boolean }).ernInline)).toBeUndefined();
  // The watch saw it (and the browser's own refusal line): those were on purpose.
  await expect.poll(() => errors.slice(before).some((e) => e.includes('CSP violation: script-src'))).toBe(true);
  errors.splice(before);
});

test('the editor works under the policy: equation, diagram, icons, emoji picker', async () => {
  await signInViaUi(owner, OWNER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `CSP ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Politika' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, {
    mode: 'replace',
    markdown: ['Denklem ve diyagram', '$$', 'e^{i\\pi} + 1 = 0', '$$', '```mermaid', 'graph TD; A-->B', '```', 'Son satır'].join('\n'),
  });
  await owner.goto(`/p/${id}`);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const body = owner.getByTestId('editor-body');
  await expect(body.getByTestId('equation').locator('.katex-display')).toBeVisible();
  await expect(body.getByTestId('mermaid')).toHaveAttribute('data-state', 'drawn', { timeout: 15_000 });
  await expect(body.getByTestId('mermaid').locator('svg')).toBeVisible();
  await expect(owner.getByTestId('sidebar').locator('svg.lucide').first()).toBeVisible();
  // The emoji picker (":" then a word) opens and inserts.
  await body.locator('.bn-inline-content', { hasText: 'Son satır' }).click();
  await owner.keyboard.press('End');
  await owner.keyboard.type(' :smile');
  const emoji = owner.locator('[aria-rowindex] .bn-frimousse-emoji').first();
  await expect(emoji).toBeVisible();
  await owner.keyboard.press('Enter');
  await expect(emoji).toBeHidden();
  await expect(body.locator('.bn-inline-content', { hasText: 'Son satır' })).toHaveText(/^Son satır \p{Extended_Pictographic}/u);
  expect(errors.filter((e) => e.includes('CSP'))).toEqual([]);
});
