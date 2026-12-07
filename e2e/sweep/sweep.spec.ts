import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { axeFindings, domFindings, openFailureDetail, themeFindings, type Finding, type Note } from './checks';
import { catalog, ellipsisFor, SCREENS, sweptAt, type Screen } from './screens';
import { SEED_FILE, stateFile, type Seed } from './seed';
import { CELLS, OUT, type Cell } from './matrix';
import { sliceError, sliceScreens as screens, sliceTag, unknownScreens as unknown } from './select';

// The app-wide UI sweep (Plan 1 Task 18): every screen of screens.ts in every
// matrix cell (matrix.ts: light/dark × tr/en × sizes), each in a fresh
// browser context with the seeded person's session. Per screen: a full-page
// screenshot and the checks (console errors, unexpected ≥ 400 answers, text,
// overlap, reachability, axe). One test per cell; the cells run in parallel.
// SWEEP_SCREENS and SWEEP_SLICE narrow the screens (select.ts).
// summary.ts tiles the screenshots into e2e/.sweep/index.html.

export type ScreenResult = {
  screen: string;
  who: Screen['who'];
  cell: string;
  shot: string | null;
  ms: number;
  findings: Finding[];
  ellipsis: Note[];
  counted?: Awaited<ReturnType<typeof domFindings>>['counted'];
};

/** Signed out, every fresh context asks /auth/me once and gets 401. */
const ANON_EXPECTED = [/^401 GET \/auth\/me$/];

// No transitions or animations: a check or screenshot must not catch a colour mid-fade (theme.css
// hover fades, toasts sliding in). Applied before the app's first paint.
const STILL = `(() => {
  const s = document.createElement('style');
  s.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';
  if (document.documentElement) return document.documentElement.append(s);
  new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); document.documentElement.append(s); } }).observe(document, { childList: true });
})()`;

async function openScreen(browser: Browser, cell: Cell, screen: Screen, seed: Seed, shotDir: string): Promise<ScreenResult> {
  const started = Date.now();
  const ctx = await browser.newContext({
    viewport: { width: cell.width, height: cell.height },
    // A phone cell is a touch phone (the phone layout and touch affordances, as a Pixel 7 gets them).
    ...(cell.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: cell.width === 390 ? 3 : 2.625 } : {}),
    locale: cell.lang === 'tr' ? 'tr-TR' : 'en-US',
    colorScheme: cell.theme,
    storageState: screen.who === 'anon' ? undefined : stateFile(screen.who),
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await ctx.addInitScript(STILL);
  const page = await ctx.newPage();
  const findings: Finding[] = [];
  const expected = [...(screen.who === 'anon' ? ANON_EXPECTED : []), ...(screen.expected ?? [])];
  const allowedUrls = new Set<string>();
  // A Content-Security-Policy violation (F8) is a console finding of the screen.
  await page.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (e) =>
      console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI || '(inline)'} at ${e.sourceFile}:${e.lineNumber}`),
    ),
  );
  page.on('pageerror', (e) => findings.push({ check: 'console', detail: `pageerror: ${e.message}` }));
  page.on('response', (r) => {
    if (r.status() < 400) return;
    const line = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
    if (expected.some((re) => re.test(line))) allowedUrls.add(r.url());
    else findings.push({ check: 'http', detail: line });
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (msg.text().startsWith('Failed to load resource') && allowedUrls.has(msg.location().url)) return;
    findings.push({ check: 'console', detail: `${msg.text()} (${msg.location().url})` });
  });

  const result: ScreenResult = { screen: screen.name, who: screen.who, cell: cell.id, shot: null, ms: 0, findings, ellipsis: [] };
  try {
    // A phone cell reaches screens by steps written for the desktop layout: a missing control must fail the
    // screen in seconds (Playwright's actions wait for ever by default), not hold the whole cell.
    if (cell.phone) page.setDefaultTimeout(15_000);
    await screen.open(page, { m: catalog(cell.lang), seed, cell: cell.id, phone: cell.phone });
    await settle(page);
    findings.push(...(await themeFindings(page, cell.theme)));
    const shot = `${screen.name}--${cell.id}.png`;
    await page.screenshot({ path: join(shotDir, shot), fullPage: true, animations: 'disabled' });
    result.shot = shot;
    const dom = await domFindings(page, ellipsisFor(screen, cell.phone));
    findings.push(...dom.findings);
    // Every screen has text and controls; measuring none means the checks looked at nothing.
    if (dom.counted.text === 0) findings.push({ check: 'open', detail: 'no visible text was measured' });
    if (screen.allDisabled) {
      if (dom.counted.interactive > 0) findings.push({ check: 'open', detail: `${dom.counted.interactive} enabled controls on a screen that has none` });
    } else if (dom.counted.interactive === 0) findings.push({ check: 'open', detail: 'no visible control was measured' });
    result.ellipsis = dom.ellipsis;
    result.counted = dom.counted;
    findings.push(...(await axeFindings(page)));
  } catch (e) {
    findings.push({ check: 'open', detail: openFailureDetail((e as Error).message) });
    try {
      const shot = `${screen.name}--${cell.id}.png`;
      await page.screenshot({ path: join(shotDir, shot), fullPage: true });
      result.shot = shot;
    } catch {
      // no screenshot of a page that failed to open
    }
  }
  await ctx.close();
  result.ms = Date.now() - started;
  return result;
}

/** Fonts loaded and two frames painted (popovers place themselves in a layout effect). */
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

test.describe.configure({ mode: 'parallel' });

test('an open failure names why a locator failed, not only that it did', () => {
  const strict = [
    'expect(locator).toContainText(expected) failed',
    '',
    "Locator: getByTestId('row-properties').locator('[data-property=\"p\"]')",
    'Expected substring: "Web sitesi"',
    "Error: strict mode violation: getByTestId('row-properties').locator('[data-property=\"p\"]') resolved to 2 elements:",
    '    1) <div class="row-prop" data-property="p">…</div>',
  ].join('\n');
  expect(openFailureDetail(strict)).toBe(
    "expect(locator).toContainText(expected) failed: strict mode violation: getByTestId('row-properties').locator('[data-property=\"p\"]') resolved to 2 elements:",
  );
  expect(openFailureDetail('\u001b[31mTimeout 10000ms exceeded.\u001b[39m\nCall log:')).toBe('Timeout 10000ms exceeded.');
});

test('SWEEP_SCREENS names known screens', () => {
  expect(unknown, `unknown screens in SWEEP_SCREENS; known: ${SCREENS.map((s) => s.name).join(', ')}`).toEqual([]);
  expect(sliceError).toBeNull();
  expect(screens.length).toBeGreaterThan(0);
});

for (const cell of CELLS) {
  test(`sweep ${cell.id}`, async ({ browser }) => {
    test.setTimeout(40 * 60_000);
    const seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Seed;
    const shotDir = join(OUT, 'shots');
    mkdirSync(shotDir, { recursive: true });
    mkdirSync(join(OUT, 'results'), { recursive: true });
    const results: ScreenResult[] = [];
    expect(screens.length, 'no screen to sweep').toBeGreaterThan(0);
    for (const screen of screens) {
      if (sweptAt(screen, cell)) results.push(await openScreen(browser, cell, screen, seed, shotDir));
    }
    writeFileSync(join(OUT, 'results', `${cell.id}${sliceTag}.json`), JSON.stringify(results, null, 2));
    const failed = results.flatMap((r) => r.findings.map((f) => `${r.screen} [${f.check}] ${f.detail}`));
    expect(failed, `${failed.length} findings in ${cell.id} (see e2e/.sweep/index.html)`).toEqual([]);
  });
}
