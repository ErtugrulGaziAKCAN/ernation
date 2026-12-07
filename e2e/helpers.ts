import { expect, type Locator, type Page } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The run's state folder (E2E_STATE, relative to the repo root; default e2e/.state), so parallel runs never share one. */
export const stateDir = () => (process.env.E2E_STATE ? join(__dirname, '..', process.env.E2E_STATE) : join(__dirname, '.state'));

// Shared by the e2e specs: the people of the run, API calls from inside a
// page, sign-in / join through the UI, sidebar locators and the watch on
// console errors and ≥ 400 answers.

export const OWNER = { email: 'sahip@ernation.test', name: 'Sahip Kişi', password: 'e2e-sifre-sahip-1' };
export const MEMBER = { email: 'uye@ernation.test', name: 'Üye Kişi', password: 'e2e-sifre-uye-1' };
export const SHOTS = process.env.SHOTS_DIR;

export const secret = () => /BOOTSTRAP_SECRET=(.*)/.exec(readFileSync(join(stateDir(), '.dev.vars'), 'utf8'))![1]!.trim();

/** A JSON API call from inside the page, so it carries the page's session cookie. */
export async function apiIn<T>(page: Page, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  return page.evaluate(
    async ({ method, path, body, headers }) => {
      const res = await fetch(path, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
      return data;
    },
    { method, path, body, headers },
  );
}

/** POST /api/files from inside the page (its session): the stored file's address, /api/files/<page>/<file>. */
export async function uploadIn(page: Page, pageId: string, name: string, mime: string, bytes: Buffer): Promise<string> {
  return page.evaluate(
    async ({ pageId, name, mime, b64 }) => {
      const body = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const res = await fetch(`/api/files?page=${pageId}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': mime }, body });
      if (res.status !== 201) throw new Error(`upload ${res.status}`);
      return ((await res.json()) as { file: { url: string } }).file.url;
    },
    { pageId, name, mime, b64: bytes.toString('base64') },
  );
}

/**
 * Records page errors, console errors (Content-Security-Policy violations among them) and every HTTP answer ≥ 400 as
 * "<who> <status> <METHOD> <path>". Answers matching `expected` are allowed,
 * and so is the browser's "Failed to load resource" line for their URLs.
 */
export function createWatch(expected: RegExp[]) {
  const errors: string[] = [];
  const badResponses: string[] = [];
  const allowedUrls = new Set<string>();
  const watch = (page: Page, who: string) => {
    // Every Content-Security-Policy violation (F8) is an error of the run: the page reports it as a
    // console error, so every spec's error check fails on it.
    void page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (e) =>
        console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI || '(inline)'} at ${e.sourceFile}:${e.lineNumber}`),
      ),
    );
    page.on('pageerror', (e) => errors.push(`${who} pageerror: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() < 400) return;
      const line = `${who} ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
      badResponses.push(line);
      if (expected.some((re) => re.test(line))) allowedUrls.add(r.url());
    });
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (m.text().startsWith('Failed to load resource') && allowedUrls.has(m.location().url)) return;
      // WebKit reports the viewport's `interactive-widget` key (read by Android Chrome, web/index.html) as an
      // unknown key: harmless, the rest of the viewport tag still applies.
      if (m.text().startsWith('Viewport argument key "interactive-widget" not recognized')) return;
      errors.push(`${who} console: ${m.text()} (${m.location().url})`);
    });
  };
  const unexpected = () => badResponses.filter((line) => !expected.some((re) => re.test(line)));
  return { watch, errors, badResponses, unexpected };
}

export async function joinViaUi(page: Page, url: string, who: { name: string; password: string }) {
  await page.goto(new URL(url).pathname + new URL(url).hash);
  await page.getByLabel('Adınız').fill(who.name);
  await page.getByLabel('Şifre', { exact: true }).fill(who.password);
  await page.getByLabel('Şifre (tekrar)').fill(who.password);
  await page.getByRole('button', { name: 'Katıl' }).click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
}

export async function signInViaUi(page: Page, who: { email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('E-posta').fill(who.email);
  await page.getByLabel('Şifre').fill(who.password);
  await page.getByRole('button', { name: 'Devam et' }).click();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
}

/**
 * The user switches to another tab and back to this one: the page goes hidden
 * and visible again, so its tree sync polls at once (web/src/shell/tree-sync.ts;
 * Playwright keeps every page focused, so a bare focus event is no change).
 */
export async function comeBack(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete (document as { visibilityState?: unknown }).visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

/**
 * Resolves once `page` has had no HTTP request in flight and sent none for `ms` (the live sockets do
 * not count): the window in which a request that should not happen would have shown, measured on
 * the page instead of a fixed sleep (P5-R83 M9).
 */
export async function networkQuiet(page: Page, ms = 750, timeout = 15_000): Promise<void> {
  let inflight = 0;
  let last = Date.now();
  const sent = () => ((inflight += 1), (last = Date.now()));
  const done = () => ((inflight = Math.max(0, inflight - 1)), (last = Date.now()));
  page.on('request', sent);
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  try {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (inflight === 0 && Date.now() - last >= ms) return;
      await page.waitForTimeout(50);
    }
    throw new Error(`the network never went quiet for ${ms} ms`);
  } finally {
    page.off('request', sent);
    page.off('requestfinished', done);
    page.off('requestfailed', done);
  }
}

export const sidebar = (page: Page) => page.getByTestId('sidebar');
const TREES = '[data-testid="section-teamspaces"], [data-testid="section-shared"], [data-testid="section-private"]';
/** A page row in the page trees (not its copies under Son açılanlar or Favoriler). */
export const row = (page: Page, title: string) => sidebar(page).locator(TREES).locator(`[data-testid="page-row"][data-title="${title}"]`);
/** Any row with that title anywhere in the sidebar. */
export const anyRow = (page: Page, title: string) => sidebar(page).locator(`[data-testid="page-row"][data-title="${title}"]`);
export const teamspaceRow = (page: Page, name: string) => sidebar(page).locator(`[data-testid="teamspace-row"][data-name="${name}"]`);
export const section = (page: Page, key: string) => sidebar(page).getByTestId(`section-${key}`);
export const titleBox = (page: Page) => page.getByTestId('page-title');
export const pageIdOf = (page: Page) => /\/p\/([0-9a-f-]{36})/.exec(page.url())![1]!;

export async function hoverClick(target: Locator, label: string) {
  await target.hover();
  await target.getByRole('button', { name: label, exact: true }).click();
}

/** Types a title into a freshly created page and waits until the sidebar shows it (saved). */
export async function typeTitle(page: Page, title: string) {
  await expect(titleBox(page)).toBeFocused();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/api/pages/') && r.ok());
  await page.keyboard.insertText(title);
  await saved;
  await expect(row(page, title).first()).toBeVisible();
}

/**
 * A "Büyük tablo" database of `n` rows "Satır 1…n" under `parent`, made as `who` through
 * POST …/rows, 20 rows a call (Plan 5 Task 5: the virtual table's large fixture). Its id.
 */
export async function seedLargeDatabase(who: Page, parent: { kind: string; id: string }, n: number): Promise<string> {
  const db = (await apiIn<{ page: { id: string } }>(who, 'POST', '/api/databases', { parent, title: 'Büyük tablo', properties: [{ name: 'Sayı', type: 'number' }] })).page.id;
  const props = (await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(who, 'GET', `/api/databases/${db}`)).database.schema.properties;
  const sayi = props.find((p) => p.name === 'Sayı')!.id;
  for (let i = 0; i < n; i += 20) {
    const rows = Array.from({ length: Math.min(20, n - i) }, (_, k) => ({ title: `Satır ${i + k + 1}`, values: { [sayi]: i + k + 1 } }));
    await apiIn(who, 'POST', `/api/databases/${db}/rows`, { rows });
  }
  return db;
}

export type RawSocket = { opened: boolean; code: number; reason: string; frames: number[][] };

/** A raw WebSocket to page `id`'s room from `page` (its session cookie), with `query`; sends `send` on open and closes after `ms`. */
export function rawSocket(page: Page, id: string, query: string, send: number[][], ms: number): Promise<RawSocket> {
  return page.evaluate(
    ({ url, send, ms }) =>
      new Promise<RawSocket>((resolve) => {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        let opened = false;
        const frames: number[][] = [];
        ws.onopen = () => {
          opened = true;
          for (const m of send) ws.send(new Uint8Array(m));
        };
        ws.onmessage = (e) => {
          if (typeof e.data !== 'string') frames.push([...new Uint8Array(e.data as ArrayBuffer)]);
        };
        ws.onclose = (e) => resolve({ opened, code: e.code, reason: e.reason, frames });
        setTimeout(() => ws.close(), ms);
      }),
    { url: `${new URL(page.url()).origin.replace(/^http/, 'ws')}/api/rooms/${id}${query}`, send, ms },
  );
}

/** The room's whole state of page `id`, read from `page` (signed in) over a raw socket with `query`: sync step 1 with an empty state vector, the updates of its step 2. */
export async function roomState(page: Page, id: string, query: string): Promise<Uint8Array[]> {
  const read = await rawSocket(page, id, query, [[0, 0, 1, 0]], 1_500);
  const out: Uint8Array[] = [];
  for (const f of read.frames) {
    const d = decoding.createDecoder(Uint8Array.from(f));
    if (decoding.readVarUint(d) === 0 && decoding.readVarUint(d) === 1) out.push(decoding.readVarUint8Array(d));
  }
  return out;
}
