import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, MigrateError, type MigrateConfig } from '../src/config';
import { extract } from '../src/extract/walk';
import { INVENTORY_FILE, type Inventory } from '../src/inventory';
import { Ledger } from '../src/ledger';
import type { NotionDatabase, NotionDataSource, NotionPage } from '../src/notion/types';
import { CONNECT_HINT, estimateRun, IMPORT_RUN_FILE, INVENTORY_DRAFT, PEOPLE_NOTES, preflight, PREFLIGHT_FILE, type PreflightResult } from '../src/preflight';
import { runDir } from '../src/run-dir';
import type { SecretService } from '../src/secrets';
import { FAKE_IMPORT_KEY, FAKE_ORIGIN, fakeErnation, type FakeErnationOptions } from './fake-ernation';
import { FAKE_TOKEN, fakeNotion, type FakeNotion } from './fake-notion';
import { id, IDS, inventory, RELATED, text, workspace, type FakeWorkspace } from './fixtures/workspace';

// Plan 8 Task 12: preflight finds every refusal before any load (F3, F4(a), F11, F14, F20, F21, F27,
// F30, F33, F46, F47, F52). Notion is the in-memory fake (read-only, as the real client), ErNation the
// in-memory import API; the Keychain is a fake function. Nothing reaches a network or `security`.

const RUNS = join(import.meta.dirname, '..', '.runs');
const ERN = { ayse: id(0xa001), bora: id(0xa002) };
const ACCOUNTS = [
  { id: ERN.ayse, email: 'Ayse@ernation.test' },
  { id: ERN.bora, email: 'bora@ernation.test' },
];
const GB = 1024 ** 3;

let base: string;
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'preflight-'));
  dir = runDir('r', base);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const config = (over: Partial<MigrateConfig> = {}): MigrateConfig => ({ ...structuredClone(DEFAULT_CONFIG), ...over });

/** The fixture read by Task 7's walk into the run folder, with its inventory. */
async function extracted(o: { ws?: FakeWorkspace; viewsEndpoint?: boolean } = {}): Promise<FakeNotion> {
  const fake = fakeNotion(o.ws ?? workspace(), { viewsEndpoint: o.viewsEndpoint ?? true });
  const inv = inventory();
  writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
  await fake.drive(
    extract({ client: fake.client(), ledger: await Ledger.open(dir), dir, inventory: inv, config: config(), fetchFile: fake.fetchFile, fileHosts: ['notion.test'], now: () => new Date('2026-11-26T09:00:00.000Z') }),
  );
  return fake;
}

const writeInventory = (inv: Inventory) => writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));

type Run = { notion: FakeNotion; ern?: FakeErnationOptions; config?: Partial<MigrateConfig>; missing?: SecretService[]; freeBytes?: number; target?: string };

async function run(o: Run): Promise<PreflightResult & { ernation: ReturnType<typeof fakeErnation> }> {
  const ernation = fakeErnation({ accounts: ACCOUNTS, ...o.ern });
  const secret = async (service: SecretService) => {
    if (o.missing?.includes(service)) throw new MigrateError('secret_missing', `Anahtar zincirinde ${service} kaydı yok.`);
    return service === 'ernation-migrate-notion' ? FAKE_TOKEN : FAKE_IMPORT_KEY;
  };
  const r = await o.notion.drive(
    preflight({
      dir,
      config: config(o.config),
      target: o.target ?? FAKE_ORIGIN,
      secret,
      notionClient: () => o.notion.client(),
      fetch: ernation.fetch,
      freeBytes: async () => o.freeBytes ?? 100 * GB,
    }),
  );
  return { ...r, ernation };
}

const check = (r: PreflightResult, name: string) => {
  const c = r.checks.find((x) => x.name === name);
  if (!c) throw new Error(`no check ${name}`);
  return c;
};

/** Writes extra databases (and their data sources) into the extract, under the fixture's root page. */
function addDatabases(list: { db: string; ds: NotionDataSource }[]): void {
  for (const { db, ds } of list) {
    const database: NotionDatabase = {
      object: 'database',
      id: db,
      parent: { type: 'page_id', page_id: IDS.root },
      title: text('Ek'),
      icon: null,
      cover: null,
      created_time: '2026-11-20T10:00:00.000Z',
      last_edited_time: '2026-11-20T10:00:00.000Z',
      in_trash: false,
      is_inline: false,
      data_sources: [{ id: ds.id, name: 'Ek' }],
    };
    writeFileSync(join(dir, 'extract', 'databases', `${db}.json`), JSON.stringify(database));
    writeFileSync(join(dir, 'extract', 'data_sources', `${ds.id}.json`), JSON.stringify({ ...ds, parent: { type: 'database_id', database_id: db } }));
  }
}

const dataSource = (dsId: string, properties: NotionDataSource['properties']): NotionDataSource => ({
  object: 'data_source',
  id: dsId,
  title: text('Ek'),
  properties: { Ad: { id: 'title', name: 'Ad', type: 'title', title: {} }, ...properties },
});
const relation = (pid: string, ds: string) => ({ id: pid, name: `İlişki ${pid}`, type: 'relation', relation: { data_source_id: ds, type: 'single_property', single_property: {} } });
const rollup = (pid: string, rel: string, target: string, fn = 'sum') => ({
  id: pid,
  name: `Toplam ${pid}`,
  type: 'rollup',
  rollup: { relation_property_id: rel, relation_property_name: `İlişki ${rel}`, rollup_property_id: target, rollup_property_name: target, function: fn },
});
const numberProp = (pid: string) => ({ id: pid, name: `Sayı ${pid}`, type: 'number', number: { format: 'number' } });

describe('preflight', () => {
  it('all checks pass on the fixture', async () => {
    const notion = await extracted();
    const r = await run({ notion });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual(['secrets', 'notion', 'inventory', 'owners', 'people', 'schemas', 'values', 'shares', 'views', 'files', 'ernation', 'estimate']);
    // The people check asks ErNation without writing anything (dry_run), and the owner of every root is named.
    expect(r.ernation.dryRuns.length).toBeGreaterThan(0);
    expect(r.ernation.people.size).toBe(0);
    expect(check(r, 'owners').detail).toContain(IDS.ayse);
    expect(r.estimate.rowsWritten).toBeGreaterThan(0);
    expect(r.estimate.days).toBe(1);
    expect(r.estimate.notionCalls).toBeGreaterThan(0);
    expect(r.estimate.commentCalls).toBeGreaterThan(0);
    // The result is kept in the run folder, never the token or the key.
    const saved = readFileSync(join(dir, 'report', PREFLIGHT_FILE), 'utf8');
    expect(JSON.parse(saved).ok).toBe(true);
    expect(saved).not.toContain(FAKE_TOKEN);
    expect(saved).not.toContain(FAKE_IMPORT_KEY);
    // Notion was only read.
    expect(notion.log.every((q) => q.method === 'GET' || q.path === '/v1/search' || /\/query$/.test(q.path))).toBe(true);
  });

  it('a missing Keychain item fails the secrets check and names the command, without crashing', async () => {
    const notion = await extracted();
    const r = await run({ notion, missing: ['ernation-migrate-import'] });
    expect(check(r, 'secrets').ok).toBe(false);
    expect(check(r, 'secrets').detail).toContain('ernation-migrate-import');
    expect(check(r, 'ernation').ok).toBe(false);
    expect(r.ok).toBe(false);
  });

  it('a root the integration cannot read is listed with the connect hint', async () => {
    const notion = await extracted();
    const inv = inventory();
    const unread = id(0x777);
    inv.roots.push({ id: unread, kind: 'page', owner: IDS.ayse, space: { kind: 'private', owner: IDS.ayse } });
    writeInventory(inv);
    const r = await run({ notion });
    const c = check(r, 'inventory');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(unread);
    expect(c.detail).toContain(CONNECT_HINT);
    expect(CONNECT_HINT).toBe('Bu sayfayı entegrasyona bağlayın: ••• › Bağlantılar › ErNation taşıma');
  });

  it('a connected page missing from the inventory is a warning, not a failure', async () => {
    const notion = await extracted();
    const inv = inventory();
    inv.roots = inv.roots.filter((x) => x.id !== IDS.private);
    writeInventory(inv);
    const r = await run({ notion });
    const c = check(r, 'inventory');
    expect(c.ok).toBe(true);
    expect(c.warnings?.join('\n')).toContain(IDS.private);
    expect(c.warnings?.join('\n')).toContain('bağlı ama envanterde yok');
  });

  it('with no inventory, preflight writes a draft from Notion for the owner to fill', async () => {
    const notion = await extracted();
    await rm(join(dir, INVENTORY_FILE));
    const r = await run({ notion });
    const c = check(r, 'inventory');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(INVENTORY_DRAFT);
    const draft = JSON.parse(readFileSync(join(dir, INVENTORY_DRAFT), 'utf8')) as { roots: { id: string; kind: string; owner: string; space: unknown }[] };
    // Every top-level page and database the integration reads, with Notion's creator as the owner; the space is the owner's to fill.
    expect(draft.roots.map((x) => x.id).sort()).toEqual([IDS.root, IDS.private].sort());
    expect(draft.roots.every((x) => x.owner === IDS.ayse && typeof x.space === 'string')).toBe(true);
    expect(existsSync(join(dir, INVENTORY_FILE))).toBe(false);
  });

  it('a root owned by another person is reported with its owner', async () => {
    const notion = await extracted();
    const inv = inventory();
    inv.roots[1] = { ...inv.roots[1]!, owner: IDS.bora, space: { kind: 'private', owner: IDS.bora } };
    writeInventory(inv);
    let r = await run({ notion });
    expect(check(r, 'owners').ok).toBe(true);
    expect(check(r, 'owners').detail).toContain(`${IDS.private}: sahibi ${IDS.bora}`);
    // Ids only in what is printed (review round 1): the names stay in the run folder's notes.
    expect(JSON.stringify(r.checks)).not.toContain('Bora Test');
    expect(JSON.parse(readFileSync(join(dir, 'report', PEOPLE_NOTES), 'utf8'))[IDS.bora]).toBe('Bora Test');
    // The same owner without an ErNation account: the root has nowhere to go.
    r = await run({ notion, ern: { accounts: [ACCOUNTS[0]!] } });
    expect(check(r, 'owners').ok).toBe(false);
    expect(check(r, 'owners').detail).toContain(IDS.private);
    // Accepted by name as a placeholder (people.json): reported, not a failure.
    writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: {}, placeholders: [IDS.bora] }));
    r = await run({ notion, ern: { accounts: [ACCOUNTS[0]!] } });
    expect(check(r, 'owners').ok).toBe(true);
    expect(check(r, 'owners').detail).toContain('yer tutucu');
  });

  it('a person without an account and not accepted as a placeholder fails the people check', async () => {
    const notion = await extracted();
    let r = await run({ notion, ern: { accounts: [ACCOUNTS[0]!] } });
    expect(check(r, 'people').ok).toBe(false);
    expect(check(r, 'people').detail).toContain(IDS.bora);
    // An account still waiting for the owner's approval is not enough either.
    r = await run({ notion, ern: { accounts: [ACCOUNTS[0]!], pending: [ACCOUNTS[1]!] } });
    expect(check(r, 'people').ok).toBe(false);
    expect(check(r, 'people').detail).toContain('onay bekliyor');
    writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: {}, placeholders: [IDS.bora] }));
    r = await run({ notion, ern: { accounts: [ACCOUNTS[0]!] } });
    expect(check(r, 'people').ok).toBe(true);
    // Every person without an exact email match is listed.
    expect(check(r, 'people').detail).toContain(IDS.bora);
  });

  it('a relation cycle validates and a rollup of a rollup is listed', async () => {
    const notion = await extracted();
    const db = (n: number) => id(0xd00 + n);
    const ds = (n: number) => id(0xe00 + n);
    // A → B → C → A.
    addDatabases([
      { db: db(1), ds: dataSource(ds(1), { ab: relation('ab', ds(2)) }) },
      { db: db(2), ds: dataSource(ds(2), { bc: relation('bc', ds(3)) }) },
      { db: db(3), ds: dataSource(ds(3), { ca: relation('ca', ds(1)), n: numberProp('n') }) },
    ]);
    let r = await run({ notion });
    expect(check(r, 'schemas').ok).toBe(true);
    // B sums C's number; A sums B's sum.
    addDatabases([
      { db: db(1), ds: dataSource(ds(1), { ab: relation('ab', ds(2)), rr: rollup('rr', 'ab', 'rb') }) },
      { db: db(2), ds: dataSource(ds(2), { bc: relation('bc', ds(3)), rb: rollup('rb', 'bc', 'n') }) },
    ]);
    r = await run({ notion });
    expect(check(r, 'schemas').ok).toBe(false);
    expect(check(r, 'schemas').detail).toContain(`${db(1)} rr rollup_of_rollup`);
  });

  it('a bad unique-ID prefix and a duplicate prefix are listed', async () => {
    const notion = await extracted();
    const uid = (prefix: string) => ({ id: 'uid', name: 'ID', type: 'unique_id', unique_id: { prefix } });
    addDatabases([
      { db: id(0xd11), ds: dataSource(id(0xe11), { ID: uid('ÇOK-UZUN-ÖNEK') }) },
      { db: id(0xd12), ds: dataSource(id(0xe12), { ID: uid('GRV') }) },
      { db: id(0xd13), ds: dataSource(id(0xe13), { ID: uid('GRV') }) },
    ]);
    let r = await run({ notion });
    const c = check(r, 'schemas');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(`${id(0xd11)} uid_prefix_invalid`);
    expect(c.detail).toContain(`GRV: ${id(0xd12)}, ${id(0xd13)}`);
    // The user picks new prefixes in migrate.config.json: preflight passes with them.
    r = await run({ notion, config: { uidPrefixes: { [id(0xd11)]: 'COK', [id(0xd13)]: 'GRV2' } } });
    expect(check(r, 'schemas').ok).toBe(true);
  });

  it('a regex back-reference is listed as formula:unsupported', async () => {
    const notion = await extracted();
    const zero = '00000000-0000-0000-0000-000000000000';
    addDatabases([
      {
        db: id(0xd21),
        ds: dataSource(id(0xe21), {
          Not: { id: 'nt', name: 'Not', type: 'rich_text', rich_text: {} },
          // A property id with a colon: the construct is split off at the last one.
          Eş: { id: 'f:x', name: 'Eş', type: 'formula', formula: { expression: `test({{notion:block_property:nt:${zero}:x}}, "(gizli)\\\\1")` } },
        }),
      },
    ]);
    const r = await run({ notion });
    const c = check(r, 'schemas');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(`${id(0xd21)} f:x formula:unsupported regex_unsupported`);
    // Never the formula's text.
    expect(JSON.stringify(r.checks)).not.toContain('gizli');
  });

  it('a formula that passes the strict check but fails on a row is listed with its cell count, never its text (P8-R97 F4)', async () => {
    const notion = await extracted();
    const db = id(0xd31);
    const ds = id(0xe31);
    const zero = '00000000-0000-0000-0000-000000000000';
    addDatabases([
      {
        db,
        ds: dataSource(ds, {
          Not: { id: 'nt', name: 'Not', type: 'rich_text', rich_text: {} },
          Desen: { id: 'ds', name: 'Desen', type: 'rich_text', rich_text: {} },
          Eş: { id: 'fx', name: 'Eş', type: 'formula', formula: { expression: `test({{notion:block_property:nt:${zero}:x}}, {{notion:block_property:ds:${zero}:x}})` } },
        }),
      },
    ]);
    const row = (n: number, pattern: string): NotionPage => ({
      object: 'page',
      id: id(0xf00 + n),
      parent: { type: 'data_source_id', data_source_id: ds, database_id: db },
      icon: null,
      cover: null,
      created_time: '2026-11-20T10:00:00.000Z',
      created_by: { object: 'user', id: IDS.ayse },
      last_edited_time: '2026-11-20T10:00:00.000Z',
      last_edited_by: { object: 'user', id: IDS.ayse },
      in_trash: false,
      properties: {
        Ad: { id: 'title', type: 'title', title: text(`Satır ${n}`) },
        Not: { id: 'nt', type: 'rich_text', rich_text: text('aa gizli-deger') },
        Desen: { id: 'ds', type: 'rich_text', rich_text: text(pattern) },
      },
    });
    // Two rows whose pattern is a back-reference (refused at run time), one plain.
    for (const [n, pat] of [[1, '(a)\\1'], [2, '(a)\\1'], [3, 'a+']] as const) writeFileSync(join(dir, 'extract', 'pages', `${id(0xf00 + n)}.json`), JSON.stringify(row(n, pat)));
    const r = await run({ notion });
    const c = check(r, 'schemas');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(`${db} fx formula:runtime regex_unsupported ×2`);
    expect(c.detail).not.toContain('formula:unsupported');
    expect(JSON.stringify(r.checks)).not.toContain('gizli-deger');
  });

  it('a linked database (another object over the same data source) is a view: no duplicate prefix, one refusal line (P8-R97 F5)', async () => {
    const notion = await extracted();
    const zero = '00000000-0000-0000-0000-000000000000';
    const db = id(0xd41);
    const ds = dataSource(id(0xe41), {
      ID: { id: 'uid', name: 'ID', type: 'unique_id', unique_id: { prefix: 'GRV' } },
      Not: { id: 'nt', name: 'Not', type: 'rich_text', rich_text: {} },
      Eş: { id: 'fx', name: 'Eş', type: 'formula', formula: { expression: `test({{notion:block_property:nt:${zero}:x}}, "(a)\\\\1")` } },
    });
    addDatabases([{ db, ds }]);
    // The linked copy: its own database object over A's data source (whose parent stays A).
    const copy = id(0xd42);
    writeFileSync(
      join(dir, 'extract', 'databases', `${copy}.json`),
      JSON.stringify({ object: 'database', id: copy, parent: { type: 'page_id', page_id: IDS.child }, title: text('Bağlı'), icon: null, cover: null, created_time: '2026-11-20T10:00:00.000Z', last_edited_time: '2026-11-20T10:00:00.000Z', in_trash: false, is_inline: true, data_sources: [{ id: ds.id, name: 'Ek' }] }),
    );
    const r = await run({ notion });
    const c = check(r, 'schemas');
    expect(c.detail).not.toContain('önek iki kez');
    expect(c.detail.split('\n').filter((l) => l.includes('formula:unsupported'))).toEqual([`${db} fx formula:unsupported regex_unsupported`]);
    expect(c.detail).not.toContain(copy);
  });

  it('the pages to share: relation values, page mentions and page links whose target the extract did not read are listed by id (Task 11c carry, P8-R106)', async () => {
    const notion = await extracted();
    const outsideRow = '0b5e0000-0000-4000-8000-00000000aa01';
    const outsidePage = '0b5e0000-0000-4000-8000-00000000aa02';
    const outsideLink = '0b5e0000-0000-4000-8000-00000000aa03';
    const path = join(dir, 'extract', 'pages', `${IDS.row1}.json`);
    const row = JSON.parse(readFileSync(path, 'utf8')) as NotionPage;
    row.properties.Dış = { id: 'dx', type: 'relation', relation: [{ id: outsideRow }, { id: IDS.row1 }], has_more: false } as never;
    writeFileSync(path, JSON.stringify(row));
    const blocksPath = join(dir, 'extract', 'blocks', `${IDS.child}.json`);
    const blocks = JSON.parse(readFileSync(blocksPath, 'utf8')) as object[];
    blocks.push(
      { object: 'block', id: '0b5e0000-0000-4000-8000-00000000bb01', type: 'paragraph', has_children: false, paragraph: { rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: outsidePage.replaceAll('-', '') } }, plain_text: 'Gizli', href: null, annotations: {} }] }, children: [] },
      { object: 'block', id: '0b5e0000-0000-4000-8000-00000000bb02', type: 'link_to_page', has_children: false, link_to_page: { type: 'page_id', page_id: outsideLink }, children: [] },
    );
    writeFileSync(blocksPath, JSON.stringify(blocks));
    const r = await run({ notion });
    const c = check(r, 'shares');
    // A warning, not a failure: the owner shares them with the connection, or accepts the lost links.
    expect(c.ok).toBe(true);
    // The fixture's rows already name 30 rows of a data source it does not read (RELATED).
    expect(c.detail).toContain(`${RELATED.length + 3} sayfa`);
    expect(c.detail).toContain('report/preflight-share.json');
    const listed = JSON.parse(readFileSync(join(dir, 'report', 'preflight-share.json'), 'utf8')) as { share: { id: string; via: string[] }[] };
    expect(listed.share.map((x) => x.id).sort()).toEqual([...RELATED, outsideRow, outsidePage, outsideLink].sort());
    expect(listed.share.find((x) => x.id === outsidePage)!.via).toEqual(['mention']);
    // Ids only: no title or text of a page it names.
    expect(JSON.stringify(listed)).not.toContain('Gizli');
  });

  // Rehearsal 2026-12-04: preflight evaluates formulas over the extract's rows; a relation value naming a row it
  // reads is no loss, so only a target the extract lacks is listed in the schemas warnings (5,494 false alarms).
  it('the schemas warnings list only relation values whose target the extract lacks, never rows it reads', async () => {
    const notion = await extracted();
    // A kept relation (to the database's own data source) whose values name a row the extract reads and one it lacks.
    const dsPath = join(dir, 'extract', 'data_sources', `${IDS.dataSource}.json`);
    const ds = JSON.parse(readFileSync(dsPath, 'utf8')) as NotionDataSource;
    ds.properties.Öz = relation('oz', IDS.dataSource) as never;
    writeFileSync(dsPath, JSON.stringify(ds));
    const rowPath = join(dir, 'extract', 'pages', `${IDS.row1}.json`);
    const row1 = JSON.parse(readFileSync(rowPath, 'utf8')) as NotionPage;
    const lacking = '0b5e0000-0000-4000-8000-00000000aa09';
    row1.properties.Öz = { id: 'oz', type: 'relation', relation: [{ id: IDS.row2 }, { id: lacking }], has_more: false } as never;
    writeFileSync(rowPath, JSON.stringify(row1));
    const r = await run({ notion });
    const warnings = check(r, 'schemas').warnings ?? [];
    expect(warnings.filter((w) => w.includes(IDS.row2))).toEqual([]);
    expect(warnings.filter((w) => w.includes('oz→'))).toEqual([expect.stringContaining(lacking)]);
  });

  it('a 25,000-character text value is counted', async () => {
    const notion = await extracted();
    const path = join(dir, 'extract', 'pages', `${IDS.row1}.json`);
    const row = JSON.parse(readFileSync(path, 'utf8')) as NotionPage;
    row.properties.Not = { id: 'nt', type: 'rich_text', rich_text: text('x'.repeat(25_000)) };
    writeFileSync(path, JSON.stringify(row));
    const r = await run({ notion });
    const c = check(r, 'values');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(`${IDS.database}: 1`);
    expect(c.detail).not.toContain('xxxx');
  });

  it('no views endpoint and no inventory views lists the databases', async () => {
    const notion = await extracted({ viewsEndpoint: false });
    let r = await run({ notion });
    const c = check(r, 'views');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain(IDS.database);
    // The linked view block too, until the inventory carries its view.
    expect(c.detail).toContain(IDS.linkedView);
    const inv = inventory();
    inv.views = { [IDS.database]: [{ type: 'table', name: 'Tablo' }], [IDS.linkedView]: [{ type: 'table', name: 'Bağlı' }] };
    writeInventory(inv);
    r = await run({ notion });
    expect(check(r, 'views').ok).toBe(true);
  });

  it('a 30 MB file is listed', async () => {
    const notion = await extracted();
    const indexPath = join(dir, 'files', 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as Record<string, unknown>;
    index['f'.repeat(64)] = { too_large: true, size: 30 * 1024 * 1024, name: 'büyük.mov', mime: 'video/quicktime' };
    writeFileSync(indexPath, JSON.stringify(index));
    const r = await run({ notion });
    const c = check(r, 'files');
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('30 MB');
    expect(c.detail).toContain('maxFileMb');
    // Sizes only: a file name is Notion content.
    expect(JSON.stringify(r.checks)).not.toContain('büyük.mov');
  });

  it('no email capability fails the email check', async () => {
    const ws = workspace();
    for (const u of ws.users) delete u.person;
    const notion = await extracted({ ws });
    const r = await run({ notion });
    expect(check(r, 'notion').ok).toBe(false);
    expect(check(r, 'notion').detail).toContain('e-posta');
  });

  it('a token that is not a bot fails the Notion check', async () => {
    const notion = fakeNotion(workspace(), { me: { object: 'user', id: IDS.ayse, type: 'person' } });
    writeInventory(inventory());
    const r = await run({ notion });
    expect(check(r, 'notion').ok).toBe(false);
  });

  it('no open import run fails the ErNation check', async () => {
    const notion = await extracted();
    let r = await run({ notion });
    // The run preflight saw open is kept for close-report (the answer must be this run's).
    expect(JSON.parse(readFileSync(join(dir, 'map', IMPORT_RUN_FILE), 'utf8'))).toEqual({ target: FAKE_ORIGIN, run: 'fa000000-0000-4000-8000-00000000f001' });
    r = await run({ notion, ern: { run: null } });
    expect(check(r, 'ernation').ok).toBe(false);
    r = await run({ notion, ern: { run: { id: id(0xf1), state: 'closed' } } });
    expect(check(r, 'ernation').ok).toBe(false);
  });

  it('too little free disk for twice the file bytes fails the estimate', async () => {
    const notion = await extracted();
    const r = await run({ notion, freeBytes: 10 });
    expect(check(r, 'estimate').ok).toBe(false);
    expect(check(r, 'estimate').detail).toContain('disk');
  });

  it('without an extract, the checks that read it say so and Notion still answers the rest', async () => {
    const notion = fakeNotion(workspace(), { viewsEndpoint: true });
    writeInventory(inventory());
    const r = await run({ notion });
    for (const name of ['secrets', 'notion', 'inventory', 'owners', 'people', 'views', 'ernation']) expect(check(r, name).ok, name).toBe(true);
    for (const name of ['schemas', 'values', 'files']) {
      expect(check(r, name).ok, name).toBe(false);
      expect(check(r, name).detail, name).toContain('extract');
    }
    // The estimate comes from what search lists.
    expect(r.estimate.rowsWritten).toBeGreaterThan(0);
  });
});

describe('estimateRun (F30)', () => {
  it('the estimate for 10,000 rows and 50 pages at 15 rows per page is ≥ 3 days at 70,000/day', () => {
    const e = estimateRun({ pages: 10_050, databases: 0, files: 0, comments: 0, threads: 0, fileBytes: 0 }, config({ measuredRowsPerPage: 15, d1WriteBudget: 70_000 }));
    expect(e.rowsWritten).toBeGreaterThanOrEqual(10_050 * 15);
    expect(e.days).toBeGreaterThanOrEqual(3);
  });
});
