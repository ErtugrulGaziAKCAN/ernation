import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check } from '../src/check';
import { drill } from '../src/drill';
import { heal } from '../src/heal';
import { migrate } from '../src/migrate';
import { nightly } from '../src/nightly';
import { loadManifest, restore } from '../src/restore';
import { DirStore } from '../src/store/dir';
import { Target } from '../src/target';
import { testKeyPair } from './helpers/age';

// Plan 9 Task 6: the whole path on two local Workers (`REQUIRE_AGE=1 npm run test:e2e -w tools/backup`): a source
// seeded through its API, a nightly through the real door into a folder store with the real `age`, a restore
// into a second, empty Worker started with RESTORE_MODE=on (each runs both Workers through e2e/serve.mjs's
// `startLocalWorker`; ports BACKUP_E2E_PORT (default 8851) and +1), then `check` with zero diffs. A second
// nightly after edits uploads deltas only; heal brings back files a limited restore left out. Not covered
// here: a comment thread's mark after the room reset needs a live Yjs socket (Worker tests cover the reseed).

const ENABLED = process.env.BACKUP_E2E === '1';
const ROOT = join(import.meta.dirname, '..', '..', '..');
const BASE_PORT = Number(process.env.BACKUP_E2E_PORT ?? 8851);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

type Worker = { url: string; persist: string; config: string; secret: string; stop: () => Promise<void> };
type Serve = { startLocalWorker: (o: object) => Promise<Worker> };

describe.skipIf(!ENABLED)('backup and restore across two local Workers', () => {
  let serve: Serve;
  let dir: string;
  let src: Worker;
  let dst: Worker | null = null;
  let cookie = '';
  let keys: { identity: string; recipient: string };
  const key = `erb_${randomBytes(32).toString('base64url')}`;
  let store: DirStore;
  let space = '';
  let pageIds: string[] = [];
  let firstNight = '';

  async function call(w: Worker, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${w.url}${path}`, {
      method,
      headers: { ...(body === undefined || body instanceof Uint8Array ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Not JSON.
    }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  const startDst = async (state: string) => {
    if (dst) await dst.stop();
    dst = await serve.startLocalWorker({ port: BASE_PORT + 1, state, vars: { RESTORE_MODE: 'on', BACKUP_KEY_SHA256: sha256(key) }, wait: true, timeoutMs: 300_000, stdio: 'ignore' });
    return dst;
  };
  const makePage = async (title: string, markdown?: string) => {
    const r = await call(src, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: space }, title });
    expect(r.status, r.text).toBe(201);
    const id = (r.body.page as { id: string }).id;
    if (markdown !== undefined) expect((await call(src, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown })).status).toBe(200);
    return id;
  };
  const night = (now: number) =>
    nightly({ target: new Target(src.url, key), store, recipients: [keys.recipient], now, tmp: join(dir, 'night'), repoDir: ROOT, log: () => undefined });
  const restoreInto = async (w: Worker, manifestId: string, extra: Partial<Parameters<typeof restore>[0]> = {}) => {
    // The target's schema is the night's migrations: applied from a temp copy, as the drill does.
    const manifest = await loadManifest(store, manifestId, join(dir, 'm'));
    await migrate({ manifest, repoDir: ROOT, upto: 'manifest', d1: 'DB', where: { local: { persistTo: w.persist } }, tmp: join(dir, 'mig') });
    return restore({ manifestId, store, target: new Target(w.url, key), identity: keys.identity, runDir: join(dir, 'run'), budget: Number.MAX_SAFE_INTEGER, resetRooms: true, repoDir: ROOT, log: () => undefined, ...extra });
  };
  const checkAgainst = (w: Worker, manifestId: string, skippedFiles: string[] = []) =>
    check({ manifestId, store, target: new Target(w.url, key), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'report'), repoDir: ROOT, skippedFiles });

  /** One row of a read-only query on a local Worker's D1. */
  const derivedOf = async (w: Worker) => {
    const { spawn } = await import('node:child_process');
    const out = await new Promise<string>((resolve, reject) => {
      let text = '';
      const c = spawn(join(ROOT, 'node_modules', '.bin', 'wrangler'), ['d1', 'execute', 'DB', '--local', '--persist-to', w.persist, '--config', w.config, '--json', '--command',
        `SELECT (SELECT COUNT(*) FROM row_access) AS access, (SELECT COUNT(*) FROM relation_refs) AS refs, (SELECT COUNT(*) FROM pages WHERE row_granted = 1) AS granted, (SELECT COUNT(*) FROM databases WHERE row_access_spec IS NOT NULL) AS spec, (SELECT COUNT(*) FROM pages_fts WHERE pages_fts MATCH 'r' || (SELECT replace(page_id, '-', '') FROM row_access LIMIT 1)) AS hits`],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CI: '1' } });
      c.stdout.on('data', (d: Buffer) => (text += d.toString()));
      c.once('close', (code) => (code === 0 ? resolve(text) : reject(new Error(`d1 execute ${code}`))));
    });
    return (JSON.parse(out) as { results: Record<string, number>[] }[])[0]!.results[0]!;
  };

  beforeAll(async () => {
    serve = (await import(pathToFileURL(join(ROOT, 'e2e', 'serve.mjs')).href)) as Serve;
    const tmpRoot = join(import.meta.dirname, '..', '.tmp');
    await mkdir(tmpRoot, { recursive: true });
    dir = await mkdtemp(join(tmpRoot, 'e2e-'));
    await mkdir(join(dir, 'run'), { recursive: true });
    keys = await testKeyPair(dir);
    store = new DirStore(join(dir, 'store'));
    src = await serve.startLocalWorker({ port: BASE_PORT, state: 'e2e/.state-backup-src', vars: { BACKUP_KEY_SHA256: sha256(key) }, wait: true, timeoutMs: 300_000, stdio: 'ignore' });
    const invite = await call(src, 'POST', '/auth/invite', { email: 'sahip@yedek.test' }, { 'x-bootstrap': src.secret });
    const joined = await call(src, 'POST', '/auth/join', {
      token: new URL(String(invite.body.url)).hash.slice(1),
      key: randomBytes(32).toString('base64url'),
      salt: randomBytes(16).toString('base64url'),
      name: 'Yedek Sahibi',
    });
    expect(joined.status, joined.text).toBe(200);
    cookie = joined.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const ts = await call(src, 'POST', '/api/teamspaces', { name: 'Yedek denemesi', access: 'open' });
    expect(ts.status, ts.text).toBe(201);
    space = (ts.body.teamspace as { id: string }).id;
    // 30 pages with Turkish bodies, one of 1.7 MB of CJK text.
    for (let i = 0; i < 30; i++) pageIds.push(await makePage(`Sayfa ${i} ğüşiöç`, `# Başlık ${i}\n\nTürkçe gövde ${i}: ığüşöç İĞÜŞÖÇ\n`));
    const big = await makePage('Büyük sayfa');
    pageIds.push(big);
    // A database with 50 rows.
    const db = await call(src, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: space }, title: 'Yedek veritabanı', properties: [] });
    expect(db.status, db.text).toBe(201);
    const dbId = (db.body.page as { id: string }).id;
    for (let i = 0; i < 50; i += 20) {
      const created = await call(src, 'POST', `/api/databases/${dbId}/rows`, { rows: Array.from({ length: Math.min(20, 50 - i) }, (_, k) => ({ title: `Satır ${i + k}` })) });
      expect(created.status, created.text).toBe(201);
    }
    // Files: 3 MB and an empty one, attached to a page.
    const withFiles = pageIds[0]!;
    const f3 = await call(src, 'POST', `/api/files?page=${withFiles}&name=uc-mb.bin`, new Uint8Array(randomBytes(3 * 1024 * 1024)), { 'content-type': 'application/octet-stream' });
    expect(f3.status, f3.text).toBe(201);
    const f0 = await call(src, 'POST', `/api/files?page=${withFiles}&name=bos.bin`, new Uint8Array(0), { 'content-type': 'application/octet-stream' });
    expect(f0.status, f0.text).toBe(201);
    // A permanently deleted page.
    const gone = await makePage('Silinecek sayfa', 'gizli');
    expect((await call(src, 'DELETE', `/api/pages/${gone}`)).status).toBe(200);
    expect((await call(src, 'DELETE', `/api/trash/${gone}`)).status).toBe(200);
    // A staged upload through /v1/file_uploads (page-less `files` row).
    const token = await call(src, 'POST', '/api/tokens', { label: 'yedek e2e' });
    expect(token.status, token.text).toBe(200);
    const bearer = `Bearer ${String(token.body.token)}`;
    const up = await call(src, 'POST', '/v1/file_uploads', { filename: 'bekleyen.txt', content_type: 'text/plain' }, { authorization: bearer, 'notion-version': '2025-09-03', cookie: '' });
    expect(up.status, up.text).toBe(200);
    const form = new FormData();
    form.set('file', new Blob([randomBytes(2_000)], { type: 'text/plain' }), 'bekleyen.txt');
    const sent = await fetch(`${src.url}/v1/file_uploads/${String(up.body.id)}/send`, { method: 'POST', headers: { authorization: bearer, 'notion-version': '2025-09-03' }, body: form });
    expect(sent.status, await sent.text()).toBe(200);
    // Rows too large for the API's own limits, written to D1 as the rooms' copies and snapshots are: a 1.7 MB CJK body
    // and a 1.8 MB history snapshot beside a small one (a SQL file, applied in 90 KB statements).
    const { spawn } = await import('node:child_process');
    const sql = (file: string) =>
      new Promise<void>((resolve, reject) => {
        const c = spawn(join(ROOT, 'node_modules', '.bin', 'wrangler'), ['d1', 'execute', 'DB', '--local', '--persist-to', src.persist, '--config', src.config, '--file', file], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, CI: '1' } });
        c.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`d1 execute ${code}`))));
      });
    const text = '漢字仮名交じり文'.repeat(70_000).slice(0, 566_000);
    const snap = randomBytes(1_800_000).toString('hex');
    const statements = [`UPDATE pages SET content_md = '' WHERE id = '${big}'`];
    for (let i = 0; i < text.length; i += 30_000) statements.push(`UPDATE pages SET content_md = content_md || '${text.slice(i, i + 30_000)}' WHERE id = '${big}'`);
    statements.push(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES ('e2e-h-1', '${pageIds[1]}', 1000, '[]', 'auto', X'', 1800000), ('e2e-h-2', '${pageIds[1]}', 2000, '[]', 'auto', X'0102', 2)`);
    // `||` gives text: the pieces are joined and the whole is cast back to a blob.
    for (let i = 0; i < snap.length; i += 60_000) statements.push(`UPDATE history SET snapshot = snapshot || X'${snap.slice(i, i + 60_000)}' WHERE id = 'e2e-h-1'`);
    statements.push(`UPDATE history SET snapshot = CAST(snapshot AS BLOB) WHERE id = 'e2e-h-1'`);
    // Plan 5b and 0042's derived state (P9-R90): the database's people property grants `view`, one row holds the owner in it
    // (row_access, row_granted) and another row names that row in a relation (relation_refs). The triggers write them.
    statements.push(
      `UPDATE databases SET schema = json_set(schema, '$.properties[#]', json('{"id":"sorumlu","type":"people","name":"Sorumlu","config":{"row_access":"view"}}')) WHERE page_id = '${dbId}'`,
      `UPDATE pages SET props = json_set(coalesce(props, '{}'), '$.sorumlu', json_array((SELECT id FROM users ORDER BY id LIMIT 1))) WHERE id = (SELECT id FROM pages WHERE parent_id = '${dbId}' AND kind = 'row' ORDER BY id LIMIT 1)`,
      `UPDATE pages SET props = json_set(coalesce(props, '{}'), '$.baglanti', json_array((SELECT id FROM pages WHERE parent_id = '${dbId}' AND kind = 'row' ORDER BY id LIMIT 1))) WHERE id = (SELECT id FROM pages WHERE parent_id = '${dbId}' AND kind = 'row' ORDER BY id LIMIT 1 OFFSET 1)`,
    );
    await writeFile(join(dir, 'seed.sql'), `${statements.join(';\n')};\n`);
    await sql(join(dir, 'seed.sql'));
  }, 600_000);

  afterAll(async () => {
    await src?.stop();
    await dst?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
    await rm(join(ROOT, 'e2e', '.state-backup-src'), { recursive: true, force: true });
    await rm(join(ROOT, 'e2e', '.state-backup-dst'), { recursive: true, force: true });
  });

  it('the fixture workspace restores with zero diffs', async () => {
    const m = await night(Date.now());
    firstNight = m.id;
    expect(m.stats.staged).toBe(1);
    expect(m.files.length).toBe(2);
    const w = await startDst('e2e/.state-backup-dst');
    const out = await restoreInto(w, m.id);
    expect(out.done).toBe(true);
    // Facts for the plan's cost notes (counts only): the restore's D1 rows written, per page row and per history row.
    const rows = (name: string) => m.tables.find((t) => t.name === name)?.rows ?? 0;
    console.log(`E2E_FACTS ${JSON.stringify({ rows_written: out.rowsWritten, pages: rows('pages'), history: rows('history'), changes: rows('changes'), per_page: Math.round((out.rowsWritten / rows('pages')) * 10) / 10 })}`);
    const report = await checkAgainst(w, m.id);
    expect(report.diffs).toEqual([]);
    // The derived tables are not in the night: the close rebuilt them from the restored pages, like the source's triggers did.
    expect(m.tables.map((t) => t.name)).not.toContain('row_access');
    expect(m.tables.map((t) => t.name)).not.toContain('relation_refs');
    const want = await derivedOf(src);
    expect(want).toEqual({ access: 1, refs: 1, granted: 1, spec: 1, hits: 1 });
    expect(await derivedOf(w)).toEqual(want);
  }, 600_000);

  it('a second nightly after edits uploads only deltas and restores with zero diffs', async () => {
    for (let i = 0; i < 3; i++) await makePage(`Sonradan ${i}`, `yeni ${i}`);
    expect((await call(src, 'PUT', `/api/pages/${pageIds[2]}/content`, { mode: 'replace', markdown: 'değişti' })).status).toBe(200);
    const second = await night(Date.now());
    const first = await loadManifest(store, firstNight, join(dir, 'm1'));
    // The change-log chain grew by one part and history by new items only; the d1 part is new every night, the
    // files parts are the first night's.
    expect(second.file_parts).toEqual(first.file_parts);
    expect(second.segments[0]!.parts.slice(0, first.segments[0]!.parts.length)).toEqual(first.segments[0]!.parts);
    expect(second.appends[0]!.parts.slice(0, first.appends[0]!.parts.length)).toEqual(first.appends[0]!.parts);
    expect(second.appends[0]!.parts.length).toBe(first.appends[0]!.parts.length + 1);
    const w = await startDst('e2e/.state-backup-dst');
    expect((await restoreInto(w, second.id)).done).toBe(true);
    expect((await checkAgainst(w, second.id)).diffs).toEqual([]);
  }, 600_000);

  it('heal brings back the files a limited restore left out', async () => {
    const newest = (await new DirStore(join(dir, 'store')).listSets()).map((s) => s.name).filter((n) => n.startsWith('gece-')).sort().at(-1)!;
    const w = await startDst('e2e/.state-backup-dst');
    const out = await restoreInto(w, newest, { filesMaxBytes: 0 });
    expect(out.skippedFiles.length).toBeGreaterThanOrEqual(1);
    const limited = await checkAgainst(w, newest, out.skippedFiles);
    expect(limited.diffs).toEqual([]);
    const healed = await heal({ manifestId: newest, store, target: new Target(w.url, key), identity: keys.identity, tmp: join(dir, 'heal') });
    expect(healed.healed).toBe(1);
    expect((await checkAgainst(w, newest)).diffs).toEqual([]);
  }, 600_000);

  it('the drill restores the newest night into a throwaway Worker, checks it and applies the later migrations', async () => {
    const lines: string[] = [];
    const ok = await drill({ store, identity: keys.identity, runDir: join(dir, 'run'), repoDir: ROOT, log: (l) => void lines.push(l), reportTo: null, key: null, crosscheck: 'off', port: BASE_PORT + 2 });
    expect(ok, lines.join('\n')).toBe(true);
    expect(lines.some((l) => l.startsWith('prova tamam'))).toBe(true);
    // Its state folder and decrypted parts are gone.
    expect(await readdir(join(dir, 'run')).then((n) => n.filter((x) => x === 'drill'))).toEqual([]);
  }, 600_000);
});
