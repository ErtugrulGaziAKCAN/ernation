// People (F4, F47, F50): Notion's users as the import's people records. The server matches each to
// an ErNation account by email (any case); `<run>/people.json`, written by the user, maps a person
// to an account by id or accepts them as a placeholder. Bots are always placeholders.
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

export function buildPeople(users: NotionUser[], overrides: PeopleOverrides): ImportUserIn[] {
  const placeholders = new Set(overrides.placeholders);
  return users.map((u) => {
    const bot = u.type === 'bot';
    const email = typeof u.person?.email === 'string' && u.person.email !== '' ? u.person.email : null;
    const out: ImportUserIn = { notion_id: u.id, email, name: u.name?.trim() || 'Adsız', avatar_url: u.avatar_url ?? null, bot };
    if (Object.hasOwn(overrides.map, u.id)) out.user_id = overrides.map[u.id]!;
    if (bot || placeholders.has(u.id)) out.accept_placeholder = true;
    return out;
  });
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
