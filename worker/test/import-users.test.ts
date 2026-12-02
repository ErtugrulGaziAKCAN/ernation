import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinInvite } from '../src/auth/invites';
import { createPendingUser } from '../src/auth/signup';
import { purgePendingSignups, PENDING_MS } from '../src/users/signups';
import { b64url, bootstrapOwner, cookieOf, createTeamspace, insertPage, joinWith, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// People of the Notion import (Plan 8 Task 2): every Notion person maps to an ErNation account by
// email or a people.json override, or becomes a placeholder (no real email, no sign-in, never
// listable); each account-creating path claims the placeholder waiting for its email in place.

const e = env as unknown as { DB: D1Database };
let owner: Who;
let ayse: Who;
let key = '';
let ts = '';

/** Task 1's tables (migration 0033), created here only if this branch runs without them. */
async function importKey(): Promise<string> {
  await e.DB.batch([
    e.DB.prepare(`CREATE TABLE IF NOT EXISTS import_runs (id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'notion',
      state TEXT NOT NULL CHECK (state IN ('open', 'closed')), created_by TEXT NOT NULL, created_at INTEGER NOT NULL, closed_at INTEGER)`),
    e.DB.prepare(`CREATE TABLE IF NOT EXISTS import_keys (key_hash TEXT PRIMARY KEY, run_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER)`),
  ]);
  const run = crypto.randomUUID();
  const raw = `eri_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  await e.DB.batch([
    e.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).bind(run, owner.id, Date.now()),
    e.DB.prepare('INSERT INTO import_keys (key_hash, run_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)').bind(await sha256Hex(raw), run, Date.now(), Date.now() + 14 * 86_400_000),
  ]);
  return raw;
}

type Person = { notion_id: string; email: string | null; name: string; avatar_url: string | null; bot: boolean; user_id?: string; accept_placeholder?: boolean };
const person = (name: string, email: string | null, more: Partial<Person> = {}): Person => ({
  notion_id: crypto.randomUUID(), email, name, avatar_url: 'https://notion-hosted.test/avatar.png', bot: false, ...more,
});
const importPeople = (users: Person[], dryRun = false, auth = `Bearer ${key}`) =>
  SELF.fetch(`${ORIGIN}/api/import/users`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: auth },
    body: JSON.stringify({ users, ...(dryRun ? { dry_run: true } : {}) }),
  });
async function mapOf(users: Person[], dryRun = false): Promise<Record<string, { user_id: string | null; status: string }>> {
  const res = await importPeople(users, dryRun);
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { map: Record<string, { user_id: string | null; status: string }> }).map;
}
type Row = { id: string; email: string; name: string; role: string; status: string; avatar: string | null; placeholder: number; source: string | null;
  claim_email: string | null; disabled_at: number | null; pw_hash: string | null; google_sub: string | null; signup_via: string | null };
const userById = (id: string) => e.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<Row>();
const userCount = async () => (await e.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())!.n;
/** A placeholder for `email` (an accepted person), made through the import. */
async function placeholderFor(name: string, email: string): Promise<string> {
  const p = person(name, email, { accept_placeholder: true });
  const id = (await mapOf([p]))[p.notion_id]!.user_id!;
  expect(id).toBeTruthy();
  return id;
}
const creds = () => ({ key: b64url(crypto.getRandomValues(new Uint8Array(32))), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
let ip = 0;
const signup = (email: string, name = 'Kayıt Olan') =>
  send('POST', '/auth/signup', null, { email, name, ...creds() }, { 'CF-Connecting-IP': `198.51.100.${++ip}` });
/**
 * A D1 binding whose first batch runs `stmts` first: another request's writes landing between this
 * request's read and its write batch.
 */
function interleaved(stmts: () => D1PreparedStatement[]): D1Database {
  let done = false;
  return new Proxy(e.DB, {
    get(target, key) {
      if (key === 'batch') {
        return async (list: D1PreparedStatement[]) => {
          if (!done) {
            done = true;
            await target.batch(stmts());
          }
          return target.batch(list);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
/** What an unverified password sign-up's claim writes into placeholder `id` for `email`, with a session. */
const pendingClaim = (id: string, email: string) => [
  e.DB.prepare(
    `UPDATE users SET email = ?2, status = 'pending', role = 'guest', pw_salt = 'x', pw_hash = 'saldirgan', signup_via = 'password',
       placeholder = 0, claim_email = NULL, disabled_at = NULL, created_at = ?3 WHERE id = ?1`,
  ).bind(id, email, Date.now()),
  e.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client) VALUES (?1, ?2, 0, ?3, 0, 'web')`)
    .bind(`saldirgan-${id}`, id, Date.now() + 86_400_000),
];
/** What a verified claim (another invite's join) writes into placeholder `id` for `email`. */
const activeClaim = (id: string, email: string) => [
  e.DB.prepare(
    `UPDATE users SET email = ?2, status = 'active', role = 'member', pw_salt = 'x', pw_hash = 'kazanan', placeholder = 0, claim_email = NULL,
       disabled_at = NULL, created_at = ?3 WHERE id = ?1`,
  ).bind(id, email, Date.now()),
];
const inviteToken = async (body: Record<string, unknown>) => {
  const res = await send('POST', '/auth/invite', owner, body);
  expect(res.status).toBe(200);
  const url = ((await res.json()) as { url: string }).url;
  return url.slice(url.indexOf('#') + 1);
};
const joinInput = (token: string, name: string) => ({
  token, name, key: crypto.getRandomValues(new Uint8Array(32)) as Uint8Array<ArrayBuffer>, salt: b64url(crypto.getRandomValues(new Uint8Array(16))),
});
const sessionsOf = async (id: string) =>
  ((await e.DB.prepare('SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY token_hash').bind(id).all<{ token_hash: string }>()).results).map((r) => r.token_hash);
const usedAt = async (token: string) => (await e.DB.prepare('SELECT used_at FROM invites WHERE token_hash = ?').bind(await sha256Hex(token)).first<{ used_at: number | null }>())!.used_at;
const isMember = async (tsId: string, userId: string) =>
  (await e.DB.prepare('SELECT 1 AS x FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(tsId, userId).first()) !== null;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@ernation.test');
  ayse = await newUser(owner, 'ayse@ernation.test', 'member');
  ts = await createTeamspace(owner, 'Genel', 'open');
  await e.DB.prepare('UPDATE teamspaces SET is_default = 1 WHERE id = ?').bind(ts).run();
  key = await importKey();
});

describe('POST /api/import/users: people mapping', () => {
  it('an email matching an active account maps to it', async () => {
    const p = person('Ayşe', 'Ayse@Ernation.Test');
    expect(await mapOf([p])).toEqual({ [p.notion_id]: { user_id: ayse.id, status: 'active' } });
    expect((await userById(ayse.id))?.source).toBe(`notion:${p.notion_id}`);
  });

  it('a people.json override maps to the named account; an override naming no active account is refused', async () => {
    const p = person('Takma Ad', 'baska@ernation.test', { user_id: ayse.id });
    expect(await mapOf([p])).toEqual({ [p.notion_id]: { user_id: ayse.id, status: 'active' } });
    const before = await userCount();
    for (const user_id of [crypto.randomUUID(), await placeholderFor('Yer Tutucu', 'yertutucu@ernation.test')]) {
      const fine = person('Bir', null, { bot: true });
      const bad = person('İki', 'iki@ernation.test', { user_id });
      const res = await importPeople([fine, bad]);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_import_record', params: { notion_id: bad.notion_id } });
    }
    // Refused whole: not even the bot before it was written.
    expect(await userCount()).toBe(before + 1);
  });

  it('an unmatched person without accept_placeholder is reported unmatched and nothing is written', async () => {
    const before = await userCount();
    const p = person('Kimse', 'kimse@ernation.test');
    expect(await mapOf([p])).toEqual({ [p.notion_id]: { user_id: null, status: 'unmatched' } });
    expect(await userCount()).toBe(before);
  });

  it('a bot and an accepted person become placeholders, idempotently', async () => {
    // A bot with an email is never claimable.
    const bot = person('Otomasyon', 'otomasyon@ernation.test', { bot: true });
    const left = person('Ayrılan Kişi', 'Ayrilan@ERNATION.test', { accept_placeholder: true });
    const noEmail = person('E-postasız', null);
    const first = await mapOf([bot, left, noEmail]);
    const again = await mapOf([bot, left, noEmail]);
    expect(again).toEqual(first);
    for (const p of [bot, left, noEmail]) expect(first[p.notion_id]).toMatchObject({ status: 'placeholder', user_id: expect.any(String) });
    const b = (await userById(first[bot.notion_id]!.user_id!))!;
    const l = (await userById(first[left.notion_id]!.user_id!))!;
    expect(b).toMatchObject({ role: 'guest', placeholder: 1, claim_email: null, avatar: null, name: 'Otomasyon', source: `notion:${bot.notion_id}` });
    expect(l).toMatchObject({ role: 'member', placeholder: 1, claim_email: 'ayrilan@ernation.test', avatar: null, name: 'Ayrılan Kişi' });
    for (const r of [b, l]) {
      expect(r.email).toMatch(/@placeholder\.invalid$/);
      expect(r.email).toBe(`notion-${r.source!.slice(7)}@placeholder.invalid`);
      expect(r.disabled_at).not.toBeNull();
      expect(r.pw_hash).toBeNull();
    }
  });

  it('dry_run writes nothing', async () => {
    const before = await userCount();
    const a = person('Kuru', null, { bot: true });
    const m = person('Eşleşen', 'AYSE@ernation.test');
    expect(await mapOf([a, m], true)).toEqual({ [a.notion_id]: { user_id: null, status: 'placeholder' }, [m.notion_id]: { user_id: ayse.id, status: 'active' } });
    expect(await userCount()).toBe(before);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE source = ?').bind(`notion:${m.notion_id}`).first()).toEqual({ n: 0 });
  });

  it('only the import key opens the route; records are checked (≤ 100, valid ids, no duplicates)', async () => {
    expect((await importPeople([], false, `Bearer eri_${'x'.repeat(43)}`)).status).toBe(401);
    expect((await importPeople([], false, '')).status).toBe(401);
    const res = await SELF.fetch(`${ORIGIN}/api/import/users`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: owner.cookie }, body: '{"users":[]}' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('import_key_invalid');
    expect((await importPeople(Array.from({ length: 101 }, () => person('Çok', null, { bot: true })))).status).toBe(400);
    const dup = person('Çift', null, { bot: true });
    expect((await importPeople([dup, dup])).status).toBe(400);
    expect((await importPeople([{ ...dup, notion_id: 'not-an-id' }])).status).toBe(400);
  });
});

describe('claiming a placeholder', () => {
  it("joining with the placeholder's email in another case claims the placeholder and keeps its id", async () => {
    const id = await placeholderFor('Bora Notion', 'bora@ernation.test');
    const page = await insertPage({ title: 'İçe aktarılan', createdBy: id, teamspace: ts });
    const before = await userCount();
    const inv = await send('POST', '/auth/invite', owner, { email: 'BORA@ernation.test', role: 'member' });
    expect(inv.status).toBe(200);
    const bora = await joinWith(((await inv.json()) as { url: string }).url, 'Bora');
    expect(bora.id).toBe(id);
    expect(await userCount()).toBe(before);
    expect(await userById(id)).toMatchObject({ email: 'bora@ernation.test', placeholder: 0, claim_email: null, disabled_at: null, status: 'active', role: 'member', name: 'Bora Notion' });
    // Signs in, is in the default teamspace, and the imported page still names them.
    const me = await send('GET', '/auth/me', bora);
    expect(me.status).toBe(200);
    expect(await isMember(ts, id)).toBe(true);
    expect((await e.DB.prepare('SELECT created_by FROM pages WHERE id = ?').bind(page).first())).toEqual({ created_by: id });
  });

  it('self sign-up with Bora@Ernation.test claims it as pending and approval activates it', async () => {
    const id = await placeholderFor('Bora İki', 'bora2@ernation.test');
    const before = await userCount();
    const res = await signup('Bora2@Ernation.Test');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(await userCount()).toBe(before);
    expect(await userById(id)).toMatchObject({ email: 'bora2@ernation.test', placeholder: 0, status: 'pending', role: 'guest', disabled_at: null, name: 'Bora İki' });
    const list = (await (await send('GET', '/api/signups', owner)).json()) as { signups: { id: string; claimed: boolean }[] };
    expect(list.signups.find((s) => s.id === id)).toMatchObject({ claimed: true });
    expect((await send('POST', `/api/signups/${id}/approve`, owner, { role: 'member' })).status).toBe(200);
    expect(await userById(id)).toMatchObject({ status: 'active', role: 'member', placeholder: 0 });
    expect(await isMember(ts, id)).toBe(true);
    // The request's own session now reaches the app.
    expect((await send('GET', '/api/users', { id, role: 'member', cookie: cookieOf(res) })).status).toBe(200);
  });

  it('rejecting a sign-up that claimed a placeholder reverts it', async () => {
    const id = await placeholderFor('Cem Notion', 'cem@ernation.test');
    const page = await insertPage({ title: 'Cem’in sayfası', createdBy: id, teamspace: ts });
    const res = await signup('CEM@ernation.test');
    expect(res.status).toBe(200);
    expect((await send('POST', `/api/signups/${id}/reject`, owner)).status).toBe(200);
    const row = await userById(id);
    expect(row).toMatchObject({ placeholder: 1, claim_email: 'cem@ernation.test', pw_hash: null, google_sub: null, status: 'active', role: 'member', name: 'Cem Notion' });
    expect(row!.email).toMatch(/^notion-[0-9a-f-]{36}@placeholder\.invalid$/);
    expect(row!.disabled_at).not.toBeNull();
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').bind(id).first()).toEqual({ n: 0 });
    expect((await e.DB.prepare('SELECT created_by FROM pages WHERE id = ?').bind(page).first())).toEqual({ created_by: id });
    // The real owner of the address can still claim it later.
    const inv = await send('POST', '/auth/invite', owner, { email: 'cem@ernation.test', role: 'member' });
    expect(inv.status).toBe(200);
    expect((await joinWith(((await inv.json()) as { url: string }).url, 'Cem')).id).toBe(id);
  });

  it('a pending request older than 30 days that claimed a placeholder reverts on the cron; others are deleted', async () => {
    const id = await placeholderFor('Eski İstek', 'eski@ernation.test');
    expect((await signup('eski@ernation.test')).status).toBe(200);
    expect((await signup('yeni-istek@ernation.test')).status).toBe(200);
    await purgePendingSignups(e.DB, Date.now() + PENDING_MS + 60_000);
    expect(await userById(id)).toMatchObject({ placeholder: 1, claim_email: 'eski@ernation.test' });
    expect(await e.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind('yeni-istek@ernation.test').first()).toBeNull();
  });

  it('the existing email guards are unchanged', async () => {
    const inv = await send('POST', '/auth/invite', owner, { email: 'ayse@ernation.test', role: 'member' });
    expect(inv.status).toBe(409);
    expect(((await inv.json()) as { code: string }).code).toBe('account_exists');
    // A placeholder's own made-up address is taken too, and its account cannot be signed into or reset.
    const id = await placeholderFor('Sahte', 'sahte@ernation.test');
    const fake = (await userById(id))!.email;
    expect((await send('POST', '/auth/invite', owner, { email: fake, role: 'member' })).status).toBe(409);
    expect((await signup(fake)).status).toBe(409);
    expect((await send('PATCH', `/api/users/${id}`, owner, { disabled: false })).status).toBe(404);
    expect((await userById(id))!.disabled_at).not.toBeNull();
  });
});

describe('a placeholder is no account', () => {
  it('a placeholder never appears in the share menu search and cannot be shared with (400 placeholder_not_shareable)', async () => {
    const id = await placeholderFor('Paylaşılamaz', 'paylasilamaz@ernation.test');
    const users = (await (await send('GET', '/api/users', owner)).json()) as { users: { id: string }[] };
    expect(users.users.map((u) => u.id)).not.toContain(id);
    const page = await insertPage({ title: 'Paylaşım', createdBy: owner.id, teamspace: ts });
    const res = await send('PUT', `/api/pages/${page}/share`, owner, { principal: `u:${id}`, level: 'view' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Bu kişinin henüz hesabı yok; önce davet edin.', code: 'placeholder_not_shareable' });
    // Its made-up address is refused the same way; its real one gets a guest invite (claimed on join).
    const fake = (await userById(id))!.email;
    expect(((await (await send('PUT', `/api/pages/${page}/share`, owner, { principal: fake, level: 'view' })).json()) as { code: string }).code).toBe('placeholder_not_shareable');
    expect((await send('PUT', `/api/pages/${page}/share`, owner, { principal: 'paylasilamaz@ernation.test', level: 'view' })).status).toBe(200);
  });

  it('a placeholder gets no notification for a mention', async () => {
    const id = await placeholderFor('Bildirimsiz', 'bildirimsiz@ernation.test');
    // An imported page the placeholder created: a new thread there would tell its creator.
    const page = await insertPage({ title: 'Bildirim', createdBy: id, teamspace: ts });
    const mention = { type: 'mention', props: { kind: 'user', id, label: 'Bildirimsiz', date: '' } };
    const body = (...content: unknown[]) => ({ initialComment: { body: [{ type: 'paragraph', content }] }, metadata: { anchor: 'page' } });
    // A mention of someone the writer may not list is refused, as for an unknown id.
    const refused = await send('POST', `/api/pages/${page}/threads`, owner, body(mention));
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect((await send('POST', `/api/pages/${page}/threads`, owner, body({ type: 'text', text: 'Merhaba', styles: {} }))).status).toBe(200);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?').bind(id).first()).toEqual({ n: 0 });
  });

  it("the owner's people screen lists placeholders apart, with the email each waits for", async () => {
    const id = await placeholderFor('Davet Edilecek', 'davet@ernation.test');
    const manage = (await (await send('GET', '/api/users/manage', owner)).json()) as { users: { id: string }[]; placeholders: { id: string; name: string; claim_email: string | null }[] };
    expect(manage.users.map((u) => u.id)).not.toContain(id);
    expect(manage.placeholders).toContainEqual({ id, name: 'Davet Edilecek', claim_email: 'davet@ernation.test', role: 'member' });
    const admin = await newUser(owner, 'yonetici@ernation.test', 'membership_admin');
    const theirs = (await (await send('GET', '/api/users/manage', admin)).json()) as Record<string, unknown>;
    expect(theirs.placeholders).toBeUndefined();
  });
});

describe('review round 1: races, names and mapping edges', () => {
  it('a verified join wins over an unverified pending claim that lands between its read and its write (review 1)', async () => {
    const id = await placeholderFor('Fırat Notion', 'firat@ernation.test');
    const token = await inviteToken({ email: 'firat@ernation.test', role: 'member' });
    const r = await joinInvite(interleaved(() => pendingClaim(id, 'firat@ernation.test')), joinInput(token, 'Fırat'));
    expect(r.user).toMatchObject({ id, name: 'Fırat Notion', role: 'member' });
    const row = (await userById(id))!;
    expect(row).toMatchObject({ status: 'active', role: 'member', placeholder: 0, signup_via: null });
    expect(row.pw_hash).not.toBe('saldirgan');
    // The unverified request's session is gone; only the join's own remains.
    expect(await sessionsOf(id)).toEqual([await sha256Hex(r.sessionToken)]);
    expect(await usedAt(token)).not.toBeNull();
  });

  it('a join that loses its placeholder to another verified claim signs no one in and keeps its invite (review 1)', async () => {
    const id = await placeholderFor('Gizem Notion', 'gizem@ernation.test');
    const page = await insertPage({ title: 'Misafir sayfası', createdBy: owner.id, teamspace: ts });
    const first = await inviteToken({ email: 'gizem@ernation.test', role: 'member' });
    const second = await inviteToken({ email: 'gizem@ernation.test', role: 'guest', page_id: page, level: 'edit' });
    expect(first).not.toBe(second);
    await expect(joinInvite(interleaved(() => activeClaim(id, 'gizem@ernation.test')), joinInput(second, 'Gizem'))).rejects.toMatchObject({ status: 409 });
    expect((await userById(id))!.pw_hash).toBe('kazanan');
    expect(await sessionsOf(id)).toEqual([]);
    expect(await usedAt(second)).toBeNull();
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM acl_grants WHERE principal = ?').bind(`u:${id}`).first()).toEqual({ n: 0 });
  });

  it('a placeholder claim whose invite stops being live meanwhile answers invite_used; a Google sign-up then waits as pending (review 2)', async () => {
    const id = await placeholderFor('Kaan Notion', 'kaan@ernation.test');
    const token = await inviteToken({ email: 'kaan@ernation.test', role: 'member' });
    const spend = () => [e.DB.prepare('UPDATE invites SET used_at = ?1 WHERE email = ?2').bind(Date.now(), 'kaan@ernation.test')];
    await expect(joinInvite(interleaved(spend), joinInput(token, 'Kaan'))).rejects.toMatchObject({ status: 410 });
    expect(await userById(id)).toMatchObject({ placeholder: 1, claim_email: 'kaan@ernation.test' });
    expect(await sessionsOf(id)).toEqual([]);

    // The same race on a Google sign-up with that invite: no invite any more, so a pending request.
    const id2 = await placeholderFor('Lale Notion', 'lale@ernation.test');
    await inviteToken({ email: 'lale@ernation.test', role: 'member' });
    const spend2 = () => [e.DB.prepare('UPDATE invites SET used_at = ?1 WHERE email = ?2').bind(Date.now(), 'lale@ernation.test')];
    const r = await createPendingUser(
      interleaved(spend2),
      { email: 'lale@ernation.test', name: 'Lale', pwSalt: null, pwHash: null, googleSub: 'sub-lale', via: 'google' },
      '203.0.113.79',
    );
    expect(r).toMatchObject({ ok: true, userId: id2, status: 'pending' });
    expect(await userById(id2)).toMatchObject({ placeholder: 0, status: 'pending', google_sub: 'sub-lale' });
  });

  it('a pending sign-up that loses its placeholder to a verified claim writes nothing and answers exists (review 1)', async () => {
    const id = await placeholderFor('Hande Notion', 'hande@ernation.test');
    const changesBefore = await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<{ n: number }>();
    const r = await createPendingUser(
      interleaved(() => activeClaim(id, 'hande@ernation.test')),
      { email: 'hande@ernation.test', name: 'Hande', pwSalt: 'x', pwHash: 'h', googleSub: null, via: 'password' },
      '203.0.113.77',
    );
    expect(r).toEqual({ ok: false, reason: 'exists' });
    expect(await sessionsOf(id)).toEqual([]);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM register_quota WHERE key = 'signup:203.0.113.77'`).first()).toEqual({ n: 0 });
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first()).toEqual(changesBefore);
  });

  it('an unverified sign-up that claims a placeholder does not learn the imported name (review 3)', async () => {
    await placeholderFor('Gizli Ad Soyad', 'ilker@ernation.test');
    const c = creds();
    const res = await send('POST', '/auth/signup', null, { email: 'ilker@ernation.test', name: 'Yazılan', ...c }, { 'CF-Connecting-IP': '203.0.113.78' });
    expect(res.status).toBe(200);
    const me = (await (await send('GET', '/auth/me', { id: '', role: 'guest', cookie: cookieOf(res) })).json()) as { user: { name: string } };
    expect(me.user.name).toBe('ilker');
    const login = await send('POST', '/auth/login', null, { email: 'ilker@ernation.test', key: c.key });
    expect(login.status).toBe(200);
    const text = await login.text();
    expect(text).not.toContain('Gizli');
    expect((JSON.parse(text) as { user: { name: string } }).user.name).toBe('ilker');
    // The owner still sees whom the request claims.
    const list = (await (await send('GET', '/api/signups', owner)).json()) as { signups: { email: string; name: string }[] };
    expect(list.signups.find((x) => x.email === 'ilker@ernation.test')?.name).toBe('Gizli Ad Soyad');
  });

  it('an override for a person the run already made a placeholder of is refused (review 4)', async () => {
    const p = person('Ali Notion', 'ali-notion@ernation.test', { accept_placeholder: true });
    const placeholder = (await mapOf([p]))[p.notion_id]!.user_id!;
    const res = await importPeople([{ ...p, user_id: ayse.id }]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_import_record', params: { notion_id: p.notion_id } });
    expect((await userById(placeholder))?.source).toBe(`notion:${p.notion_id}`);
    // An override naming the account the person already maps to stays fine.
    const q = person('Ayşe Tekrar', 'ayse.tekrar@ernation.test', { user_id: ayse.id });
    expect((await mapOf([q]))[q.notion_id]).toEqual({ user_id: ayse.id, status: 'active' });
    expect((await mapOf([q]))[q.notion_id]).toEqual({ user_id: ayse.id, status: 'active' });
  });

  it('an email matching a disabled account maps to it as a placeholder (review 5)', async () => {
    const gone = await newUser(owner, 'ayrildi@ernation.test', 'member');
    expect((await send('PATCH', `/api/users/${gone.id}`, owner, { disabled: true })).status).toBe(200);
    const p = person('Ayrıldı', 'Ayrildi@Ernation.test');
    expect(await mapOf([p])).toEqual({ [p.notion_id]: { user_id: gone.id, status: 'placeholder' } });
    expect(await mapOf([p])).toEqual({ [p.notion_id]: { user_id: gone.id, status: 'placeholder' } });
  });

  it('a bot never maps to an account by email, so it never becomes claimable (review 6)', async () => {
    const pending = await signup('bot-adresi@ernation.test');
    expect(pending.status).toBe(200);
    const bot = person('Otomasyon İki', 'bot-adresi@ernation.test', { bot: true });
    const id = (await mapOf([bot]))[bot.notion_id]!.user_id!;
    const row = (await userById(id))!;
    expect(row).toMatchObject({ placeholder: 1, role: 'guest', claim_email: null });
    expect(await e.DB.prepare('SELECT source FROM users WHERE email = ?').bind('bot-adresi@ernation.test').first()).toEqual({ source: null });
  });
});

// --- Google first sign-in (a fake Google, as in google.test.ts) ---------------------------------

const CLIENT_ID = 'test-client.apps.googleusercontent.test';
const enc = new TextEncoder();
let googleKey: CryptoKeyPair;
const codes = new Map<string, { claims: Record<string, unknown>; challenge: string }>();
let seq = 0;
const b64json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));

async function fakeGoogle(url: string, init?: RequestInit): Promise<Response> {
  if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
    const pub = (await crypto.subtle.exportKey('jwk', googleKey.publicKey)) as JsonWebKey;
    return Response.json({ keys: [{ kty: 'RSA', n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'k1' }] });
  }
  const form = new URLSearchParams(String(init?.body));
  const p = codes.get(form.get('code') ?? '')!;
  const input = `${b64json({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64json(p.claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', googleKey.privateKey, enc.encode(input)));
  return Response.json({ id_token: `${input}.${b64url(sig)}` });
}

async function googleSignIn(email: string, sub: string): Promise<Response> {
  const start = await SELF.fetch(`${ORIGIN}/auth/google/start`, { redirect: 'manual' });
  const q = new URL(start.headers.get('location')!).searchParams;
  const flow = start.headers.getSetCookie().find((c) => c.startsWith('ern_oauth='))!.split(';')[0]!;
  const now = Math.floor(Date.now() / 1000);
  const code = `code-${++seq}`;
  codes.set(code, {
    claims: { iss: 'https://accounts.google.com', aud: CLIENT_ID, sub, email, email_verified: true, name: 'Google Adı', nonce: q.get('nonce'), iat: now, exp: now + 3600 },
    challenge: q.get('code_challenge')!,
  });
  return SELF.fetch(`${ORIGIN}/auth/google/callback?code=${code}&state=${q.get('state')}`, { redirect: 'manual', headers: { cookie: flow } });
}

describe('claiming through Google', () => {
  beforeAll(async () => {
    googleKey = (await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
    )) as CryptoKeyPair;
  });
  beforeEach(() => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://oauth2.googleapis.com/') || url.startsWith('https://www.googleapis.com/')) {
        return fakeGoogle(url, input instanceof Request ? { method: input.method, body: await input.text() } : init);
      }
      return real(input, init);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('Google first sign-in with bora@ERNATION.test and no invite claims it as pending', async () => {
    const id = await placeholderFor('Bora Üç', 'bora3@ernation.test');
    const res = await googleSignIn('bora3@ERNATION.test', 'sub-bora3');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(await userById(id)).toMatchObject({ email: 'bora3@ernation.test', placeholder: 0, status: 'pending', google_sub: 'sub-bora3', name: 'Bora Üç' });
  });

  it('approving a pending sign-up claims it', async () => {
    const id = await placeholderFor('Deniz Notion', 'deniz@ernation.test');
    expect((await googleSignIn('Deniz@Ernation.test', 'sub-deniz')).status).toBe(302);
    const approve = await send('POST', `/api/signups/${id}/approve`, owner, { role: 'member' });
    expect(approve.status).toBe(200);
    expect(await approve.json()).toEqual({ user: { id, role: 'member' } });
    expect(await userById(id)).toMatchObject({ status: 'active', placeholder: 0, claim_email: null, disabled_at: null, google_sub: 'sub-deniz' });
    expect(await isMember(ts, id)).toBe(true);
    // Signs in again with Google as an active account.
    const again = await googleSignIn('deniz@ernation.test', 'sub-deniz');
    expect(again.headers.get('location')).toBe('/');
  });

  it('a Google sign-in with a live invite takes over an unverified pending claim of the placeholder (review 1)', async () => {
    const id = await placeholderFor('Jale Notion', 'jale@ernation.test');
    expect((await send('POST', '/auth/invite', owner, { email: 'jale@ernation.test', role: 'member' })).status).toBe(200);
    await e.DB.batch(pendingClaim(id, 'jale@ernation.test'));
    const res = await googleSignIn('jale@ernation.test', 'sub-jale');
    expect(res.headers.get('location')).toBe('/');
    expect(await userById(id)).toMatchObject({ status: 'active', role: 'member', google_sub: 'sub-jale', pw_hash: null, name: 'Jale Notion' });
    expect(await sessionsOf(id)).not.toContain(`saldirgan-${id}`);
    expect(await isMember(ts, id)).toBe(true);
  });

  it('a Google first sign-in with a live invite claims the placeholder as an active account', async () => {
    const id = await placeholderFor('Ece Notion', 'ece@ernation.test');
    expect((await send('POST', '/auth/invite', owner, { email: 'ece@ernation.test', role: 'member' })).status).toBe(200);
    const res = await googleSignIn('ECE@ernation.test', 'sub-ece');
    expect(res.headers.get('location')).toBe('/');
    expect(await userById(id)).toMatchObject({ email: 'ece@ernation.test', status: 'active', role: 'member', placeholder: 0, google_sub: 'sub-ece' });
    expect(await isMember(ts, id)).toBe(true);
  });
});
