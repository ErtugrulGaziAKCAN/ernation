import { env, runInDurableObject } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { ListableCache, Visibility } from '../src/databases/query';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// Warm query cost on a people-heavy database (Plan 5 Task 5, the Task 2 M4 carry): a query asks
// whether the reader may list each person the rows name (F29: the answer names the others by name
// only). Measured here with 60 people named across 300 rows.

let owner: Who;
let member: Who;
let db = '';
const PEOPLE = 60;
const ROWS = 300;

/** The Workspace DO's D1 work while `fn` runs (its env's DB swapped for a counting one). */
async function inDo<T>(fn: (inst: Workspace) => Promise<T>) {
  return runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
    const holder = inst as unknown as { env: Env };
    const real = holder.env;
    const counted = countingDb(real.DB);
    holder.env = { ...real, DB: counted.db };
    try {
      const value = await fn(inst);
      return { value, read: counted.rowsRead(), calls: counted.calls() };
    } finally {
      holder.env = real;
    }
  });
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@kisi-maliyet.test');
  member = await newUser(owner, 'member@kisi-maliyet.test', 'member');
  const ts = await createTeamspace(owner, 'Kişiler', 'open');
  const now = Date.now();
  const ids = Array.from({ length: PEOPLE }, (_, i) => `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, role, created_at) SELECT j.value, 'kisi' || j.key || '@kisi-maliyet.test', 'Kişi ' || j.key, 'member', ?2 FROM json_each(?1) j`,
  ).bind(JSON.stringify(ids), now).run();
  const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Ekip', properties: [{ name: 'Sorumlu', type: 'people' }] });
  expect(res.status).toBe(201);
  const created = (await res.json()) as { page: { id: string }; database: { schema: Schema } };
  db = created.page.id;
  const sorumlu = created.database.schema.properties.find((p) => p.name === 'Sorumlu')!.id;
  const rows = Array.from({ length: ROWS }, (_, i) => ({ title: `Satır ${i}`, values: { [sorumlu]: [ids[i % PEOPLE], ids[(i + 7) % PEOPLE]] } }));
  for (let i = 0; i < rows.length; i += 20) {
    const r = await send('POST', `/api/databases/${db}/rows`, owner, { rows: rows.slice(i, i + 20) });
    expect(r.status).toBe(201);
  }
});

describe('a warm query on a people-heavy database', () => {
  it('reads at most 50 rows: the people the rows name are not asked about again on every query', async () => {
    const input = { page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
    const caller = { id: member.id, role: member.role };
    await inDo((inst) => inst.query(caller, db, input, { level: 'edit' }));
    const warm = await inDo((inst) => inst.query(caller, db, input, { level: 'edit' }));
    expect(warm.value.ok).toBe(true);
    // Measured (spec §12): 185 rows read before the cache (each named person looked up on every
    // query), 5 with it in 1 D1 call, as a plain warm query.
    expect(warm.read).toBeLessThanOrEqual(50);
    expect(warm.calls).toBe(1);
  });
});

describe('ListableCache', () => {
  const A = 'b0000000-0000-4000-8000-0000000000a1';
  const B = 'b0000000-0000-4000-8000-0000000000b2';
  const reader = { id: 'b0000000-0000-4000-8000-0000000000ff', role: 'member' as const };
  const vis = () => new Visibility({} as never, reader.id);

  it("gives a member's next read what the last one learnt, until the account names' refresh time passes", () => {
    let now = 1_000;
    const cache = new ListableCache(60_000, 10, () => now);
    const first = vis();
    first.knowPeople({ asked: [A, B], listable: new Set([A]) });
    cache.keep(first, reader);
    const next = vis();
    cache.seed(next, reader);
    // A hint names people; an email is still asked (masks reads only this read's answers, P4-R67).
    expect(next.unhinted([A, B])).toEqual([]);
    expect([next.listable(A), next.listable(B)]).toEqual([true, false]);
    expect(next.missingPeople([A, B])).toEqual([A, B]);
    now += 60_001;
    const late = vis();
    cache.seed(late, reader);
    expect(late.unhinted([A, B])).toEqual([A, B]);
  });

  it('never keeps a guest (their set follows page grants), and keeps at most `max` readers', () => {
    const cache = new ListableCache(60_000, 1);
    const guest = { id: 'b0000000-0000-4000-8000-0000000000ee', role: 'guest' as const };
    const g = new Visibility({} as never, guest.id);
    g.knowPeople({ asked: [A], listable: new Set([A]) });
    cache.keep(g, guest);
    const again = new Visibility({} as never, guest.id);
    cache.seed(again, guest);
    expect(again.unhinted([A])).toEqual([A]);
    // A second reader pushes the first out.
    const first = vis();
    first.knowPeople({ asked: [A], listable: new Set([A]) });
    cache.keep(first, reader);
    const other = { id: 'b0000000-0000-4000-8000-0000000000dd', role: 'member' as const };
    cache.keep(new Visibility({} as never, other.id), other);
    const back = vis();
    cache.seed(back, reader);
    expect(back.unhinted([A])).toEqual([A]);
  });
});
