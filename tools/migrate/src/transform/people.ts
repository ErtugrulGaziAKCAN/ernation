// People (F4, F47, F50): Notion's users as the import's people records. The server matches each to
// an ErNation account by email (any case); `<run>/people.json`, written by the user, maps a person
// to an account by id or accepts them as a placeholder. Bots are always placeholders, and so is
// every person the extract names whom `GET /v1/users` leaves out (people who left, guests).
import { readFileSync } from 'node:fs';
import type { NotionUser } from './context';

/** Task 2's people record (shared/src/import once it lands). */
export type ImportUserIn = {
  notion_id: string;
  email: string | null;
  name: string;
  avatar_url: string | null;
  bot: boolean;
  /** The ErNation user people.json maps this person to. */
  user_id?: string;
  accept_placeholder?: boolean;
};

export type PeopleOverrides = {
  map: Record<string /* notion user */, string /* ErNation user */>;
  /** Notion users the user accepts as placeholders. */
  placeholders: string[];
};

/**
 * Every Notion user an extract names, with the name it shows when one does: any `{ object: 'user',
 * id }` inside the given objects (row authors and editors, people values and their property items,
 * user mentions in rich text, comment authors, block authors, and the people views name, through
 * `viewUsers`). Walked with an explicit stack.
 */
export function referencedUsers(...roots: unknown[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const stack: unknown[] = [...roots];
  while (stack.length) {
    const v = stack.pop();
    if (Array.isArray(v)) {
      stack.push(...v);
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    const o = v as Record<string, unknown>;
    if (o.object === 'user' && typeof o.id === 'string') {
      const name = typeof o.name === 'string' && o.name.trim() !== '' ? o.name.trim() : null;
      if (!out.has(o.id) || (out.get(o.id) === null && name !== null)) out.set(o.id, name);
    }
    for (const x of Object.values(o)) if (typeof x === 'object' && x !== null) stack.push(x);
  }
  return out;
}

/**
 * The people records of a run (F4, F47, F50, P8-R64): every user of `GET /v1/users`, then every
 * other Notion user the extract names (`seen`: people who left and guests, whom the list leaves
 * out) and every person people.json names. `user_id` comes from people.json's map. A bot, a person
 * people.json lists as a placeholder, and a person the user list does not have (no email to
 * match by) are placeholders, unless people.json maps them to an account.
 */
export function buildPeople(users: NotionUser[], overrides: PeopleOverrides, seen: ReadonlyMap<string, string | null> = new Map()): ImportUserIn[] {
  const placeholders = new Set(overrides.placeholders);
  const mapped = (id: string) => Object.hasOwn(overrides.map, id);
  const out: ImportUserIn[] = users.map((u) => {
    const bot = u.type === 'bot';
    const email = typeof u.person?.email === 'string' && u.person.email !== '' ? u.person.email : null;
    const rec: ImportUserIn = { notion_id: u.id, email, name: u.name?.trim() || 'Adsız', avatar_url: u.avatar_url ?? null, bot };
    if (mapped(u.id)) rec.user_id = overrides.map[u.id]!;
    if (bot || placeholders.has(u.id)) rec.accept_placeholder = true;
    return rec;
  });
  const listed = new Set(users.map((u) => u.id));
  const others = new Map<string, string | null>(seen);
  for (const id of [...overrides.placeholders, ...Object.keys(overrides.map)]) if (!others.has(id)) others.set(id, null);
  for (const [id, name] of others) {
    if (listed.has(id)) continue;
    const rec: ImportUserIn = { notion_id: id, email: null, name: name ?? 'Adsız', avatar_url: null, bot: false };
    if (mapped(id)) rec.user_id = overrides.map[id]!;
    else rec.accept_placeholder = true;
    out.push(rec);
  }
  return out;
}

/** `<run>/people.json`; no file is no override. A file of another shape stops the run. */
export function readPeopleOverrides(path: string): PeopleOverrides {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { map: {}, placeholders: [] };
    throw e;
  }
  const v = JSON.parse(raw) as unknown;
  const obj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  if (!obj(v)) throw new Error('people.json: expected { map, placeholders }');
  const map = v.map ?? {};
  const placeholders = v.placeholders ?? [];
  if (!obj(map) || !Object.values(map).every((x) => typeof x === 'string')) throw new Error('people.json: map must hold Notion user id → ErNation user id');
  if (!Array.isArray(placeholders) || !placeholders.every((x) => typeof x === 'string')) throw new Error('people.json: placeholders must be a list of Notion user ids');
  return { map: map as Record<string, string>, placeholders: placeholders as string[] };
}
