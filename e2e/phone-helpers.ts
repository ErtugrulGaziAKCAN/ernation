import { devices, expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

// Shared by the phone specs (e2e/phone-*.spec.ts).

/**
 * A browser context shaped like a phone: the device of the running project (`phone`: Pixel 7;
 * `phone-webkit`: iPhone 14), Turkish by default. Never relies on a project's `use` reaching
 * `browser.newContext`.
 */
export async function phoneContext(browser: Browser, opts: { storageState?: string; locale?: string } = {}): Promise<BrowserContext> {
  const device = test.info().project.name === 'phone-webkit' ? devices['iPhone 14'] : devices['Pixel 7'];
  return browser.newContext({ ...device, locale: opts.locale ?? 'tr-TR', ...(opts.storageState ? { storageState: opts.storageState } : {}) });
}

/** Signs in through the login form and waits for the app's main area (the sidebar is a drawer on a phone). */
export async function phoneSignIn(page: Page, who: { email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('E-posta').fill(who.email);
  await page.getByLabel('Şifre').fill(who.password);
  await page.getByRole('button', { name: 'Devam et' }).click();
  await expect(page.getByTestId('main')).toBeVisible({ timeout: 15_000 });
}

/** Names of the visible, enabled buttons, links and inputs in `scope` whose box is under `min` × `min` CSS px. */
export async function smallTargets(scope: Locator, min = 44): Promise<string[]> {
  return scope.evaluate((root, min) => {
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"]')) {
      if ((el as HTMLButtonElement).disabled) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width < min - 0.5 || r.height < min - 0.5) out.push(`${el.tagName.toLowerCase()} "${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  }, min);
}
