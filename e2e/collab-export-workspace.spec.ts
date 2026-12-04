import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, signInViaUi } from './helpers';

// Plan 9 Task 7: the whole-workspace export. Ayarlar › Çalışma alanı › Genel › "Çalışma alanını
// dışa aktar" (the owner only) downloads every page the owner can open as Markdown and CSV in ZIP
// parts named ErNation-YYYY-MM-DD-parca-<n>-<total>.zip (this browser has no folder picker: the
// spec removes showDirectoryPicker, so the parts are downloaded). A member's unshared private
// page, a private teamspace the owner is not in and a template are never in it; a member has no
// entry, and the plan route refuses them.

const { watch, errors, unexpected } = createWatch([
  /^(owner|member) 401 GET \/auth\/me$/,
  // Provoked below: the member asks for the owner's plan.
  /^member 403 POST \/api\/export\/workspace\/plan$/,
]);

test.describe.configure({ mode: 'serial' });

// The workspace owner after the shell → … → signup chain: settings.spec.ts makes İkinci Üye an owner
// and "Sahip Kişi" steps down to member (import-lock.spec.ts signs in the same way).
const OWNER = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
const tag = Date.now().toString(36);
const names = {
  teamspace: `Tüm Alan ${tag}`,
  shared: `Ortak sayfa ${tag}`,
  child: `Ortak alt ${tag}`,
  ownPrivate: `Sahibin notu ${tag}`,
  memberPrivate: `Üyenin gizli notu ${tag}`,
  closedTeamspace: `Kapalı alan ${tag}`,
  closedPage: `Kapalı alan sayfası ${tag}`,
  database: `Görev listesi ${tag}`,
  template: `Toplantı şablonu ${tag}`,
};

async function newPage(page: Page, title: string, parent: { kind: string; id: string }): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent, title })).page.id;
}

/** The entries of a store-only ZIP. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + extra;
    out.set(name, buf.subarray(start, start + size));
    at = start + size;
  }
  return out;
}

const settingsWindow = (page: Page) => page.getByRole('dialog', { name: 'Ayarlar' });
async function openSettings(page: Page) {
  await page.goto('/');
  await page.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  await expect(settingsWindow(page)).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  // No folder picker (as in Firefox and Safari): the parts are downloaded one after another.
  await ownerCtx.addInitScript(() => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;

  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: names.teamspace, access: 'open' })).teamspace.id;
  const shared = await newPage(owner, names.shared, { kind: 'teamspace', id: ts });
  await newPage(owner, names.child, { kind: 'page', id: shared });
  await newPage(owner, names.ownPrivate, { kind: 'private', id: ownerId });
  await newPage(member, names.memberPrivate, { kind: 'private', id: memberId });
  const closed = (await apiIn<{ teamspace: { id: string } }>(member, 'POST', '/api/teamspaces', { name: names.closedTeamspace, access: 'private' })).teamspace.id;
  await newPage(member, names.closedPage, { kind: 'teamspace', id: closed });
  const db = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: shared }, title: names.database });
  await apiIn(owner, 'POST', `/api/databases/${db.page.id}/templates`, { title: names.template });
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test("the owner exports the workspace and the ZIP holds the teamspaces the owner can open and the owner's private page, but not the member's unshared private page nor a private teamspace the owner is not in nor a template", async () => {
  test.setTimeout(180_000);
  await openSettings(owner);
  const win = settingsWindow(owner);
  await win.getByRole('tab', { name: 'Genel' }).click();
  await win.getByTestId('workspace-export-open').click();
  const dialog = owner.getByTestId('workspace-export-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Biçim')).toHaveValue('md');
  await expect(dialog.getByRole('switch', { name: 'Dosyaları ve görselleri dahil et' })).toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Alt sayfalar için klasör oluştur' })).toBeChecked();
  await expect(dialog.getByText('Yalnız açabildiğiniz sayfalar dahil edilir; tam kopya gece yedeğindedir.')).toBeVisible();
  await expect(dialog.getByText("Arşivlenmiş teamspace'ler dahil edilmez; onlar da gece yedeğindedir.")).toBeVisible();
  await expect(dialog.getByText('Dışa aktarma anlık bir kopya değildir: sürerken yapılan değişiklikler dahil olabilir ya da olmayabilir.')).toBeVisible();

  const download = owner.waitForEvent('download', { timeout: 150_000 });
  await dialog.getByTestId('workspace-export-start').click();
  const d = await download;
  expect(d.suggestedFilename()).toMatch(/^ErNation-\d{4}-\d{2}-\d{2}-parca-1-1\.zip$/);
  const files = unzip(readFileSync((await d.path())!));
  const paths = [...files.keys()];
  // One root folder for every entry; part 1 holds the note.
  const root = paths[0]!.split('/')[0]!;
  expect(paths.every((p) => p.startsWith(`${root}/`))).toBe(true);
  expect(files.get(`${root}/OKUBENI.txt`)!.toString('utf8')).toContain('Yalnız açabildiğiniz sayfalar dahil edilir');
  // The owner's teamspace with its page, sub-page and database; the owner's private page.
  expect(paths).toContain(`${root}/${names.teamspace}/${names.shared}.md`);
  expect(paths).toContain(`${root}/${names.teamspace}/${names.shared}/${names.child}.md`);
  expect(paths).toContain(`${root}/${names.teamspace}/${names.shared}/${names.database}.csv`);
  expect(paths).toContain(`${root}/Özel/${names.ownPrivate}.md`);
  expect(files.get(`${root}/${names.teamspace}/${names.shared}/${names.child}.md`)!.toString('utf8')).toContain(`# ${names.child}`);
  // Never: the member's unshared private page, the private teamspace the owner is not in, a template.
  const everything = [...paths, ...[...files.values()].map((b) => b.toString('utf8'))].join('\n');
  for (const secret of [names.memberPrivate, names.closedTeamspace, names.closedPage, names.template]) expect(everything).not.toContain(secret);
  await expect(owner.getByText(/Dışa aktarma bitti: 1 parça/)).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test('a member does not see the entry', async () => {
  await openSettings(member);
  const win = settingsWindow(member);
  await expect(win.getByRole('tab', { name: 'Hesabım' })).toBeVisible();
  await expect(win.getByRole('tab', { name: 'Genel' })).toHaveCount(0);
  await expect(member.getByTestId('workspace-export-open')).toHaveCount(0);
  // The route refuses them too (from the page: its session).
  const refusal = await member.evaluate(async () => {
    const res = await fetch('/api/export/workspace/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { status: res.status, code: ((await res.json()) as { code: string }).code };
  });
  expect(refusal).toEqual({ status: 403, code: 'export_owner_only' });
  await member.keyboard.press('Escape');
});
