import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { expect } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { json, pid } from './db-helpers';
import { createTeamspace, ORIGIN, send, type Who } from './helpers';

// The Notion import's fixture (Plan 8 Task 1): an open import run and, in one teamspace, what it
// made (page P, database D with row R, stamped `pages.import_run` as Workspace.importBatch will
// stamp them) next to ordinary content (page Q, database E with row S). E has a two-way relation
// `Bağ` into D (made before the run, its partner is in D's schema) and a one-way `Tek` into D.
// Q holds an uploaded file (a files copy needs a source).

const e = env as unknown as Env;

export type ImportFixture = {
  owner: Who;
  teamspace: string;
  run: string;
  P: string;
  Q: string;
  D: string;
  R: string;
  E: string;
  S: string;
  /** E's two-way relation into D, and its one-way relation into D. */
  bag: string;
  tek: string;
  /** D's number property. */
  puan: string;
  /** A file on Q (`/api/files/<Q>/<id>`). */
  file: string;
  /** D's first view. */
  view: string;
};

async function created(res: Response) {
  expect(res.status, await res.clone().text()).toBe(201);
  return json(res);
}

/** The workspace DO. */
export const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

/**
 * Builds the fixture for `owner` in a new teamspace. `stamp: false` leaves D, P and R ordinary (the
 * caller stamps them with `stampImported`); `run`: a run opened through the API (else one is
 * inserted here).
 */
export async function importFixture(owner: Who, name: string, opts: { stamp?: boolean; run?: string } = {}): Promise<ImportFixture> {
  const teamspace = await createTeamspace(owner, name, 'open');
  const page = async (title: string) => (await created(await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: teamspace }, title }))).page.id as string;
  const Q = await page('Sıradan sayfa');
  const P = await page('Notion sayfası');
  const database = async (title: string, properties: unknown[]) =>
    (await created(await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: teamspace }, title, properties }))) as {
      page: { id: string };
      database: { schema: Schema; views: { id: string }[] };
    };
  const d = await database('Notion tablosu', [{ name: 'Puan', type: 'number' }]);
  const D = d.page.id;
  const puan = pid(d.database.schema, 'Puan');
  const E = (await database('Sıradan tablo', [])).page.id;
  const schemaOps = async (db: string, list: unknown[]) => {
    const res = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: list });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await json(res)).schema as Schema;
  };
  const eSchema = await schemaOps(E, [
    { op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: D }, two_way: true, partner_name: 'Sıradanlar' } },
    { op: 'add', property: { name: 'Tek', type: 'relation', config: { target: D } } },
  ]);
  const R = (await created(await send('POST', `/api/databases/${D}/rows`, owner, { rows: [{ title: 'Notion satırı' }] }))).rows[0].id as string;
  const S = (await created(await send('POST', `/api/databases/${E}/rows`, owner, { rows: [{ title: 'Sıradan satır' }] }))).rows[0].id as string;
  const file = await uploadText(owner, Q, 'not.txt', 'merhaba');
  const run = opts.run ?? crypto.randomUUID();
  if (!opts.run) await e.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).bind(run, owner.id, Date.now()).run();
  const fx: ImportFixture = {
    owner, teamspace, run, P, Q, D, R, E, S, bag: pid(eSchema, 'Bağ'), tek: pid(eSchema, 'Tek'), puan, file, view: d.database.views[0]!.id,
  };
  if (opts.stamp !== false) await stampImported(fx);
  return fx;
}

/** A small text file uploaded to `page`; its id. */
export async function uploadText(who: Who, page: string, name: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const up = await SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { cookie: who.cookie, 'content-type': 'text/plain' },
    body: bytes,
  });
  expect(up.status, await up.clone().text()).toBe(201);
  return ((await up.json()) as { file: { id: string } }).file.id;
}

/**
 * P, D and R as the open run's (what Workspace.importBatch writes): `import_run` stamped, their
 * `import_items`, and D's version moved with R stamped at it so a warm Workspace DO reads R again
 * (the import keeps the DO's cache in step itself; here D1 is changed behind its back).
 */
export async function stampImported(fx: ImportFixture): Promise<void> {
  const now = Date.now();
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET import_run = ?1 WHERE id IN (?2, ?3, ?4)`).bind(fx.run, fx.P, fx.D, fx.R),
    e.DB.prepare(`UPDATE databases SET version = version + 1 WHERE page_id = ?1`).bind(fx.D),
    e.DB.prepare(`UPDATE pages SET dbv = (SELECT version FROM databases WHERE page_id = ?1) WHERE id = ?2`).bind(fx.D, fx.R),
    e.DB.prepare(
      `INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) VALUES
         (?1, 'page', ?1, 'h-p', ?4, ?5), (?2, 'database', ?2, 'h-d', ?4, ?5), (?3, 'row', ?3, 'h-r', ?4, ?5)`,
    ).bind(fx.P, fx.D, fx.R, fx.run, now),
  ]);
}

/** The Workspace DO's cached copy of database `db` (null when not cached). */
export async function cachedImportRun(db: string, row?: string): Promise<{ db: string | null; row: string | null } | null> {
  return runInDurableObject(workspaceStub(), (inst: Workspace) => {
    const d = inst.cache.get(db);
    if (!d) return null;
    return { db: d.page.import_run, row: row ? (d.rows.get(row)?.import_run ?? null) : null };
  });
}

/** `{ status, code }` of an answer. */
export async function codeOf(res: Response): Promise<{ status: number; code: string | undefined }> {
  const text = await res.text();
  let code: string | undefined;
  try {
    // A /v1 error is Notion's object: ErNation's own code rides in `ernation_code` (Plan 7).
    const body = JSON.parse(text) as { code?: string; ernation_code?: string };
    code = body.ernation_code ?? body.code;
  } catch {
    code = undefined;
  }
  return { status: res.status, code };
}

export const LOCKED = { status: 409, code: 'import_locked' };
