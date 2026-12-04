import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli';
import { DEFAULT_CONFIG } from '../src/config';
import { extract } from '../src/extract/walk';
import { INVENTORY_FILE } from '../src/inventory';
import { Ledger } from '../src/ledger';
import { load } from '../src/load/send';
import { buildRecords } from '../src/load/plan';
import { REPORT_KEYS, ReportSink } from '../src/report-keys';
import { runDir } from '../src/run-dir';
import { FAKE_TOKEN, fakeNotion, type FakeNotion } from './fake-notion';
import { IDS, inventory, PROP, RELATED, workspace } from './fixtures/workspace';

// Plan 8 Task 11: the end-to-end rehearsal against a LOCAL Worker (`npm run test:e2e -w tools/migrate`):
// `wrangler dev` with both configs on E2E_PORT (default 8799) and a fresh local D1 under E2E_STATE
// (e2e/serve.mjs's startLocalWorker), an owner bootstrapped with the run's own secret, a run opened
// through the owner's session, `extract` against the in-memory Notion (fake-notion.ts), `load`,
// `verify`, the lock during the run and the close. Nothing reaches Notion or any other host.

const ENABLED = process.env.MIGRATE_E2E === '1';
const ROOT = join(import.meta.dirname, '..', '..', '..');
const RUNS = join(import.meta.dirname, '..', '.runs');
const OWNER_EMAIL = 'ayse@ernation.test';

type Worker = { url: string; stop: () => Promise<void>; secret: string };
let worker: Worker;
let base: string;
let dir: string;
let fake: FakeNotion;
let cookie = '';
let key = '';
let runId = '';

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${worker.url}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON.
  }
  return { status: res.status, body: json, headers: res.headers };
}

const io = () => ({
  out: () => undefined,
  err: () => undefined,
  base,
  secret: async (service: string) => (service === 'ernation-migrate-import' ? key : FAKE_TOKEN),
  notionFetch: fake.fetch,
});

describe.skipIf(!ENABLED)('end-to-end against a local Worker', () => {
  beforeAll(async () => {
    const serve = (await import(pathToFileURL(join(ROOT, 'e2e', 'serve.mjs')).href)) as { startLocalWorker: (o: object) => Promise<Worker> };
    worker = await serve.startLocalWorker({ state: process.env.E2E_STATE ?? 'e2e/.state-migrate', wait: true, timeoutMs: 300_000 });
    // The owner: bootstrapped with the run's own secret, joined with a throwaway key (no password is typed).
    const invite = await call('POST', '/auth/invite', { email: OWNER_EMAIL }, { 'x-bootstrap': worker.secret });
    const joined = await call('POST', '/auth/join', { token: new URL(String(invite.body.url)).hash.slice(1), key: randomBytes(32).toString('base64url'), salt: randomBytes(16).toString('base64url'), name: 'Ayşe Sahip' });
    expect(joined.status).toBe(200);
    cookie = joined.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const run = await call('POST', '/api/import/runs', {});
    expect(run.status).toBe(201);
    key = String(run.body.key);
    runId = String((run.body.run as { id: string }).id);

    await mkdir(RUNS, { recursive: true });
    base = await mkdtemp(join(RUNS, 'e2e-'));
    dir = runDir('yerel', base);
    const ws = workspace();
    // The relation targets and the orphan synced original outside the roots are in Notion's trash (a 404 would be a difference: P8-R99).
    ws.outsideTrashed = new Set([IDS.otherDataSource, IDS.orphanOriginal, ...RELATED]);
    fake = fakeNotion(ws);
    const inv = inventory();
    writeFileSync(join(dir, INVENTORY_FILE), JSON.stringify(inv));
    writeFileSync(join(dir, 'migrate.config.json'), JSON.stringify({ targets: { local: worker.url } }));
    // Bora has no ErNation account here: a placeholder (people.json is the owner's file).
    writeFileSync(join(dir, 'people.json'), JSON.stringify({ map: {}, placeholders: [IDS.bora] }));
    const ledger = await Ledger.open(dir);
    await fake.drive(extract({ client: fake.client(), ledger, dir, inventory: inv, config: structuredClone(DEFAULT_CONFIG), fetchFile: fake.fetchFile, fileHosts: ['notion.test'] }));
    // The fixture's accepted.json: every api_unavailable / phase2 item the transform reports, by id (P8-R99).
    const sink = new ReportSink();
    const people = new Map([[IDS.ayse, 'placeholder-ayse'], [IDS.bora, 'placeholder-bora']]);
    buildRecords(dir, inv, { people, origin: 'http://localhost', report: sink });
    const acceptable = sink
      .items()
      .filter((i) => REPORT_KEYS[i.what] === 'api_unavailable' || REPORT_KEYS[i.what] === 'phase2')
      .map((i) => ({ what: i.what, objects: [i.object], ...(i.detail ? { detail: i.detail } : {}), by: OWNER_EMAIL, at: '2026-12-04' }));
    const notesFile = join(dir, 'report', 'extract-notes.json');
    const notes = (existsSync(notesFile) ? JSON.parse(readFileSync(notesFile, 'utf8')) : []) as { key: string; id: string; detail?: string }[];
    for (const n of notes) if (Object.hasOwn(REPORT_KEYS, n.key)) acceptable.push({ what: n.key as never, objects: [n.id], ...(n.detail ? { detail: n.detail } : {}), by: OWNER_EMAIL, at: '2026-12-04' });
    // The relation into a data source outside the roots is not carried: accepted by its own id (P8-R103).
    acceptable.push({ what: 'property:dropped' as never, objects: [`${IDS.database}:${PROP.related}`], by: OWNER_EMAIL, at: '2026-12-04' });
    writeFileSync(join(dir, 'accepted.json'), JSON.stringify({ accepted: acceptable }));
  }, 400_000);

  afterAll(async () => {
    await worker?.stop();
    if (base) await rm(base, { recursive: true, force: true });
  });

  it('the fixture workspace migrates with zero diffs', async () => {
    const loaded = await main(['load', '--run', 'yerel', '--settle-now'], io());
    expect(loaded).toBe(0);
    // The comment sweep is Notion's: the fixture has none, so its record is written as `delta --comments-sweep` leaves it.
    mkdirSync(join(dir, 'map'), { recursive: true });
    writeFileSync(join(dir, 'map', 'freeze.json'), JSON.stringify({ started: '2026-11-26T09:00:00.000Z', id: 'e2e-freeze' }));
    writeFileSync(join(dir, 'map', 'comments-sweep.json'), JSON.stringify({ started: '2026-11-26T09:01:00.000Z', done: true, freeze: 'e2e-freeze' }));
    // verify runs after the load's last answer (never on a timer).
    const out: string[] = [];
    const code = await main(['verify', '--run', 'yerel'], { ...io(), out: (l: string) => out.push(l), err: (l: string) => out.push(l) });
    expect(out.join('\n')).toContain('Fark: 0');
    expect(code).toBe(0);
  }, 300_000);

  it('a second load is all unchanged', async () => {
    const ledger = await Ledger.open(dir);
    const r = await load({ dir, target: worker.url, key, ledger, config: { ...structuredClone(DEFAULT_CONFIG), targets: { local: worker.url, staging: '', production: '' } }, settleNow: true });
    expect(r.failures).toEqual([]);
    expect(r.applied).toBe(0);
    // A fresh ledger sends every record again: the server answers each `unchanged` (Task 3's hash).
    const fresh = await mkdtemp(join(RUNS, 'e2e-again-'));
    try {
      const again = runDir('yerel', fresh);
      for (const f of ['inventory.json', 'people.json', 'migrate.config.json']) writeFileSync(join(again, f), readFileSync(join(dir, f)));
      for (const f of ['extract', 'files', 'report']) cpSync(join(dir, f), join(again, f), { recursive: true });
      cpSync(join(dir, 'map', 'files.json'), join(again, 'map', 'files.json'));
      const l2 = await Ledger.open(again);
      const r2 = await load({ dir: again, target: worker.url, key, ledger: l2, config: { ...structuredClone(DEFAULT_CONFIG), targets: { local: worker.url, staging: '', production: '' } }, settleNow: true });
      expect(r2.failures).toEqual([]);
      expect(r2.sent).toBeGreaterThan(0);
      expect(r2.applied).toBe(0);
      expect(r2.unchanged).toBe(r2.sent);
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  }, 300_000);

  it('during the load imported pages refuse a PATCH with 409 import_locked while a page made by hand in the same teamspace is edited', async () => {
    const mine = await call('POST', '/api/pages', { parent: { kind: 'teamspace', id: IDS.teamspace }, title: 'Elle yapılan' });
    expect(mine.status).toBe(201);
    const own = (mine.body.page as { id: string }).id;
    expect((await call('PATCH', `/api/pages/${own}`, { title: 'Elle yapılan, düzenlendi' })).status).toBe(200);
    const locked = await call('PATCH', `/api/pages/${IDS.child}`, { title: 'Değişmemeli' });
    expect(locked).toMatchObject({ status: 409, body: { code: 'import_locked' } });
    const cell = await call('PATCH', `/api/pages/${IDS.row3}/properties`, { values: { Pn: 7 } });
    expect(cell).toMatchObject({ status: 409, body: { code: 'import_locked' } });
  });

  it('after close the imported pages are editable on REST and through a warm Workspace DO, no page has import_run and /api/changes has a new epoch', async () => {
    const before = await call('GET', '/api/changes?since=0');
    // Warm the Workspace DO on the imported database (a read right before the close).
    expect((await call('GET', `/api/pages/${IDS.row3}/properties`)).status).toBe(200);
    const closed = await call('POST', `/api/import/runs/${runId}/close`, {});
    expect(closed.status).toBe(200);
    // A cell write right after close, through the warm DO.
    const cell = await call('PATCH', `/api/pages/${IDS.row3}/properties`, { values: { Pn: 7 } });
    expect(cell.status).toBe(200);
    expect((await call('PATCH', `/api/pages/${IDS.child}`, { title: 'Alt Sayfa, düzenlendi' })).status).toBe(200);
    const status = await call('GET', '/api/import/status');
    expect(status.body).toMatchObject({ run: { state: 'closed' }, locked_pages: 0 });
    const after = await call('GET', '/api/changes?since=0');
    expect(after.body.epoch).not.toBe(before.body.epoch);
  });
});
