// `migrate preflight` (Plan 8 Task 12): every refusal the load would meet, found before any load, in
// one report (F3, F4(a), F11, F14, F20, F21, F27, F30, F33, F46, F47, F52). Notion is only read
// (the client allows GET and the two read POSTs); ErNation is asked with `dry_run` (nothing written)
// and `GET /api/import/status`. The checks, in order:
//   1 secrets    both Keychain items readable (never shown);
//   2 notion     the token is a bot that can read people's emails;
//   3 inventory  completeness from the inventory only (F46): every root readable; a top-level page the
//                integration reads but the inventory lacks is a warning. With no `inventory.json`,
//                preflight writes `inventory.draft.json` from what Notion's API says (roots, kinds,
//                creators) for the owner to complete: teamspaces, members, spaces, shares, favorites,
//                templates and full-width pages are not in the REST API (TASIMA.md §1);
//   4 owners     every root's owner, mapped to an active account or a placeholder the user accepted (F27);
//   5 people     every Notion person maps to an active account or a placeholder people.json accepts (F47);
//   6 schemas    the whole extract's schemas validate per component, formulas pass the strict check,
//                unique-id prefixes are valid and distinct; relations outside the extract are listed;
//   7 values     text values over MAX_TEXT_CHARS per database (F33);
//   8 views      the views endpoint probe; without it every database and linked view needs inventory views (F20);
//   9 files      files over maxFileMb (F52);
//  10 ernation   the target has an open import run;
//  11 estimate   rows written and days at writeBudget, Notion and block-comment calls (F21, F30), free disk.
// Checks 6, 7 and 9 read the run's finished extract; before one they say so (run preflight again after it).
// `report/preflight.json` keeps the result: ids, names and counts, never a value, a text or a secret.
import { statfs } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TEXT_CHARS } from '@ernation/shared/src/database/types';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError, writeBudget, type MigrateConfig } from './config';
import { eachBlock, hasRichText } from './extract/blocks';
import { FILE_INDEX, type FileEntry } from './extract/files';
import { REACHED_FILE, writePrivate } from './extract/walk';
import { INVENTORY_FILE, readInventory, type Inventory } from './inventory';
import { estimateLoadWrites, planDays } from './load/budget';
import { readAll, transformSchemas, uidPrefixesFor } from './load/plan';
import { ErnationClient, LoadStop } from './load/send';
import type { NotionClient, Page } from './notion/client';
import type { NotionBlockTree, NotionComment, NotionDatabase, NotionPage, NotionUser } from './notion/types';
import { ReportSink } from './report-keys';
import { addCommand, type SecretService } from './secrets';
import { createTransformCtx, type NotionDataSource } from './transform/context';
import { checkExtractFormulas } from './transform/formula';
import { buildPeople, readPeopleOverrides, referencedUsers } from './transform/people';
import { validateExtractSchemas } from './transform/schema';
import { evaluateFormulas, type FormulaFailure } from './formula-run';
import { liveDatabases } from './load/databases';
import { transformRows } from './transform/values';
import type { Schema } from '@ernation/shared';

export const PREFLIGHT_FILE = 'preflight.json';
export const INVENTORY_DRAFT = 'inventory.draft.json';
/** Names, kinds and titles that help the owner fill the draft (the run folder only). */
export const INVENTORY_DRAFT_NOTES = 'inventory.draft-notes.json';
/** Notion user id → name, for reading the ids preflight prints (the run folder only). */
export const PEOPLE_NOTES = 'preflight-people.json';
/** The import run of the target preflight saw open (close-report checks the close answer against it). */
export const IMPORT_RUN_FILE = 'import-run.json';
export const CONNECT_HINT = 'Bu sayfayı entegrasyona bağlayın: ••• › Bağlantılar › ErNation taşıma';
/** The largest file a run may copy (config `maxFileMb`, and ErNation's `max_file_mb`). */
const MAX_FILE_MB = 100;
const MB = 1024 * 1024;
/** Lines of a list shown in a check's detail; the rest are counted. */
const LISTED = 50;

export type PreflightCheck = { name: string; ok: boolean; detail: string; warnings?: string[] };
export type PreflightEstimate = { rowsWritten: number; days: number; notionCalls: number; commentCalls: number; fileBytes: number };
export type PreflightResult = { ok: boolean; checks: PreflightCheck[]; estimate: PreflightEstimate };

export type PreflightCtx = {
  dir: string;
  config: MigrateConfig;
  /** The ErNation target's origin ('' = not set in migrate.config.json). */
  target: string;
  /** The Keychain read (the CLI's `readSecret`); the value is never shown or kept. */
  secret: (service: SecretService) => Promise<string>;
  notionClient: (token: string) => NotionClient;
  /** ErNation's fetch (tests). */
  fetch?: typeof fetch;
  /** Free bytes on the run folder's disk (tests). */
  freeBytes?: (dir: string) => Promise<number>;
};

/** The Turkish label each check prints with. */
export const CHECK_LABELS: Record<string, string> = {
  secrets: 'Anahtar zinciri',
  notion: 'Notion bağlantısı',
  inventory: 'Envanter ve bağlantılar',
  owners: 'Kök sahipleri',
  people: 'Kişiler',
  schemas: 'Şemalar ve formüller',
  values: 'Uzun metin değerleri',
  views: 'Görünümler',
  files: 'Dosyalar',
  ernation: 'ErNation taşıması',
  estimate: 'Tahmin ve disk',
};

const NO_EXTRACT = "Okuma yok ya da bitmedi: önce `migrate extract`, sonra preflight'ı yeniden çalıştırın.";

/** At most LISTED lines, then how many more. */
function listed(lines: string[]): string {
  if (lines.length <= LISTED) return lines.join('\n');
  return [...lines.slice(0, LISTED), `… ve ${lines.length - LISTED} tane daha`].join('\n');
}

const errorText = (e: unknown): string => (e instanceof MigrateError ? `${e.code}: ${e.message}` : 'beklenmeyen hata');

type UserMap = Record<string, { user_id: string | null; status: string }>;

export async function preflight(ctx: PreflightCtx): Promise<PreflightResult> {
  const checks: PreflightCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, warnings: string[] = []) => {
    checks.push({ name, ok, detail, ...(warnings.length > 0 ? { warnings } : {}) });
  };
  const extracted = existsSync(join(ctx.dir, 'report', REACHED_FILE));

  // 1. Keychain.
  const secrets: Partial<Record<SecretService, string>> = {};
  const secretErrors: string[] = [];
  for (const service of ['ernation-migrate-notion', 'ernation-migrate-import'] as const) {
    try {
      secrets[service] = await ctx.secret(service);
    } catch (e) {
      secretErrors.push(e instanceof MigrateError && e.code === 'secret_missing' ? `${service} yok. Kaydetmek için: ${addCommand(service)}` : `${service}: ${errorText(e)}`);
    }
  }
  add('secrets', secretErrors.length === 0, secretErrors.length === 0 ? 'Notion anahtarı ve içe aktarma anahtarı anahtar zincirinde.' : secretErrors.join('\n'));

  // 2. Notion: a bot (an internal integration) that reads people's emails.
  const notion = secrets['ernation-migrate-notion'] !== undefined ? ctx.notionClient(secrets['ernation-migrate-notion']) : null;
  let users: NotionUser[] = [];
  if (!notion) add('notion', false, 'Notion anahtarı yok (1. denetim).');
  else {
    try {
      const me = await notion.get<{ type?: string }>('/v1/users/me');
      for await (const u of notion.paginate<NotionUser>((cursor) => notion.get(`/v1/users?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`))) users.push(u);
      const emails = users.filter((u) => u.type !== 'bot' && typeof u.person?.email === 'string' && u.person.email !== '').length;
      const problems: string[] = [];
      if (me.type !== 'bot') problems.push('Anahtar bir entegrasyonun (bot) değil: Notion › Ayarlar › Bağlantılar › "ErNation taşıma" entegrasyonunun anahtarını kaydedin.');
      if (emails === 0) problems.push('Entegrasyon kişilerin e-postasını okuyamıyor: "Read user information including email addresses" yetkisini açın.');
      add('notion', problems.length === 0, problems.length === 0 ? `Entegrasyon bir bot; ${users.length} kişiden ${emails} tanesinin e-postası okunuyor.` : problems.join('\n'));
    } catch (e) {
      users = [];
      add('notion', false, `Notion yanıt vermedi: ${errorText(e)}`);
    }
  }

  // 3. Inventory and completeness (F46).
  let inventory: Inventory | null = null;
  let searched: SearchObject[] | null = null;
  if (notion) {
    try {
      searched = await searchAll(notion);
    } catch {
      searched = null;
    }
  }
  if (!existsSync(join(ctx.dir, INVENTORY_FILE))) {
    if (searched) {
      await writeDraft(ctx.dir, searched, users);
      add(
        'inventory',
        false,
        `${INVENTORY_FILE} yok. Notion'un söylediklerinden bir taslak yazıldı: ${INVENTORY_DRAFT} (${topLevel(searched).length} kök; adlar ${INVENTORY_DRAFT_NOTES}'ta). ` +
          'Teamspace\'leri ve üyelerini, her kökün yerini (space), paylaşımları, favorileri, şablonlu veritabanlarını ve tam genişlik sayfaları doldurup dosyayı inventory.json olarak kaydedin (docs/TASIMA.md §1).',
      );
    } else add('inventory', false, `${INVENTORY_FILE} yok ve Notion okunamadı; taslak yazılamadı.`);
  } else {
    try {
      inventory = readInventory(join(ctx.dir, INVENTORY_FILE));
    } catch (e) {
      add('inventory', false, errorText(e));
    }
    if (inventory) {
      if (!notion) add('inventory', false, 'Notion anahtarı yok: kökler denetlenemedi.');
      else {
        const unreadable: string[] = [];
        const failed: string[] = [];
        for (const root of inventory.roots) {
          try {
            await notion.get(`/v1/${root.kind === 'page' ? 'pages' : 'databases'}/${root.id}`);
          } catch (e) {
            if (e instanceof MigrateError && (e.status === 404 || e.notionCode === 'object_not_found')) unreadable.push(`${root.id} (${root.kind === 'page' ? 'sayfa' : 'veritabanı'}): ${CONNECT_HINT}`);
            else failed.push(`${root.id}: ${errorText(e)}`);
          }
        }
        const known = new Set(inventory.roots.map((r) => r.id));
        const warnings = searched === null ? ['Notion araması okunamadı: bağlı ama envanterde olmayan kökler denetlenmedi.'] : topLevel(searched).filter((o) => !known.has(o.id)).map((o) => `${o.id} (${o.kind === 'page' ? 'sayfa' : 'veritabanı'}): bağlı ama envanterde yok`);
        const problems = [...unreadable, ...failed];
        add('inventory', problems.length === 0, problems.length === 0 ? `${inventory.roots.length} kökün hepsi okunuyor.` : listed(problems), warnings);
      }
    }
  }

  // 5 (asked first: 4 needs it). People through ErNation's dry run.
  const ernation = ctx.target !== '' && secrets['ernation-migrate-import'] !== undefined ? new ErnationClient({ origin: ctx.target, key: secrets['ernation-migrate-import'], ...(ctx.fetch ? { fetch: ctx.fetch } : {}) }) : null;
  const ernationMissing = ctx.target === '' ? 'Hedefin adresi migrate.config.json targets içinde yok.' : 'İçe aktarma anahtarı yok (1. denetim).';
  let people: { ok: boolean; detail: string; map: UserMap | null } = { ok: false, detail: ernationMissing, map: null };
  let overrides: ReturnType<typeof readPeopleOverrides> = { map: {}, placeholders: [] };
  try {
    overrides = readPeopleOverrides(join(ctx.dir, 'people.json'));
  } catch (e) {
    people = { ok: false, detail: `people.json okunamadı: ${e instanceof Error ? e.message : 'geçersiz'}`, map: null };
  }
  if (ernation && users.length > 0 && people.detail === ernationMissing) people = await checkPeople(ctx.dir, ernation, users, overrides, extracted);
  else if (ernation && users.length === 0 && people.detail === ernationMissing) people = { ok: false, detail: 'Notion kişileri okunamadı (2. denetim).', map: null };
  // The names behind the ids the checks print, for the owner (the run folder only; never printed).
  if (users.length > 0) await writePrivate(join(ctx.dir, 'report', PEOPLE_NOTES), `${JSON.stringify(Object.fromEntries(users.map((u) => [u.id, u.name ?? null])), null, 2)}\n`);

  // 4. Owners (F27).
  if (!inventory) add('owners', false, 'Envanter yok (3. denetim).');
  else if (!people.map) add('owners', false, `Kişi eşlemesi yok (5. denetim): ${people.detail}`);
  else {
    const accepted = new Set(overrides.placeholders.map((x) => uuidOf(x) ?? x));
    const lines: string[] = [];
    const problems: string[] = [];
    for (const root of inventory.roots) {
      // Ids only: names stay in report/preflight-people.json (the run folder), never in a transcript.
      const who = `${root.id}: sahibi ${root.owner}`;
      const st = people.map[root.owner]?.status;
      if (st === 'active') lines.push(`${who}, ErNation hesabı var`);
      else if (st === 'placeholder' && accepted.has(root.owner)) lines.push(`${who}, yer tutucu (people.json'da kabul edildi): sahibinin özel bölümüne gider, size erişimi verilir`);
      else problems.push(`${who}: ErNation'da etkin hesabı yok; önce kaydolup onaylanmalı ya da people.json placeholders'ta kabul edilmeli`);
    }
    add('owners', problems.length === 0, listed([...problems, ...lines]));
  }
  add('people', people.ok, people.detail);

  // 6–7. Schemas and long values, from the extract.
  const dbList = extracted ? liveDatabasesOf(ctx.dir, inventory) : null;
  if (!dbList) {
    add('schemas', false, NO_EXTRACT);
    add('values', false, NO_EXTRACT);
  } else {
    checks.push(checkSchemas(ctx.dir, dbList, ctx.config, inventory, users));
    checks.push(checkValues(ctx.dir));
  }
  // 7b. The pages to share with the connection (Task 11c carry, P8-R106).
  if (extracted) checks.push(await checkShares(ctx.dir));
  else add('shares', false, NO_EXTRACT);

  // 8. Views (F20).
  checks.push(await checkViews(ctx.dir, notion, inventory, searched, extracted));

  // 9. Files (F52).
  const fileIndex = extracted ? readFileIndex(ctx.dir) : null;
  if (!fileIndex) add('files', false, NO_EXTRACT);
  else {
    const over = Object.values(fileIndex).filter((f): f is Extract<FileEntry, { too_large: true }> => 'too_large' in f);
    const fixable = over.filter((f) => f.size <= MAX_FILE_MB * MB);
    const lost = over.filter((f) => f.size > MAX_FILE_MB * MB);
    // Sizes only: file names are Notion content (they stay in files/index.json, the run folder).
    const line = (f: { size: number }) => `${Math.ceil(f.size / MB)} MB`;
    add(
      'files',
      fixable.length === 0,
      fixable.length === 0
        ? `${Object.keys(fileIndex).length} dosya; hepsi ${ctx.config.maxFileMb} MB sınırının içinde.`
        : `${ctx.config.maxFileMb} MB'tan büyük ${fixable.length} dosya: migrate.config.json maxFileMb (en çok ${MAX_FILE_MB}) ve ErNation Ayarlar'daki dosya sınırı (max_file_mb) yükseltilip extract yeniden çalıştırılmalı.\n${listed(fixable.map(line))}`,
      lost.map((f) => `${line(f)}: ${MAX_FILE_MB} MB'tan büyük, taşınamaz; Notion'dan elle indirilmeli (rapor file:too_large)`),
    );
  }

  // 10. ErNation: an open run.
  if (!ernation) add('ernation', false, ernationMissing);
  else {
    try {
      const res = await ernation.call('GET', '/api/import/status');
      const run = res.body.run as { id?: string; state?: string } | null | undefined;
      if (res.status !== 200) add('ernation', false, `ErNation ${res.status} yanıtı verdi (${String(res.body.code ?? '')}).`);
      else if (!run) add('ernation', false, "ErNation'da açık bir taşıma yok: Ayarlar › Notion'dan taşıma › Taşımayı başlat.");
      else if (run.state !== 'open') add('ernation', false, `Taşıma ${run.state === 'closed' ? 'kapatılmış' : 'kapanıyor'}; içe aktarma artık açılamaz.`);
      else {
        await writePrivate(join(ctx.dir, 'map', IMPORT_RUN_FILE), `${JSON.stringify({ target: ctx.target, run: run.id })}\n`);
        add('ernation', true, `Taşıma açık (${run.id}).`);
      }
    } catch (e) {
      add('ernation', false, e instanceof LoadStop ? e.message : `ErNation'a ulaşılamadı: ${errorText(e)}`);
    }
  }

  // 11. Estimate and disk (F21, F30).
  const size = extracted ? extractSize(ctx.dir, ctx.config, inventory) : searchSize(searched ?? []);
  const estimate = estimateRun(size, ctx.config);
  const free = await (ctx.freeBytes ?? freeBytesOf)(ctx.dir).catch(() => null);
  const diskOk = free === null || free >= 2 * estimate.fileBytes;
  add(
    'estimate',
    diskOk,
    [
      `${extracted ? 'Okumadan' : 'Notion aramasından (okuma yok)'}: ${size.pages} sayfa ve satır, ${size.databases} veritabanı, ${size.files} dosya, ${size.comments} yorum.`,
      `D1'e yazılacak ~${estimate.rowsWritten} satır; günlük bütçe ${writeBudget(ctx.config)} ile ${estimate.days} gün.`,
      `Notion çağrısı ~${estimate.notionCalls}; yorum çağrısı ~${estimate.commentCalls}${size.rowBlockCalls > 0 ? ` (satır blokları ${size.rowBlockCalls} çağrı: blockComments ${ctx.config.blockComments} ${size.rowBlocksScanned ? 'okur' : 'okumaz, comment:block_unscanned'})` : ''}.`,
      free === null ? 'Boş disk ölçülemedi.' : `Boş disk ${Math.floor(free / MB)} MB; dosyaların iki katı ${Math.ceil((2 * estimate.fileBytes) / MB)} MB gerekir${diskOk ? '' : ': disk yetmiyor'}.`,
    ].join('\n'),
  );

  const result: PreflightResult = { ok: checks.every((c) => c.ok), checks, estimate };
  await writePrivate(join(ctx.dir, 'report', PREFLIGHT_FILE), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

// --- people and owners ----------------------------------------------------------------------------

async function checkPeople(dir: string, client: ErnationClient, users: NotionUser[], overrides: ReturnType<typeof readPeopleOverrides>, extracted: boolean): Promise<{ ok: boolean; detail: string; map: UserMap | null }> {
  const seen = extracted
    ? referencedUsers(...['pages', 'comments', 'property_items', 'blocks', 'databases'].map((k) => [...readAll<unknown>(dir, k).values()]))
    : new Map<string, string | null>();
  const list = buildPeople(users as never, overrides, seen);
  const map: UserMap = {};
  try {
    for (let i = 0; i < list.length; i += 100) {
      const res = await client.call('POST', '/api/import/users', { json: { users: list.slice(i, i + 100), dry_run: true } });
      if (res.status !== 200) return { ok: false, detail: `ErNation kişi denetimini reddetti (HTTP ${res.status}, ${String(res.body.code ?? '')}).`, map: null };
      Object.assign(map, res.body.map as UserMap);
    }
  } catch (e) {
    return { ok: false, detail: e instanceof LoadStop ? e.message : `ErNation'a ulaşılamadı: ${errorText(e)}`, map: null };
  }
  const byId = new Map(list.map((p) => [p.notion_id, p]));
  const who = (id: string) => id;
  const problems: string[] = [];
  const notExact: string[] = [];
  for (const [id, v] of Object.entries(map)) {
    const p = byId.get(id);
    if (v.status === 'unmatched') problems.push(`${who(id)}: ErNation hesabı yok; aynı e-postayla kaydolup onaylanmalı, people.json map ile eşlenmeli ya da placeholders'ta kabul edilmeli`);
    else if (v.status === 'pending') problems.push(`${who(id)}: hesabı onay bekliyor (Ayarlar › Üyeler)`);
    else if (v.status === 'placeholder') notExact.push(`${who(id)}: yer tutucu (${p?.bot ? 'bot' : p?.email === null ? 'e-postası yok' : "people.json'da kabul edildi"})`);
    else if (p?.user_id !== undefined) notExact.push(`${who(id)}: people.json ile eşlendi`);
  }
  const ok = problems.length === 0;
  const head = ok ? `${Object.keys(map).length} kişinin hepsi eşleşiyor.` : `${problems.length} kişi eşleşmiyor.`;
  return { ok, detail: listed([head, ...problems, ...(notExact.length > 0 ? ['E-postasıyla birebir eşleşmeyenler:', ...notExact] : [])]), map };
}

// --- schemas and values -----------------------------------------------------------------------------

type LiveDb = { ds: NotionDataSource };
type LiveSet = ReturnType<typeof liveDatabases>;

/** The extract's databases as the load sees them (load/databases.ts: linked databases are views, P8-R97 F5). */
function liveDatabasesOf(dir: string, inventory: Inventory | null): LiveSet {
  return liveDatabases(readAll<NotionDatabase>(dir, 'databases'), readAll<NotionDataSource>(dir, 'data_sources'), new Set((inventory?.roots ?? []).map((r) => r.id)));
}

function checkSchemas(dir: string, live: LiveSet, config: MigrateConfig, inventory: Inventory | null, users: NotionUser[]): PreflightCheck {
  const dbs: Map<string, LiveDb> = live.dbs;
  const report = new ReportSink();
  const tctx = createTransformCtx({
    origin: 'https://ernation.invalid',
    report,
    migrated: new Set(dbs.keys()),
    ...(inventory ? { inventory: { templates: inventory.templates, ...(inventory.date_formats ? { date_formats: inventory.date_formats } : {}) } } : {}),
    uidPrefixes: uidPrefixesFor(dbs, new Map(Object.entries(config.uidPrefixes ?? {}))),
  });
  const { full, prefixes, warnings } = transformSchemas(dbs, tctx);
  const problems: string[] = [];
  for (const r of validateExtractSchemas(full).refused) problems.push(`${r.db} ${r.property || '(şema)'} ${r.code}`);
  checkExtractFormulas(full, tctx);
  for (const item of report.items()) {
    if (item.what !== 'formula:unsupported') continue;
    // `<property>:<construct>`: the construct is the last part (a property id may hold a colon).
    const detail = item.detail ?? '';
    const at = detail.lastIndexOf(':');
    problems.push(`${item.object} ${at < 0 ? detail : detail.slice(0, at)} formula:unsupported ${at < 0 ? '' : detail.slice(at + 1)}`.trim());
  }
  // Formulas that run and fail on the extract's own values (P8-R97 F4): the shared engine over the rows.
  for (const f of runFormulas(dir, live, full, tctx, users)) problems.push(`${f.db} ${f.property} formula:runtime ${f.code} ×${f.cells}`);
  for (const [db, list] of warnings) {
    for (const w of list) {
      const [code, ...rest] = w.split(':');
      problems.push(`${db} ${code}${rest.length > 0 ? ` ${rest.join(':')}` : ''}`);
    }
  }
  const byPrefix = new Map<string, string[]>();
  for (const [db, prefix] of prefixes) if (prefix !== null) byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), db]);
  for (const [prefix, list] of byPrefix) if (list.length > 1) problems.push(`önek iki kez: ${prefix}: ${list.sort().join(', ')}`);
  const outside = report.items().filter((i) => i.what === 'relation:target_missing').map((i) => `${i.object} ${i.detail ?? ''}: ilişki okumanın dışındaki bir veri kaynağına (relation:target_missing)`);
  const ok = problems.length === 0;
  const hint = 'Benzersiz kimlik önekini migrate.config.json uidPrefixes ile seçin (Atlas ve beceri yeni öneki bilmeli); formülü Notion\'da düzeltin ya da kabul edin.';
  return {
    name: 'schemas',
    ok,
    detail: ok ? `${full.size} veritabanının şeması ve formülleri geçiyor.` : listed([`${problems.length} sorun. ${hint}`, ...problems]),
    ...(outside.length > 0 ? { warnings: outside } : {}),
  };
}

export const SHARE_FILE = 'preflight-share.json';

/**
 * Notion objects the extract names but did not read (Task 11c carry, P8-R106): relation values (in
 * pages and in the property items read in full), page and database mentions in rich text (bodies,
 * properties, comments) and link_to_page blocks whose target is no page, database or data source of
 * the extract. The connection cannot see them, so the load drops those links (verify then lists them
 * as differences): the owner shares them with the connection before the next extract, or accepts the
 * loss. Ids only, in `report/preflight-share.json` with how each is named (`relation`, `mention`,
 * `link`); a warning, not a failure.
 */
async function checkShares(dir: string): Promise<PreflightCheck> {
  const known = new Set<string>();
  for (const kind of ['pages', 'databases', 'data_sources']) for (const id of readAll<unknown>(dir, kind).keys()) known.add(uuidOf(id) ?? id);
  const found = new Map<string, Set<string>>();
  const note = (raw: unknown, via: string) => {
    const id = uuidOf(raw);
    if (id === null || known.has(id)) return;
    found.set(id, (found.get(id) ?? new Set()).add(via));
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (typeof v !== 'object' || v === null) return;
    const o = v as Record<string, unknown>;
    if (o.type === 'relation' && Array.isArray(o.relation)) for (const r of o.relation) note((r as { id?: unknown }).id, 'relation');
    if (o.type === 'relation' && typeof o.relation === 'object' && o.relation !== null && !Array.isArray(o.relation)) note((o.relation as { id?: unknown }).id, 'relation');
    if (o.type === 'mention' && typeof o.mention === 'object' && o.mention !== null) {
      const m = o.mention as Record<string, { id?: unknown } | undefined> & { type?: string };
      if (m.type === 'page' || m.type === 'database') note(m[m.type]?.id, 'mention');
    }
    if (o.type === 'link_to_page' && typeof o.link_to_page === 'object' && o.link_to_page !== null) {
      const l = o.link_to_page as { page_id?: unknown; database_id?: unknown };
      note(l.page_id ?? l.database_id, 'link');
    }
    for (const x of Object.values(o)) walk(x);
  };
  for (const kind of ['pages', 'blocks', 'property_items', 'comments']) for (const v of readAll<unknown>(dir, kind).values()) walk(v);
  const share = [...found].map(([id, via]) => ({ id, via: [...via].sort() })).sort((a, b) => a.id.localeCompare(b.id));
  await writePrivate(join(dir, 'report', SHARE_FILE), `${JSON.stringify({ share }, null, 2)}\n`);
  if (share.length === 0) return { name: 'shares', ok: true, detail: 'Okumanın dışında kalan ilişki, bahsetme ya da sayfa bağlantısı hedefi yok.' };
  return {
    name: 'shares',
    ok: true,
    detail: `${share.length} sayfa ya da veritabanı okumanın dışında (report/${SHARE_FILE}): bağlantıyla paylaşıp yeniden okuyun ya da bağlantıların düşmesini kabul edin.`,
    warnings: share.map((x) => `${x.id} ${x.via.join(',')}`),
  };
}

/**
 * The extract's rows through the load's own value transform (people as themselves: only names matter
 * here), then every formula run on them (formula-run.ts). Rows that do not transform are left out
 * (the load reports them).
 */
function runFormulas(dir: string, live: LiveSet, full: Map<string, Schema>, tctx: ReturnType<typeof createTransformCtx>, users: NotionUser[]): FormulaFailure[] {
  const pages = [...readAll<NotionPage>(dir, 'pages').values()];
  const items = readAll<Record<string, { results?: object[] }>>(dir, 'property_items');
  const seen = referencedUsers(pages);
  for (const u of users) seen.set(u.id, u.name ?? null);
  for (const id of seen.keys()) tctx.people.set(id, id);
  const byDb = new Map<string, NotionPage[]>();
  // A relation value naming a page the extract reads is no loss (the load migrates it): only a target it lacks
  // is `relation:target_missing` here (rehearsal 2026-12-04: every value was listed, 5,494 false warnings).
  for (const p of pages) if (!p.in_trash) tctx.migrated.add(p.id);
  for (const p of pages) {
    const parent = p.parent as { type: string; data_source_id?: string };
    if (parent.type !== 'data_source_id' || p.in_trash) continue;
    const db = live.dbOfDs.get(uuidOf(parent.data_source_id ?? '') ?? parent.data_source_id ?? '');
    if (db === undefined) continue;
    const list = byDb.get(db) ?? [];
    list.push(p);
    byDb.set(db, list);
  }
  const rowsByDb = new Map<string, ReturnType<typeof transformRows>['rows']>();
  for (const [db, list] of byDb) {
    const schema = full.get(db);
    if (!schema) continue;
    const its: Record<string, Record<string, object[]>> = {};
    for (const p of list) {
      const f = items.get(p.id);
      if (f) its[p.id] = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.results ?? []]));
    }
    rowsByDb.set(db, transformRows(list as never, schema, tctx, its).rows);
  }
  const people = new Map(users.map((u) => [u.id, { name: u.name ?? '', email: u.person?.email ?? '' }]));
  return evaluateFormulas(full, rowsByDb, { tz: 'Europe/Istanbul', now: Date.now(), users: people });
}

const plainLength = (v: unknown): number => (Array.isArray(v) ? v.reduce((n: number, t) => n + (typeof (t as { plain_text?: unknown })?.plain_text === 'string' ? (t as { plain_text: string }).plain_text.length : 0), 0) : 0);

/** Text values over MAX_TEXT_CHARS per database (F33), counted from rows and their property items. */
function checkValues(dir: string): PreflightCheck {
  const pages = readAll<NotionPage>(dir, 'pages');
  const items = readAll<Record<string, { results?: { type?: string; [k: string]: unknown }[] }>>(dir, 'property_items');
  const perDb = new Map<string, number>();
  for (const p of pages.values()) {
    const parent = p.parent as { type: string; database_id?: string };
    if (parent.type !== 'data_source_id' || p.in_trash) continue;
    const db = uuidOf(parent.database_id ?? '') ?? parent.database_id ?? '?';
    for (const v of Object.values(p.properties)) {
      if (v.type !== 'rich_text' && v.type !== 'title') continue;
      let n = plainLength(v[v.type]);
      // Beyond 25 text items the page object is cut; the property item list holds them all.
      const full = items.get(p.id)?.[v.id]?.results ?? items.get(p.id)?.[decodeURIComponent(v.id)]?.results;
      if (full) n = Math.max(n, plainLength(full.map((x) => x[v.type])));
      if (n > MAX_TEXT_CHARS) perDb.set(db, (perDb.get(db) ?? 0) + 1);
    }
  }
  if (perDb.size === 0) return { name: 'values', ok: true, detail: `${MAX_TEXT_CHARS} karakteri aşan metin değeri yok.` };
  return {
    name: 'values',
    ok: false,
    detail: listed([
      `${MAX_TEXT_CHARS} karakteri aşan metin değerleri (veritabanı: değer sayısı). Karar sizin: sınır bir Plan 4 değişikliğiyle yükseltilir ya da metin satırın gövdesine taşınır.`,
      ...[...perDb].map(([db, n]) => `${db}: ${n}`),
    ]),
  };
}

// --- views ----------------------------------------------------------------------------------------

async function checkViews(dir: string, notion: NotionClient | null, inventory: Inventory | null, searched: SearchObject[] | null, extracted: boolean): Promise<PreflightCheck> {
  // Linked databases are views of their data source's database (load/databases.ts): listed as such.
  const live = extracted ? liveDatabasesOf(dir, inventory) : null;
  const databases = live ? [...live.dbs.keys()] : (searched ?? []).filter((o) => o.kind === 'database').map((o) => o.id);
  const linkedDbs = live ? [...live.linked.keys()] : [];
  const first = databases[0] ?? inventory?.roots.find((r) => r.kind === 'database')?.id;
  if (!notion) return { name: 'views', ok: false, detail: 'Notion anahtarı yok: görünüm uç noktası denenemedi.' };
  if (first === undefined) return { name: 'views', ok: true, detail: 'Veritabanı yok.' };
  try {
    await notion.get(`/v1/views?database_id=${first}&page_size=1`);
    return { name: 'views', ok: true, detail: "Notion'un görünüm uç noktası var: görünümler REST'ten okunur." };
  } catch (e) {
    const noEndpoint = e instanceof MigrateError && (e.notionCode === 'invalid_request_url' || (e.status === 404 && e.notionCode !== 'object_not_found'));
    if (!noEndpoint) {
      if (e instanceof MigrateError && e.notionCode === 'object_not_found') return { name: 'views', ok: true, detail: "Notion'un görünüm uç noktası var." };
      return { name: 'views', ok: false, detail: `Görünüm uç noktası denenemedi: ${errorText(e)}` };
    }
  }
  const views = inventory?.views ?? {};
  const linked = Object.entries(inventory?.overrides ?? {}).filter(([, o]) => o.type === 'linked_view') as [string, { type: 'linked_view'; view?: unknown }][];
  const missing = [
    ...databases.filter((d) => !views[d]).map((d) => `${d}: veritabanı`),
    ...linked.filter(([block, o]) => o.view === undefined && !views[block]).map(([block]) => `${block}: bağlı görünüm`),
    ...linkedDbs.filter((d) => !views[d]).map((d) => `${d}: bağlı veritabanı (bağlı görünüm olarak taşınır)`),
  ];
  return {
    name: 'views',
    ok: missing.length === 0,
    detail:
      missing.length === 0
        ? "Notion'un görünüm uç noktası yok; envanter her veritabanının ve bağlı görünümün görünümlerini taşıyor."
        : listed(["Notion'un görünüm uç noktası yok ve envanterde görünümü olmayanlar var (Notion MCP fetch ile inventory.json views'a yazılır):", ...missing]),
  };
}

// --- files, estimate, disk --------------------------------------------------------------------------

function readFileIndex(dir: string): Record<string, FileEntry> | null {
  const p = join(dir, 'files', FILE_INDEX);
  if (!existsSync(p)) return {};
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, FileEntry>;
}

export type RunSize = {
  /** Pages and rows (Notion's rows are pages). */
  pages: number;
  databases: number;
  files: number;
  fileBytes: number;
  threads: number;
  comments: number;
  /** Blocks with children, tables and columns of the bodies. */
  containers?: number;
  /** Page-level and plain-page block comment calls. */
  pageCommentCalls?: number;
  /** Calls the rows' text blocks would take, and whether the configured mode reads them (F21). */
  rowBlockCalls?: number;
  rowBlocksScanned?: boolean;
  /** Block-children calls and property-item lists of the extract. */
  childCalls?: number;
  itemCalls?: number;
};

/** F30, F21: rows written and days at writeBudget, Notion calls and block-comment calls. */
export function estimateRun(size: RunSize, config: MigrateConfig): PreflightEstimate {
  const { total } = estimateLoadWrites(
    { pages: size.pages, databases: size.databases, files: size.files, threads: size.threads, comments: size.comments, ...(size.containers !== undefined ? { containers: size.containers } : {}) },
    config,
  );
  const commentCalls = (size.pageCommentCalls ?? size.pages) + (size.rowBlocksScanned ? (size.rowBlockCalls ?? 0) : 0);
  const notionCalls =
    1 + // users
    size.pages + // each page or row read
    (size.childCalls ?? size.pages) + // its block children (and every block with children)
    size.databases * 3 + // database, data source, views
    Math.ceil(size.pages / 100) + // row queries, 100 a call
    (size.itemCalls ?? 0) +
    commentCalls;
  return { rowsWritten: total, days: planDays(total, config).days, notionCalls, commentCalls, fileBytes: size.fileBytes };
}

function extractSize(dir: string, config: MigrateConfig, inventory: Inventory | null): RunSize & { rowBlockCalls: number; rowBlocksScanned: boolean } {
  const pages = [...readAll<NotionPage>(dir, 'pages').values()].filter((p) => !p.in_trash);
  const rowIds = new Set(pages.filter((p) => (p.parent as { type: string }).type === 'data_source_id').map((p) => p.id));
  const dbCount = liveDatabasesOf(dir, inventory).dbs.size;
  const trees = readAll<NotionBlockTree[]>(dir, 'blocks');
  let containers = 0;
  let childCalls = 0;
  let pageCommentCalls = 0;
  let rowBlockCalls = 0;
  for (const p of pages) {
    childCalls++;
    pageCommentCalls++;
    const tree = trees.get(p.id) ?? [];
    eachBlock(tree, (b) => {
      if (b.has_children) {
        containers++;
        childCalls++;
      }
      if (!hasRichText(b)) return;
      if (rowIds.has(p.id)) rowBlockCalls++;
      else pageCommentCalls++;
    });
  }
  const comments = [...readAll<NotionComment[]>(dir, 'comments').values()].flat();
  const index = readFileIndex(dir) ?? {};
  const stored = Object.values(index).filter((f): f is Extract<FileEntry, { sha: string }> => 'sha' in f);
  const items = [...readAll<Record<string, unknown>>(dir, 'property_items').values()].reduce((n, f) => n + Object.keys(f).length, 0);
  const mode = config.blockComments;
  return {
    pages: pages.length,
    databases: dbCount,
    files: stored.length,
    fileBytes: stored.reduce((n, f) => n + f.size, 0),
    threads: new Set(comments.map((c) => c.discussion_id)).size,
    comments: comments.length,
    containers,
    pageCommentCalls,
    rowBlockCalls,
    rowBlocksScanned: mode === 'all' || (mode === 'auto' && rowBlockCalls <= config.blockCommentCallCap),
    childCalls,
    itemCalls: items,
  };
}

function searchSize(objects: SearchObject[]): RunSize & { rowBlockCalls: number; rowBlocksScanned: boolean } {
  return { pages: objects.filter((o) => o.kind === 'page').length, databases: objects.filter((o) => o.kind === 'database').length, files: 0, fileBytes: 0, threads: 0, comments: 0, rowBlockCalls: 0, rowBlocksScanned: false };
}

async function freeBytesOf(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

// --- search and the inventory draft -----------------------------------------------------------------

type SearchObject = { id: string; kind: 'page' | 'database'; topLevel: boolean; owner: string | null; title: string };

/** Everything the integration reads (`POST /v1/search`, 100 a call): pages, rows and databases (a data source counts as its database). */
async function searchAll(notion: NotionClient): Promise<SearchObject[]> {
  const out = new Map<string, SearchObject>();
  const pages = notion.paginate<Record<string, unknown>>((cursor) => notion.search<Page<Record<string, unknown>>>({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }));
  for await (const o of pages) {
    const parent = (o.parent ?? {}) as { type?: string; database_id?: string };
    let id = typeof o.id === 'string' ? uuidOf(o.id) : null;
    let kind: 'page' | 'database' | null = o.object === 'page' ? 'page' : o.object === 'database' ? 'database' : null;
    let top = parent.type === 'workspace' || parent.type === 'teamspace_id';
    if (o.object === 'data_source') {
      // 2025-09-03 lists data sources: the database is the object that has a place.
      const dbParent = (o.database_parent ?? {}) as { type?: string };
      id = uuidOf(parent.database_id ?? '');
      kind = 'database';
      top = dbParent.type === 'workspace' || dbParent.type === 'teamspace_id';
    }
    if (!id || !kind || out.has(id)) continue;
    const creator = (o.created_by as { id?: unknown } | undefined)?.id;
    out.set(id, { id, kind, topLevel: top, owner: typeof creator === 'string' ? (uuidOf(creator) ?? null) : null, title: titleOf(o) });
  }
  return [...out.values()];
}

const topLevel = (objects: SearchObject[]) => objects.filter((o) => o.topLevel);

function titleOf(o: Record<string, unknown>): string {
  const rich = (list: unknown) => (Array.isArray(list) ? list.map((t) => (t as { plain_text?: string }).plain_text ?? '').join('') : '');
  if (Array.isArray(o.title)) return rich(o.title);
  for (const v of Object.values((o.properties ?? {}) as Record<string, { type?: string; title?: unknown }>)) if (v?.type === 'title') return rich(v.title);
  return '';
}

/**
 * `inventory.draft.json`: the roots Notion's API shows (top-level pages and databases with their
 * creator as the owner), every field the API cannot answer left for the owner: `space` is a text
 * saying what to write, and teamspaces, favorites, templates and full-width pages are empty. It does
 * not validate as an inventory until filled. Titles and people's names go to a notes file beside it.
 */
async function writeDraft(dir: string, objects: SearchObject[], users: NotionUser[]): Promise<void> {
  const roots = topLevel(objects).map((o) => ({
    id: o.id,
    kind: o.kind,
    owner: o.owner ?? 'DOLDURUN: sahibin Notion kullanıcı kimliği',
    space: `DOLDURUN: { "kind": "teamspace", "teamspace": "<teamspace kimliği>" } ya da { "kind": "private", "owner": "${o.owner ?? '<kimlik>'}" }`,
  }));
  const draft = { teamspaces: [], roots, favorites: [], templates: [], overrides: {}, full_width: [] };
  await writePrivate(join(dir, INVENTORY_DRAFT), `${JSON.stringify(draft, null, 2)}\n`);
  const notes = {
    roots: topLevel(objects).map((o) => ({ id: o.id, kind: o.kind, title: o.title })),
    people: users.map((u) => ({ id: u.id, name: u.name ?? null, type: u.type ?? null })),
    fill: [
      'teamspaces: her Notion teamspace\'i (notion_id, name, access, is_default, members, target: existing ya da new)',
      'roots[].space: teamspace ya da sahibin özel bölümü; space_override ve shares gerekiyorsa',
      'favorites, templates (şablonu olan veritabanları), full_width, overrides (bağlı görünüm, yer imi), views (REST görünümü yoksa)',
    ],
  };
  await writePrivate(join(dir, INVENTORY_DRAFT_NOTES), `${JSON.stringify(notes, null, 2)}\n`);
}
