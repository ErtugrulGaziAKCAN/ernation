import { env, runInDurableObject } from 'cloudflare:test';
import type { Workspace } from '../src/databases/workspace-do';
import { workspaceStub } from './import-helpers';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOwner, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { call, ok } from './mcp-helpers';

const FORMULAS = {
  'Bekleyen Bağımlılık': 'prop("Bağımlı Olduğu").filter(current.prop("Durum") != "Tamamlandı")',
  'İlerleme %': 'round((if(prop("① GDD Hazır"),1,0)+if(prop("② Veri / DB"),1,0)+if(prop("③ Runtime Mantık"),1,0)+if(prop("④ Kayıt / Yükleme"),1,0)+if(prop("⑤ Testler"),1,0)+if(prop("⑥ Oyunda Doğrulandı"),1,0))/6*100)',
  Kilit: 'if(empty(prop("Üzerinde Çalışan")), style("🔓 Boş", "gray"), if(empty(prop("Kilit Zamanı")) or dateBetween(now(), prop("Kilit Zamanı"), "hours") >= 24, style("⌛ Bayat kilit: " + prop("Üzerinde Çalışan"), "orange"), style("🔒 " + prop("Üzerinde Çalışan"), "purple", "b")))',
  'AI Sinyali': 'let(bek, prop("Bekleyen Bağımlılık"), if(prop("Durum") == "Tamamlandı", style("✅ Tamamlandı", "green", "b"), if(bek.length() > 0, style("⛔ Önce bitmeli: " + bek.map(current.prop("Mekanik")).join(", "), "red", "b"), style("🟢 Çalışılabilir", "green", "b"))))',
  'Durum Uyumu': 'let(p, prop("İlerleme %"), d, prop("Durum"), bek, prop("Bekleyen Bağımlılık").length(), if(d == "Tamamlandı" and p < 100, style("⚠️ Tamamlandı ama aşama eksik", "red"), if(p == 100 and d != "Tamamlandı", style("⚠️ Tüm aşamalar ✓ — Durum: Tamamlandı yap", "orange"), if(d == "Bloklu" and bek == 0, style("⚠️ Bloklu ama bekleyen bağımlılık yok", "orange"), if(bek > 0 and d != "Bloklu" and d != "Başlanmadı", style("⚠️ Bağımlılık bitmeden ilerliyor — Bloklu yap", "orange"), "✓")))))',
} as const;

/** Observed facts; shown with `vitest run --silent=false`. */
const L = (...a: unknown[]) => console.log('[facts]', ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))));
let owner: Who;
let genel = '';
let db = '';
let ownerToken = '';
const A = { id: 'Claude Code @ PC-A', token: '' };
const B = { id: 'Codex @ PC-B', token: '' };
const C = { id: 'Cursor @ PC-C', token: '' };
let guest: Who;
let guestToken = '';

beforeAll(async () => {
  owner = await bootstrapOwner('owner@agents.test');
  genel = await createTeamspace(owner, 'Chairman', 'open');
  ownerToken = await mintToken(owner);
  for (const [a, mail] of [[A, 'a@agents.test'], [B, 'b@agents.test'], [C, 'c@agents.test']] as const) {
    a.token = await mintToken(await newUser(owner, mail, 'member'));
  }
  const m = await call(A.token, 'create-database', {
    parent: { type: 'teamspace', id: genel }, title: 'Mekanikler',
    properties: [
      { name: 'No', type: 'number' },
      { name: 'Durum', type: 'status', options: [{ name: 'Başlanmadı', group: 'to_do' }, { name: 'Devam Ediyor', group: 'in_progress' }, { name: 'Bloklu', group: 'in_progress' }, { name: 'Test Bekliyor', group: 'in_progress' }, { name: 'Tamamlandı', group: 'complete' }] },
      { name: 'Üzerinde Çalışan', type: 'rich_text' },
      { name: 'Kilit Zamanı', type: 'date' },
      ...['① GDD Hazır', '② Veri / DB', '③ Runtime Mantık', '④ Kayıt / Yükleme', '⑤ Testler', '⑥ Oyunda Doğrulandı', '🧪 Örnek Veri'].map((name) => ({ name, type: 'checkbox' })),
    ],
  });
  L('CREATE1', m.isError, JSON.stringify(m.data).slice(0, 600));
  db = m.data.page.id;
  const ren = await call(A.token, 'update-database', { id: db, changes: [{ rename: { property: 'Ad', name: 'Mekanik' } }] });
  L('RENAME', ren.isError, ren.isError ? ren.text : 'ok');
  const r = await call(A.token, 'update-database', { id: db, changes: [{ add: { name: 'Bağımlı Olduğu', type: 'relation', relation: { database: db, two_way: true, partner: 'Bunu Bekleyen' } } }] });
  L('REL', r.isError, JSON.stringify(r.data).slice(0, 300));
  for (const [name, expression] of Object.entries(FORMULAS)) {
    const f = await call(A.token, 'update-database', { id: db, changes: [{ add: { name, type: 'formula', expression } }] });
    L('FORMULA', name, f.isError, f.isError ? f.text.slice(0, 400) : 'ok');
  }
});


type Agent = { id: string; token: string };
type Row = { id: string; properties: Record<string, any>; properties_edited_at: string | null };

const fetchRow = async (token: string, id: string) => (await ok(token, 'fetch', { id })) as Row;
let seq = 0;
async function newRows(n: number, extra: Record<string, unknown> = {}, tag = 'R'): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i += 20) {
    const pages = Array.from({ length: Math.min(20, n - i) }, () => ({ title: `${tag}-${++seq}`, properties: extra }));
    out.push(...((await ok(A.token, 'create-pages', { parent: { type: 'database', id: db }, pages })).pages as { id: string }[]).map((p) => p.id));
  }
  return out;
}
/** A legacy row: its properties clock is NULL in D1, and the Workspace DO's cache forgets the database so it reads that. */
async function nullStamps(ids: string[]) {
  for (const id of ids) await env.DB.prepare('UPDATE pages SET props_edited_at = NULL WHERE id = ?').bind(id).run();
  await runInDurableObject(workspaceStub(), (inst: Workspace) => { for (const d of [...inst.cache.all()]) inst.cache.evict(d.id); });
}
const isoNow = () => new Date().toISOString();
const NEVER = '1970-01-01T00:00:00Z';
const conflictOf = (data: any) => ({ props: data?.error?.current_properties ?? data?.current_properties, stamp: data?.error?.params?.properties_edited_at ?? data?.error?.properties_edited_at ?? data?.properties_edited_at });

type Claim = { proceed: boolean; conflicts: number; wrote: boolean; why: string };
/** The lock step of the team's command file. */
async function claim(token: string, agentId: string, rowId: string): Promise<Claim> {
  const out: Claim = { proceed: false, conflicts: 0, wrote: false, why: '' };
  let row = await fetchRow(token, rowId);
  const holder = row.properties['Üzerinde Çalışan'];
  if (String(row.properties.Kilit).startsWith('🔒') && holder && holder !== agentId) return { ...out, why: 'held by ' + holder };
  let since = row.properties_edited_at ?? NEVER;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await call(token, 'update-page', { id: rowId, properties: { 'Üzerinde Çalışan': agentId, 'Kilit Zamanı': { start: isoNow() } }, properties_if_unchanged_since: since });
    if (!r.isError) { out.wrote = true; break; }
    if (r.data?.error?.code !== 'page_conflict') return { ...out, why: 'error ' + r.data?.error?.code };
    out.conflicts++;
    const { props, stamp } = conflictOf(r.data);
    if (props?.['Üzerinde Çalışan'] && props['Üzerinde Çalışan'] !== agentId) return { ...out, why: 'lost to ' + props['Üzerinde Çalışan'] };
    if (attempt === 1) return { ...out, why: 'conflict twice' };
    since = stamp ?? (await fetchRow(token, rowId)).properties_edited_at ?? NEVER;
  }
  row = await fetchRow(token, rowId);
  out.proceed = row.properties['Üzerinde Çalışan'] === agentId;
  out.why = out.proceed ? 'holder' : 'verify failed: ' + row.properties['Üzerinde Çalışan'];
  return out;
}

/** `between` lets a test interleave another agent after the fetch and before the write. */
async function release(token: string, agentId: string, rowId: string, between?: () => Promise<void>) {
  const row = await fetchRow(token, rowId);
  if (row.properties['Üzerinde Çalışan'] !== agentId) return { released: false, why: 'not holder' };
  await between?.();
  const r = await call(token, 'update-page', { id: rowId, properties: { 'Üzerinde Çalışan': null, 'Kilit Zamanı': null }, properties_if_unchanged_since: row.properties_edited_at ?? NEVER });
  return r.isError ? { released: false, why: r.data?.error?.code as string } : { released: true, why: 'ok' };
}

const agents = () => [A, B, C];
const lockOf = async (id: string) => (await fetchRow(A.token, id)).properties['Üzerinde Çalışan'] as string;

describe('Chairman agent lock protocol on ErNation MCP', () => {
  it('1. race: 3 agents claim the same fresh row at once, 25 rows: exactly one proceeds', async () => {
    const rows = await newRows(25, {}, 'Race');
    let conflicts = 0;
    const winners: Record<string, number> = {};
    const bad: string[] = [];
    for (const id of rows) {
      const res = await Promise.all(agents().map((a) => claim(a.token, a.id, id)));
      conflicts += res.reduce((n, r) => n + r.conflicts, 0);
      const won = agents().filter((_, i) => res[i]!.proceed);
      const holder = await lockOf(id);
      if (won.length !== 1 || won[0]!.id !== holder) bad.push(`${id}: proceeders=${won.map((w) => w.id)} holder=${holder} ${JSON.stringify(res)}`);
      for (const w of won) winners[w.id] = (winners[w.id] ?? 0) + 1;
    }
    L('RACE1', { rows: rows.length, pageConflicts: conflicts, winners, violations: bad.length, firstViolation: bad[0] ?? null });
    expect(bad).toEqual([]);
  });

  it('2. a legacy row with a null properties clock: the null only skips the check for the first write, the second agent still conflicts', async () => {
    const [row] = await newRows(1, {}, 'NullStamp');
    await nullStamps([row!]);
    // Deterministic interleaving: both read the free row (stamp null), then both write with the sentinel stamp.
    const readA = await fetchRow(A.token, row!);
    const readB = await fetchRow(B.token, row!);
    const writeLock = (agent: Agent) => call(agent.token, 'update-page', { id: row!, properties: { 'Üzerinde Çalışan': agent.id, 'Kilit Zamanı': { start: isoNow() } }, properties_if_unchanged_since: NEVER });
    const wa = await writeLock(A);
    const wb = await writeLock(B);
    const verA = (await fetchRow(A.token, row!)).properties['Üzerinde Çalışan'] === A.id;
    const verB = (await fetchRow(B.token, row!)).properties['Üzerinde Çalışan'] === B.id;
    L('NULLSTAMP_SEQ', { stampSeen: readA.properties_edited_at, stampSeenB: readB.properties_edited_at, aWriteError: wa.isError, bWriteError: wb.isError, holder: await lockOf(row!), bStillHolder: verB, aStillHolder: verA });
    const seen = readA;
    // Concurrent, 25 rows.
    const rows = await newRows(25, {}, 'NullRace');
    await nullStamps(rows);
    let multi = 0, none = 0, one = 0, conflicts = 0;
    for (const id of rows) {
      const res = await Promise.all(agents().map((x) => claim(x.token, x.id, id)));
      conflicts += res.reduce((n, r) => n + r.conflicts, 0);
      const n = res.filter((r) => r.proceed).length;
      if (n > 1) multi++; else if (n === 0) none++; else one++;
    }
    L('NULLSTAMP_RACE', { rows: rows.length, multiProceed: multi, zeroProceed: none, oneProceed: one, pageConflicts: conflicts });
    expect(seen.properties_edited_at).toBeNull();
    // The check is skipped only while the clock is null: the first write sets it, so the second agent's write conflicts.
    expect(wa.isError).toBe(false);
    expect(wb.isError).toBe(true);
    expect(wb.data.error.code).toBe('page_conflict');
    expect(verA).toBe(true);
    expect(verB).toBe(false);
    expect(multi).toBe(0);
  });

  it('3. GAP: locks are advisory, a plain update without properties_if_unchanged_since overwrites a held lock', async () => {
    const [id] = await newRows(1, {}, 'Advisory');
    expect((await claim(A.token, A.id, id!)).proceed).toBe(true);
    const r = await call(B.token, 'update-page', { id: id!, properties: { 'Üzerinde Çalışan': B.id, 'Kilit Zamanı': { start: isoNow() } } });
    const row = await fetchRow(A.token, id!);
    L('ADVISORY', { isError: r.isError, holderAfter: row.properties['Üzerinde Çalışan'], kilit: row.properties.Kilit });
    expect(r.isError).toBe(false);
    expect(row.properties['Üzerinde Çalışan']).toBe(B.id);
    // And the protocol-following original holder now fails its own verification step on the next claim:
    expect((await claim(C.token, C.id, id!)).proceed).toBe(false);
  });

  it('4. Kilit formula: fresh lock, stale (25 h) lock, lock without time, and empty', async () => {
    const [fresh, stale, notime, empty] = await newRows(4, {}, 'Kilit');
    await ok(A.token, 'update-page', { id: fresh!, properties: { 'Üzerinde Çalışan': A.id, 'Kilit Zamanı': { start: isoNow() } } });
    await ok(A.token, 'update-page', { id: stale!, properties: { 'Üzerinde Çalışan': A.id, 'Kilit Zamanı': { start: new Date(Date.now() - 25 * 3600_000).toISOString() } } });
    await ok(A.token, 'update-page', { id: notime!, properties: { 'Üzerinde Çalışan': A.id } });
    const k = async (id: string) => (await fetchRow(A.token, id)).properties.Kilit as string;
    const got = { fresh: await k(fresh!), stale: await k(stale!), notime: await k(notime!), empty: await k(empty!) };
    L('KILIT', got);
    expect(got.fresh).toBe(`🔒 ${A.id}`);
    expect(got.stale).toBe(`⌛ Bayat kilit: ${A.id}`);
    expect(got.notime).toBe(`⌛ Bayat kilit: ${A.id}`);
    expect(got.empty).toBe('🔓 Boş');
  });

  it('5. formula columns are read-only for agents', async () => {
    const [id] = await newRows(1, {}, 'ReadOnly');
    const codes: Record<string, string | undefined> = {};
    for (const name of ['Kilit', 'AI Sinyali']) {
      const r = await call(A.token, 'update-page', { id: id!, properties: { [name]: 'x' } });
      expect(r.isError).toBe(true);
      codes[name] = r.data?.error?.code;
    }
    L('READONLY', codes);
    expect(codes.Kilit).toBeTruthy();
    expect(codes['AI Sinyali']).toBe(codes.Kilit);
  });

  it('6. order: dependencies drive AI Sinyali and Durum Uyumu', async () => {
    const [a, b] = await newRows(2, {}, 'Order');
    const rowA = await fetchRow(A.token, a!);
    const titleA = rowA.properties.Mekanik as string;
    await ok(A.token, 'update-page', { id: b!, properties: { 'Bağımlı Olduğu': [a!] } });
    const sig = async (id: string) => (await fetchRow(A.token, id)).properties;
    const b0 = await sig(b!);
    L('ORDER_B_BLOCKED', { sinyal: b0['AI Sinyali'], bek: b0['Bekleyen Bağımlılık'], uyum: b0['Durum Uyumu'] });
    expect(b0['AI Sinyali']).toBe(`⛔ Önce bitmeli: ${titleA}`);
    await ok(A.token, 'update-page', { id: b!, properties: { Durum: 'Devam Ediyor' } });
    expect((await sig(b!))['Durum Uyumu']).toBe('⚠️ Bağımlılık bitmeden ilerliyor — Bloklu yap');
    await ok(A.token, 'update-page', { id: a!, properties: { Durum: 'Devam Ediyor', '① GDD Hazır': true, '② Veri / DB': true, '③ Runtime Mantık': true, '④ Kayıt / Yükleme': true, '⑤ Testler': true, '⑥ Oyunda Doğrulandı': true } });
    expect((await sig(a!))['Durum Uyumu']).toBe('⚠️ Tüm aşamalar ✓ — Durum: Tamamlandı yap');
    expect((await sig(a!))['İlerleme %']).toBe(100);
    await ok(A.token, 'update-page', { id: a!, properties: { Durum: 'Tamamlandı' } });
    const a1 = await sig(a!);
    const b1 = await sig(b!);
    L('ORDER_AFTER_A_DONE', { aSinyal: a1['AI Sinyali'], aUyum: a1['Durum Uyumu'], bSinyal: b1['AI Sinyali'], bUyum: b1['Durum Uyumu'] });
    expect(a1['AI Sinyali']).toBe('✅ Tamamlandı');
    expect(b1['AI Sinyali']).toBe('🟢 Çalışılabilir');
    // Tamamlandı with missing stages.
    const [c] = await newRows(1, { Durum: 'Tamamlandı', '① GDD Hazır': true }, 'Incomplete');
    expect((await sig(c!))['Durum Uyumu']).toBe('⚠️ Tamamlandı ama aşama eksik');
    // Bloklu with nothing pending.
    const [d] = await newRows(1, { Durum: 'Bloklu' }, 'BlokluBos');
    expect((await sig(d!))['Durum Uyumu']).toBe('⚠️ Bloklu ama bekleyen bağımlılık yok');
  });

  it('7. release: non-holder does nothing, holder clears both fields, a stale-stamp release after a takeover conflicts', async () => {
    const [id] = await newRows(1, {}, 'Release');
    expect((await claim(A.token, A.id, id!)).proceed).toBe(true);
    const nonHolder = await release(B.token, B.id, id!);
    const afterNon = await fetchRow(A.token, id!);
    expect(nonHolder.released).toBe(false);
    expect(afterNon.properties['Üzerinde Çalışan']).toBe(A.id);
    const holder = await release(A.token, A.id, id!);
    const afterHolder = await fetchRow(A.token, id!);
    expect(holder.released).toBe(true);
    expect(afterHolder.properties['Üzerinde Çalışan']).toBe('');
    expect(afterHolder.properties['Kilit Zamanı']).toBeNull();
    // Race with a takeover: A holds; A reads for its release; A's lock goes stale and B takes over; A's write must not clear B.
    const [id2] = await newRows(1, {}, 'ReleaseRace');
    expect((await claim(A.token, A.id, id2!)).proceed).toBe(true);
    const raced = await release(A.token, A.id, id2!, async () => {
      await ok(A.token, 'update-page', { id: id2!, properties: { 'Kilit Zamanı': { start: new Date(Date.now() - 25 * 3600_000).toISOString() } } });
      const t = await claim(B.token, B.id, id2!);
      expect(t.proceed).toBe(true);
    });
    const afterRace = await fetchRow(A.token, id2!);
    L('RELEASE', { nonHolder, holder, raced, holderAfterRace: afterRace.properties['Üzerinde Çalışan'], kilitAfterRace: afterRace.properties.Kilit });
    expect(raced).toEqual({ released: false, why: 'page_conflict' });
    expect(afterRace.properties['Üzerinde Çalışan']).toBe(B.id);
  });

  it('8. schema: GAP a plain member agent can change the schema; a guest with edit_content cannot', async () => {
    const add = await call(B.token, 'update-database', { id: db, changes: [{ add: { name: 'Sızıntı', type: 'checkbox' } }] });
    L('SCHEMA_MEMBER', { isError: add.isError, code: add.data?.error?.code });
    expect(add.isError).toBe(false);
    // Clean up our probe column.
    await ok(B.token, 'update-database', { id: db, changes: [{ delete: 'Sızıntı' }] });

    guest = await newUser(owner, 'guest@agents.test', 'guest');
    guestToken = await mintToken(guest);
    const sh = await send('PUT', `/api/pages/${db}/share`, owner, { principal: `u:${guest.id}`, level: 'edit_content' });
    expect(sh.status).toBe(200);
    const [row] = await newRows(1, {}, 'GuestRow');
    const write = await call(guestToken, 'update-page', { id: row!, properties: { Durum: 'Devam Ediyor' } });
    const schema = await call(guestToken, 'update-database', { id: db, changes: [{ add: { name: 'Gizli', type: 'checkbox' } }] });
    L('SCHEMA_GUEST_EDIT_CONTENT', { rowWriteError: write.isError, schemaError: schema.isError, schemaCode: schema.data?.error?.code });
    expect(write.isError).toBe(false);
    expect(schema.isError).toBe(true);
    expect(schema.data.error.code).toBe('forbidden');
  });

  it('9. throughput: 3 agents each claim+release 10 different rows concurrently, none lost', async () => {
    const rows = await newRows(30, {}, 'Load');
    const t0 = Date.now();
    const results = await Promise.all(agents().flatMap((a, i) => rows.slice(i * 10, i * 10 + 10).map(async (id) => {
      const c = await claim(a.token, a.id, id);
      const r = c.proceed ? await release(a.token, a.id, id) : { released: false, why: c.why };
      return { c, r, id };
    })));
    const ms = Date.now() - t0;
    const claimed = results.filter((x) => x.c.proceed).length;
    const released = results.filter((x) => x.r.released).length;
    const conflicts = results.reduce((n, x) => n + x.c.conflicts, 0);
    const leftovers = (await Promise.all(rows.map(lockOf))).filter((h) => h !== '').length;
    L('THROUGHPUT', { rows: 30, claimed, released, pageConflicts: conflicts, locksLeft: leftovers, ms });
    expect(claimed).toBe(30);
    expect(released).toBe(30);
    expect(leftovers).toBe(0);
  });
});
