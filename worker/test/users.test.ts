import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOwner, createTeamspace, insertPage, joinWith, newUser, send, type Who } from './helpers';

// GET /api/users (Task 12, read-only; Task 13 extends it): the people the
// share menu and the teamspace member list suggest.

type U = { id: string; name: string; email: string; role: string };

let owner: Who;
let alice: Who;
let bob: Who;
let gone: Who;
let guest: Who;
let loner: Who;
let carol: Who;
let trashable = '';
let ts = '';

const users = async (who: Who) => {
  const res = await send('GET', '/api/users', who);
  expect(res.status).toBe(200);
  return ((await res.json()) as { users: U[] }).users;
};
const put = (who: Who, page: string, principal: string, level: string) => send('PUT', `/api/pages/${page}/share`, who, { principal, level });

beforeAll(async () => {
  owner = await bootstrapOwner('owner@users.test');
  alice = await newUser(owner, 'alice@users.test', 'member');
  bob = await newUser(owner, 'bob@users.test', 'member');
  gone = await newUser(owner, 'gone@users.test', 'member');
  await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), gone.id).run();
  ts = await createTeamspace(alice, 'Ürün', 'open');
  // A guest invited to one of alice's pages, and a guest nobody shared anything with.
  const page = await insertPage({ title: 'Misafir sayfası', createdBy: alice.id, teamspace: ts });
  expect((await put(alice, page, `u:${bob.id}`, 'view')).status).toBe(200);
  const res = await put(alice, page, 'misafir@users.test', 'comment');
  guest = await joinWith(((await res.json()) as { url: string }).url, 'Misafir');
  loner = await newUser(owner, 'loner@users.test', 'guest');
  // A second page shares the guest with carol; it is trashed in the test below.
  carol = await newUser(owner, 'carol@users.test', 'member');
  trashable = await insertPage({ title: 'Çöpe gidecek', createdBy: alice.id, teamspace: ts });
  expect((await put(alice, trashable, `u:${carol.id}`, 'view')).status).toBe(200);
  expect((await put(alice, trashable, `u:${guest.id}`, 'view')).status).toBe(200);
});

describe('GET /api/users', () => {
  it('needs a signed-in caller', async () => {
    expect((await send('GET', '/api/users')).status).toBe(401);
  });

  it('a member or the owner sees every active user with id, name, email and role', async () => {
    for (const who of [owner, alice]) {
      const list = await users(who);
      expect(list.map((u) => u.email).sort()).toEqual(
        ['alice@users.test', 'bob@users.test', 'carol@users.test', 'loner@users.test', 'misafir@users.test', 'owner@users.test'].sort(),
      );
      expect(list.find((u) => u.id === alice.id)).toEqual({ id: alice.id, name: 'Kişi alice@users.test', email: 'alice@users.test', role: 'member' });
      expect(list.find((u) => u.id === guest.id)?.role).toBe('guest');
      // A disabled account is not suggested.
      expect(list.some((u) => u.id === gone.id)).toBe(false);
    }
  });

  it('a guest sees only the people on the grants of live pages shared with them', async () => {
    // The pages' person grants are bob, carol and the guest; alice reaches them through the teamspace groups, which are not people.
    expect((await users(guest)).map((u) => u.email).sort()).toEqual(['bob@users.test', 'carol@users.test', 'misafir@users.test']);
    // Once the page they share is in the trash, carol is no longer suggested to the guest (R19).
    expect((await send('DELETE', `/api/pages/${trashable}`, alice)).status).toBe(200);
    expect((await users(guest)).map((u) => u.email).sort()).toEqual(['bob@users.test', 'misafir@users.test']);
    // A guest with no shared page sees only themselves.
    expect((await users(loner)).map((u) => u.id)).toEqual([loner.id]);
  });
});
