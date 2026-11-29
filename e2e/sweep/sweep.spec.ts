import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { axeFindings, domFindings, type Finding, type Note } from './checks';
import { catalog, SCREENS, type Screen } from './screens';
import { SEED_FILE, stateFile, type Seed } from './seed';
import { CELLS, OUT, type Cell } from './matrix';

// The app-wide UI sweep (Plan 1 Task 18): every screen of screens.ts in every
// matrix cell (matrix.ts: light/dark × tr/en × sizes), each in a fresh
// browser context with the seeded person's session. Per screen: a full-page
// screenshot and the checks (console errors, unexpected ≥ 400 answers, text,
// overlap, reachability, axe). One test per cell; the cells run in parallel.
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
    await screen.open(page, { m: catalog(cell.lang), seed, cell: cell.id });
    await settle(page);
    const shot = `${screen.name}--${cell.id}.png`;
    await page.screenshot({ path: join(shotDir, shot), fullPage: true, animations: 'disabled' });
    result.shot = shot;
    const dom = await domFindings(page);
    findings.push(...dom.findings);
    result.ellipsis = dom.ellipsis;
    result.counted = dom.counted;
    findings.push(...(await axeFindings(page)));
  } catch (e) {
    findings.push({ check: 'open', detail: (e as Error).message.split('\n')[0]! });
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

for (const cell of CELLS) {
  test(`sweep ${cell.id}`, async ({ browser }) => {
    test.setTimeout(20 * 60_000);
    const seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Seed;
    const shotDir = join(OUT, 'shots');
    mkdirSync(shotDir, { recursive: true });
    mkdirSync(join(OUT, 'results'), { recursive: true });
    const results: ScreenResult[] = [];
    const only = process.env.SWEEP_SCREENS?.split(',');
    for (const screen of SCREENS.filter((s) => !only || only.includes(s.name))) {
      results.push(await openScreen(browser, cell, screen, seed, shotDir));
    }
    writeFileSync(join(OUT, 'results', `${cell.id}.json`), JSON.stringify(results, null, 2));
    const failed = results.flatMap((r) => r.findings.map((f) => `${r.screen} [${f.check}] ${f.detail}`));
    expect(failed, `${failed.length} findings in ${cell.id} (see e2e/.sweep/index.html)`).toEqual([]);
  });
}
