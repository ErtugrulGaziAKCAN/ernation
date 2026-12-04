import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { apiIn, createWatch, MEMBER, sidebar, signInViaUi, stateDir } from './helpers';

// Plan 9 Task 3: Ayarlar › Çalışma alanı › Yedekler (the owner only) shows what the nightly backup
// tool reported, a backup alert in the owner's Inbox opens it, a member never sees it, and the
// permanent delete says the encrypted backups keep the page for up to 6 months. The tool's reports
// (POST /api/backup/report, backup key only) and the cron's alerts are the Worker tests'
// (backup-report.test.ts): here their rows are written into the run's local D1 (e2e/serve.mjs's
// `--persist-to`), as the report route and the watch write them.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^member 403 GET \/api\/backup\/status$/]);

// settings.spec.ts made İkinci Üye the owner (as import-lock.spec.ts and signup.spec.ts sign in).
const OWNER = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ownerId = '';
let memberId = '';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Runs `command` against the run's local D1. */
function sql(command: string) {
  const root = join(__dirname, '..');
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'), '--command', command],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
}

/** A `system` item for `userId` as the report route and the watch write it, with its `inbox_seq` move. */
function systemItem(userId: string, snippet: string, at: number) {
  sql(
    `INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at) VALUES ('${crypto.randomUUID()}', '${userId}', 'system', '', 'system', '${snippet}', ${at});
     UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id = '${userId}'`,
  );
}

const settings = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
const settingsRow = (page: Page) => sidebar(page).getByRole('button', { name: /^Ayarlar(, .+)?$/ });
const inboxRow = (page: Page) => sidebar(page).getByRole('button', { name: /^Gelen Kutusu(, .+)?$/ });
const inboxPanel = (page: Page) => page.getByRole('dialog', { name: 'Gelen Kutusu' });

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ownerId = (await apiIn<{ user: { id: string; role: string } }>(owner, 'GET', '/auth/me')).user.id;
  const me = (await apiIn<{ user: { id: string; role: string } }>(member, 'GET', '/auth/me')).user;
  memberId = me.id;
  expect(me.role).toBe('member');
  // What earlier specs sent them goes to the archive: their Inboxes start empty.
  await apiIn(owner, 'POST', '/api/inbox/archive', { scope: 'all', archived: true });
  await apiIn(member, 'POST', '/api/inbox/archive', { scope: 'all', archived: true });
  const now = Date.now();
  sql(
    `DELETE FROM backup_runs;
     INSERT INTO backup_runs (kind, ok, started_at, finished_at, manifest, bytes, files, code) VALUES
       ('nightly', 0, ${now - 30 * HOUR}, ${now - 29 * HOUR}, NULL, NULL, NULL, 'store_upload_failed'),
       ('nightly', 1, ${now - 4 * HOUR}, ${now - 3 * HOUR - 10 * 60_000}, 'gece-2026-12-04', 2500000000, 1234, NULL),
       ('drill', 1, ${now - 10 * DAY - HOUR}, ${now - 10 * DAY - 60_000}, NULL, NULL, NULL, NULL)`,
  );
});

test.afterAll(async () => {
  sql(`DELETE FROM backup_runs; DELETE FROM notifications WHERE kind = 'system'`);
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('the owner sees last backup, size and drill on Settings › Yedekler, next to Import', async () => {
  await settingsRow(owner).click();
  const win = settings(owner);
  await expect(win).toBeVisible();
  const nav = win.getByRole('tablist', { name: 'Ayarlar bölümleri' });
  await expect(nav.getByRole('tab')).toHaveText(['Hesabım', 'Tercihler', 'Bağlantılar', 'Genel', 'Kişiler', "Teamspace'ler", "Notion'dan taşıma", 'Yedekler']);
  await nav.getByRole('tab', { name: 'Yedekler' }).click();
  const panel = win.getByTestId('settings-backups');
  await expect(panel.getByRole('heading', { name: 'Yedekler' })).toBeVisible();
  await expect(panel.getByTestId('backups-last-ok')).toHaveText('3 saat önce · 2,5 GB · 1.234 dosya');
  // The failure is older than the last good night: history, shown as such.
  await expect(panel.getByTestId('backups-last-failure')).toHaveText('Son hata: store_upload_failed');
  await expect(panel.getByTestId('backups-last-failure')).not.toHaveClass(/settings-backups-failing/);
  await expect(panel).toContainText('Son geri yükleme provası');
  await expect(panel.getByTestId('backups-last-drill')).toHaveText('10 gün önce');
  await expect(panel.getByTestId('backups-time-travel')).toHaveText('Zaman yolculuğu: son 7 günün herhangi bir dakikasına dönülebilir. Adımlar: docs/YEDEK.md §1');
  await expect(panel.getByTestId('backups-not-set-up')).toHaveCount(0);
  await owner.keyboard.press('Escape');
  await expect(win).toBeHidden();
});

test('a backup_stale Inbox item opens Settings › Yedekler', async () => {
  systemItem(ownerId, 'backup_stale:37', Date.now());
  await owner.reload();
  await expect(inboxRow(owner)).toHaveAccessibleName('Gelen Kutusu, 1 okunmamış', { timeout: 15_000 });
  await inboxRow(owner).click();
  const box = inboxPanel(owner);
  await expect(box).toBeVisible();
  const group = box.locator('[data-testid="inbox-group"][data-page="system"]');
  await expect(group).toHaveAccessibleName('Yedekler');
  const item = group.locator('[data-testid="inbox-item"][data-kind="system"]');
  await expect(item).toHaveCount(1);
  await expect(item.getByTestId('inbox-open')).toHaveText('Gece yedeği 37 saattir alınamadı.');
  await expect(item).toHaveAttribute('data-read', 'false');
  await item.getByTestId('inbox-open').click();
  const win = settings(owner);
  await expect(win).toBeVisible();
  await expect(win.getByRole('tab', { name: 'Yedekler' })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByTestId('settings-backups')).toBeVisible();
  // Opening it marked it read.
  await expect(inboxRow(owner)).toHaveAccessibleName('Gelen Kutusu', { timeout: 15_000 });
  await owner.keyboard.press('Escape');
  await expect(win).toBeHidden();
});

test('a member does not see the section, even when it is opened by its tab name', async () => {
  // An alert left from when they were an owner: the server no longer lists or counts it (review round 1, finding 5).
  systemItem(memberId, 'drill_due:36', Date.now());
  await member.reload();
  await expect(sidebar(member)).toBeVisible();
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu');
  const listed = await apiIn<{ items: { kind: string }[] }>(member, 'GET', '/api/inbox');
  expect(listed.items.filter((i) => i.kind === 'system')).toEqual([]);
  // A list that still carries it (one loaded before the demotion; staged here) opens Ayarlar by the
  // tab's name: a member gets Hesabım, and no status is asked for.
  const now = Date.now();
  const staged = {
    id: '00000000-0000-4000-8000-0000000000aa', kind: 'system', page: null, thread_id: null, comment_id: null, block_id: null, property_id: null,
    property_name: null, actor: null, snippet: 'drill_due:36', created_at: now, read: false, archived: false, resolved: false, can_reply: false,
  };
  await member.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items: [staged], unread: 1, next_cursor: null } }));
  await member.route('**/api/inbox/read', (route) => route.fulfill({ json: { ok: true } }));
  let asked = false;
  member.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/backup/status') asked = true;
  });
  await inboxRow(member).click();
  const item = inboxPanel(member).locator('[data-testid="inbox-item"][data-kind="system"]');
  await expect(item.getByTestId('inbox-open')).toHaveText('Yedekten geri yükleme provası 36 gündür yapılmadı.');
  await item.getByTestId('inbox-open').click();
  const win = settings(member);
  await expect(win).toBeVisible();
  const nav = win.getByRole('tablist', { name: 'Ayarlar bölümleri' });
  await expect(nav.getByRole('tab', { name: 'Yedekler' })).toHaveCount(0);
  await expect(nav.getByRole('tab', { name: "Notion'dan taşıma" })).toHaveCount(0);
  await expect(nav.getByRole('tab', { name: 'Hesabım' })).toHaveAttribute('aria-selected', 'true');
  await expect(win.getByTestId('settings-account')).toBeVisible();
  await expect(win.getByTestId('settings-backups')).toHaveCount(0);
  expect(asked).toBe(false);
  await member.unroute(/\/api\/inbox(\?.*)?$/);
  await member.unroute('**/api/inbox/read');
  await member.keyboard.press('Escape');
  // The server agrees: the status is the owner's.
  const status = await member.evaluate(async () => {
    const res = await fetch('/api/backup/status');
    return { status: res.status, body: await res.json() };
  });
  expect(status).toEqual({ status: 403, body: { error: expect.any(String), code: 'forbidden' } });
});

test('the permanent-delete dialog says backups keep the page for up to 6 months', async () => {
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Yedek ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Yedekte kalan sayfa' })).page.id;
  await apiIn(owner, 'DELETE', `/api/pages/${id}`);
  await owner.goto('/');
  await sidebar(owner).getByRole('button', { name: 'Çöp kutusu', exact: true }).click();
  const item = owner.locator('[data-testid="trash-item"]', { hasText: 'Yedekte kalan sayfa' });
  await item.getByRole('button', { name: 'Kalıcı olarak sil' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Kalıcı olarak silinsin mi?' });
  await expect(confirm).toContainText('“Yedekte kalan sayfa” ve altındaki her şey kalıcı olarak silinecek. Bu işlem geri alınamaz.');
  await expect(confirm.getByTestId('purge-confirm-backups')).toHaveText('Şifreli yedeklerde en çok 6 ay kalır; geri yükleme o geceye döner.');
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toHaveCount(0);
  await apiIn(owner, 'POST', `/api/pages/${id}/restore`, {});
});

test("the Import tab's Bakım help points to Settings › Yedekler", async () => {
  // Plan 8 Task 12's "Bakım › Odaları D1'den yeniden yükle" (data-testid import-maintenance) is not on
  // this branch yet (p9-task3 is cut from plan-09-backup, Plan 8 Tasks 11–12 excluded). Its help text
  // takes `settings.importer.backupsHint` when Task 12 merges; this test runs from then on.
  test.fixme(true, 'Plan 8 Task 12 (the Bakım section) has not merged into this branch');
  await settingsRow(owner).click();
  await settings(owner).getByRole('tab', { name: "Notion'dan taşıma" }).click();
  await expect(settings(owner).getByTestId('import-maintenance')).toContainText('Yedekten geri dönüş için: Ayarlar › Yedekler.');
});
