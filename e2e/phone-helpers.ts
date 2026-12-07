import { devices, expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

// Shared by the phone specs (e2e/phone-*.spec.ts).

/**
 * A browser context shaped like a phone: the device of the running project (`phone`: Pixel 7;
 * `phone-webkit`: iPhone 14), Turkish by default. Never relies on a project's `use` reaching
 * `browser.newContext`.
 */
export async function phoneContext(browser: Browser, opts: { storageState?: string; locale?: string } = {}): Promise<BrowserContext> {
  const webkit = test.info().project.name === 'phone-webkit';
  const ctx = await browser.newContext({
    ...(webkit ? devices['iPhone 14'] : devices['Pixel 7']),
    locale: opts.locale ?? 'tr-TR',
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  });
  // Linux WebKit (the CI runner) drops a `Secure` cookie set over http://localhost, so the session the login
  // sets never reaches the next request. The live site is HTTPS, where Safari keeps it: on the test server
  // the auth responses hand their cookies over without the flag.
  if (webkit) {
    await ctx.route('**/auth/**', async (route) => {
      const res = await route.fetch({ maxRedirects: 0 });
      const headers = res.headersArray().filter((h) => h.name.toLowerCase() !== 'set-cookie');
      const cookies = res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie');
      if (cookies.length === 0) return route.fulfill({ response: res });
      const flat = Object.fromEntries(headers.map((h) => [h.name, h.value]));
      flat['set-cookie'] = cookies.map((h) => h.value.replace(/;\s*Secure/gi, '')).join('\n');
      return route.fulfill({ response: res, headers: flat });
    });
  }
  return ctx;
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
  // WebKit's menulist <select> ignores min-height and draws its own 23 px control (iOS shows a picker instead): on the
  // WebKit project a native select is left out; the real-iPhone check (plan Task 4.4) covers it.
  const webkit = test.info().project.name === 'phone-webkit';
  return scope.evaluate((root, { min, webkit }) => {
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"]')) {
      if (webkit && el.tagName === 'SELECT') continue;
      if ((el as HTMLButtonElement).disabled) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // A native checkbox or radio inside a label is hit through the label's row.
      const label = el.closest('label');
      if (label && /^(checkbox|radio)$/.test((el as HTMLInputElement).type)) {
        const lr = label.getBoundingClientRect();
        if (lr.height >= min - 0.5) continue;
      }
      if (r.width < min - 0.5 || r.height < min - 0.5)
        out.push(
          `${el.tagName.toLowerCase()} "${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''}" ${Math.round(r.width)}x${Math.round(r.height)}`,
        );
    }
    return out;
  }, { min, webkit });
}

/** Opens the sidebar when it is a drawer behind ☰ (a no-op while it is docked). */
export async function showSidebar(page: Page) {
  const sidebar = page.getByTestId('sidebar');
  const opener = page.getByRole('button', { name: /^Menüyü aç/ });
  // The drawer's sidebar is in the page but hidden while closed: only a visible one counts.
  await sidebar.filter({ visible: true }).or(opener).first().waitFor();
  if (await sidebar.isVisible()) return;
  await opener.click();
  await expect(sidebar).toBeVisible();
}

/** A touch swipe on `target` as Pointer Events (what ui/swipe.ts listens to): from `from` to `to` px offsets inside its box. */
export async function swipe(target: Locator, from: { x: number; y: number }, to: { x: number; y: number }) {
  await target.evaluate(
    (el, { from, to }) => {
      const r = el.getBoundingClientRect();
      const fire = (type: string, p: { x: number; y: number }) =>
        el.dispatchEvent(
          new PointerEvent(type, {
            pointerId: 7,
            pointerType: 'touch',
            isPrimary: true,
            bubbles: true,
            cancelable: true,
            clientX: r.x + p.x,
            clientY: r.y + p.y,
          }),
        );
      fire('pointerdown', from);
      fire('pointermove', { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
      fire('pointermove', to);
      fire('pointerup', to);
    },
    { from, to },
  );
}
