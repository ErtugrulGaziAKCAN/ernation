import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createWatch, signInViaUi } from './helpers';

// Task 4 of plan 2: self sign-up end to end. A stranger creates an account and
// waits for approval, the owner approves or rejects it under Ayarlar › Kişiler ›
// Katılma istekleri, closing sign-up shows the closed message, and the privacy and
// terms pages load without a session. Runs after mcp.spec.ts. settings.spec.ts left the
// first owner a member and made İkinci Üye (from share.spec.ts) the owner: this spec signs in as that owner.
const OWNER = { email: 'uye2@ernation.test', name: 'İkinci Üye', password: 'e2e-sifre-uye-2' };

// Deliberate answers: strangers ask /auth/me signed out; a closed sign-up answers 403.
const { watch, errors, unexpected } = createWatch([/^stranger 401 GET \/auth\/me$/, /^stranger 403 POST \/auth\/signup$/, /^owner 401 GET \/auth\/me$/, /^public 404 GET \/favicon\.ico$/]);

test.describe.configure({ mode: 'serial' });

const PASSWORD = 'e2e-sifre-yabanci-1';
const person = (n: number) => ({ name: `Yabancı Kişi ${n}`, email: `yabanci${n}@ernation.test`, password: PASSWORD });

let ownerCtx: BrowserContext;
let owner: Page;

async function stranger(browser: Browser, who: { name: string; email: string; password: string }) {
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  watch(page, 'stranger');
  await page.goto('/login');
  await page.getByRole('link', { name: 'Hesap oluştur' }).click();
  await expect(page).toHaveURL(/\/signup$/);
  await fillSignup(page, who);
  return { ctx, page };
}

async function fillSignup(page: Page, who: { name: string; email: string; password: string }) {
  await page.getByLabel('Adınız').fill(who.name);
  await page.getByLabel('E-posta').fill(who.email);
  await page.getByLabel('Şifre', { exact: true }).fill(who.password);
  await page.getByRole('button', { name: 'Hesap oluştur' }).click();
}

/** The Ayarlar row with the request badge (the count is in its name) opens Kişiler › Katılma istekleri. */
async function requests(page: Page) {
  await page.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar, \d+ bekleyen katılma isteği$/ }).click({ timeout: 20_000 });
  const win = page.getByRole('dialog', { name: 'Ayarlar' });
  await expect(win.getByRole('tab', { name: 'Kişiler', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByRole('tab', { name: /^Katılma istekleri/ })).toHaveAttribute('aria-selected', 'true');
  return win;
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
});
test.afterAll(async () => {
  await ownerCtx.close();
});

test("a stranger signs up, sees the waiting screen, owner approves, stranger's page reload shows the app", async ({ browser }) => {
  const who = person(1);
  const { ctx, page } = await stranger(browser, who);
  await expect(page.getByRole('heading', { name: 'Onay bekleniyor' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('sidebar')).toHaveCount(0);

  // The owner's sidebar learns of the request (a badge on Ayarlar) on its next tree poll.
  const win = await requests(owner);
  const row = win.locator('[data-testid="signup-row"]', { hasText: who.email });
  await expect(row).toBeVisible();
  await expect(row).toContainText('E-posta doğrulanmadı');
  await row.getByRole('button', { name: 'Onayla' }).click();
  await expect(row).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  await ctx.close();
  await owner.keyboard.press('Escape');
});

test('owner rejects and the stranger is sent to login', async ({ browser }) => {
  const who = person(2);
  const { ctx, page } = await stranger(browser, who);
  await expect(page.getByRole('heading', { name: 'Onay bekleniyor' })).toBeVisible({ timeout: 20_000 });

  const win = await requests(owner);
  const row = win.locator('[data-testid="signup-row"]', { hasText: who.email });
  await row.getByRole('button', { name: 'Reddet' }).click();
  await owner.getByRole('dialog', { name: 'İstek reddedilsin mi?' }).getByRole('button', { name: 'Reddet' }).click();
  await expect(row).toHaveCount(0);
  await expect(win.getByText('Bekleyen istek yok.')).toBeVisible();

  await page.getByRole('button', { name: 'Yeniden dene' }).click();
  await expect(page).toHaveURL(/\/login/);
  await ctx.close();
  await owner.keyboard.press('Escape');
});

test('closed sign-up shows the closed message', async ({ browser }) => {
  await owner.keyboard.press('Escape');
  await owner.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  const win = owner.getByRole('dialog', { name: 'Ayarlar' });
  await win.getByRole('tab', { name: 'Genel', exact: true }).click();
  const toggle = win.getByRole('switch', { name: 'Herkes katılma isteği gönderebilir' });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(win.getByText('Yalnız davetle katılınır.')).toBeVisible();

  const { ctx, page } = await stranger(browser, person(3));
  await expect(page.getByRole('alert')).toContainText('yalnız davetle katılım kabul ediyor');
  await ctx.close();

  await toggle.click();
  await expect(toggle).toBeChecked();
});

test('/gizlilik and /kosullar load without a session and contain both languages', async ({ browser }) => {
  const ctx = await browser.newContext({ locale: 'tr-TR' });
  const page = await ctx.newPage();
  watch(page, 'public');
  for (const [path, tr, en] of [
    ['/gizlilik', 'Gizlilik', 'Privacy'],
    ['/kosullar', 'Koşullar', 'Terms'],
  ] as const) {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.locator('#root')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: new RegExp(tr) })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: new RegExp(en) })).toBeVisible();
    await expect(page.locator('a[href="https://github.com/ErtugrulGaziAKCAN/ernation/issues"]').first()).toBeVisible();
  }
  // The home page links both without JavaScript (Google's consent-screen check reads the static HTML).
  const home = await (await page.request.get('/')).text();
  expect(home).toMatch(/<noscript>[\s\S]*href="\/gizlilik"[\s\S]*href="\/kosullar"[\s\S]*<\/noscript>/);
  await ctx.close();
});

test('a Google refusal shows in a browser that is already signed in, with a link on to the workspace', async () => {
  // The Worker sends a refused Google sign-in to /login?error=<code>; a session must not hide it.
  await owner.goto('/login?error=google-hata&next=%2F');
  await expect(owner.getByRole('alert')).toHaveText('Google ile giriş yapılamadı. Yeniden deneyin.');
  await expect(owner.getByRole('heading', { name: 'Giriş tamamlanamadı' })).toBeVisible();
  await expect(owner).toHaveURL(/\/login\?error=google-hata/);
  await owner.getByRole('link', { name: 'Çalışma alanına dön' }).click();
  await expect(owner).toHaveURL(/\/$/);
  await expect(owner.getByTestId('sidebar')).toBeVisible();
  // The sign-up page too; without an error a signed-in visit still moves on at once.
  await owner.goto('/signup?error=kayit-kapali');
  await expect(owner.getByRole('alert')).toHaveText('Bu çalışma alanı şu an yalnız davetle katılım kabul ediyor.');
  await owner.getByRole('link', { name: 'Çalışma alanına dön' }).click();
  await expect(owner.getByTestId('sidebar')).toBeVisible();
  await owner.goto('/login');
  await expect(owner).toHaveURL(/\/$/);
  await expect(owner.getByTestId('sidebar')).toBeVisible();
});

test('signed out, a Google refusal on the sign-up page shows there', async ({ browser }) => {
  const ctx = await browser.newContext({ locale: 'tr-TR' });
  const page = await ctx.newPage();
  watch(page, 'stranger');
  await page.goto('/signup?error=kayit-sinirli');
  await expect(page.getByRole('alert')).toHaveText('Çok fazla kayıt isteği var; daha sonra deneyin.');
  await expect(page.getByLabel('Adınız')).toBeVisible();
  await ctx.close();
});

test('in the desktop app the Google button hands sign-in to the system browser', async ({ browser }) => {
  // The bridge of desktop/src/preload.js, recording the calls instead of opening a browser;
  // `opened` is what the shell answers (true: the browser opened).
  const desktopPage = async (path: string, opened: boolean | null) => {
    const ctx = await browser.newContext({ locale: 'tr-TR' });
    await ctx.addInitScript((answer) => {
      const w = window as unknown as { ernationDesktop: unknown; googleCalls: number; cancelCalls: number };
      w.googleCalls = 0;
      w.cancelCalls = 0;
      w.ernationDesktop = {
        version: '0.1.0',
        platform: 'darwin',
        onUpdate: () => () => {},
        installUpdate: async () => null,
        checkUpdate: async () => null,
        googleSignIn: async () => {
          w.googleCalls += 1;
          return answer;
        },
        googleCancel: async () => {
          w.cancelCalls += 1;
        },
      };
    }, opened);
    const page = await ctx.newPage();
    watch(page, 'stranger');
    await page.goto(path);
    return { ctx, page };
  };
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { googleCalls: number }).googleCalls);
  const cancels = (page: Page) => page.evaluate(() => (window as unknown as { cancelCalls: number }).cancelCalls);
  for (const path of ['/login', '/signup']) {
    const { ctx, page } = await desktopPage(path, true);
    await expect(page.getByRole('status')).toHaveCount(0);
    await page.getByRole('link', { name: 'Google ile devam et' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    expect(await calls(page)).toBe(1);
    await ctx.close();
  }
  // The wait offers Tekrar dene (the browser again) and Vazgeç; after 5 minutes it says the browser did not answer.
  {
    const { ctx, page } = await desktopPage('/login', true);
    await page.clock.install();
    await page.getByRole('link', { name: 'Google ile devam et' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    await page.getByRole('button', { name: 'Tekrar dene' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    expect(await calls(page)).toBe(2);
    expect(await cancels(page)).toBe(0); // Tekrar dene: the shell supersedes the earlier attempt itself
    await page.getByRole('button', { name: 'Vazgeç' }).click();
    await expect(page.getByRole('status')).toHaveCount(0);
    expect(await cancels(page)).toBe(1); // the shell and the server drop the abandoned attempt
    await expect(page.getByRole('button', { name: 'Tekrar dene' })).toHaveCount(0);
    await page.getByRole('link', { name: 'Google ile devam et' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    await page.clock.fastForward('05:00');
    await expect(page.getByRole('alert')).toHaveText('Tarayıcıdan yanıt gelmedi. Giriş tamamlanmadıysa tekrar deneyin.');
    await expect(page.getByRole('status')).toHaveCount(0);
    expect(await cancels(page)).toBe(2);
    await page.getByRole('button', { name: 'Tekrar dene' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await calls(page)).toBe(4);
    await ctx.close();
  }
  // A password sign-in during the wait gives the Google attempt up (the shell then ignores its hand-back).
  {
    const { ctx, page } = await desktopPage('/login', true);
    await page.getByRole('link', { name: 'Google ile devam et' }).click();
    await expect(page.getByRole('status')).toHaveText('Tarayıcında devam et…');
    await page.getByLabel('E-posta').fill(OWNER.email);
    await page.getByLabel('Şifre').fill(OWNER.password);
    expect(await cancels(page)).toBe(0);
    await page.getByRole('button', { name: 'Devam et' }).click();
    await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
    expect(await cancels(page)).toBe(1);
    await ctx.close();
  }
  // The shell could not open the browser (false), or refused the page (null): an error, no hint.
  for (const answer of [false, null]) {
    const { ctx, page } = await desktopPage('/login', answer);
    await page.getByRole('link', { name: 'Google ile devam et' }).click();
    await expect(page.getByRole('alert')).toHaveText('Beklenmeyen bir hata oluştu.');
    await expect(page.getByRole('status')).toHaveCount(0);
    expect(await calls(page)).toBe(1);
    await ctx.close();
  }
  // In a browser it stays a plain link to the Google flow.
  const ctx = await browser.newContext({ locale: 'tr-TR' });
  const page = await ctx.newPage();
  watch(page, 'stranger');
  await page.goto('/login');
  await expect(page.getByRole('link', { name: 'Google ile devam et' })).toHaveAttribute('href', '/auth/google/start?next=%2F');
  await ctx.close();
});

test('no unexpected errors', () => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});
