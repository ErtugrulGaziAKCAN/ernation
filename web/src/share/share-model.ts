import type { Level, Person } from '../api';
import { messages } from '../i18n';

// Pure helpers of the Paylaş menu: which levels a picker offers, what a grant
// row is called, the order of the rows, and what the invite box suggests.
// Unit tested (web/test/share-model.test.ts).

export type Grant = { principal: string; level: Level; name: string | null };
export type { Person };

/** Notion's order, widest first. */
const ORDER: Level[] = ['full', 'edit', 'edit_content', 'comment', 'view'];

/**
 * The levels a picker offers. "İçerik düzenleyebilir" only on databases (and
 * their rows); "Erişim yok" only with `withNone` (rows, not the invite box);
 * `onlyNone` leaves only "Erişim yok" enabled ("everyone" on a page of a closed
 * or private teamspace).
 */
export function levelChoices(opts: { database: boolean; withNone?: boolean; onlyNone?: boolean }): { level: Level; disabled: boolean }[] {
  const levels = ORDER.filter((l) => l !== 'edit_content' || opts.database);
  if (opts.withNone) levels.push('none');
  return levels.map((level) => ({ level, disabled: !!opts.onlyNone && level !== 'none' }));
}

/** The name a grant row shows: the person (the caller marked), a teamspace group, or everyone. */
export function principalName(g: Grant, meId: string): string {
  const m = messages();
  if (g.principal === 'w') return m.share.everyone;
  if (g.principal.startsWith('tm:')) return m.share.members(g.name ?? '');
  if (g.principal.startsWith('to:')) return m.share.owners(g.name ?? '');
  const name = g.name || m.share.unnamed;
  return g.principal === `u:${meId}` ? m.share.you(name) : name;
}

const collator = new Intl.Collator('tr', { sensitivity: 'base' });
const fold = (s: string) => s.toLocaleLowerCase('tr');

/** People by name, then teamspace groups (owners, then members); everyone apart; rows at no access left out. */
export function groupGrants(grants: Grant[]): { rows: Grant[]; everyone: Grant | null } {
  const live = grants.filter((g) => g.level !== 'none' && g.principal !== 'w');
  const people = live.filter((g) => g.principal.startsWith('u:')).sort((a, b) => collator.compare(a.name ?? '', b.name ?? ''));
  const groups = live.filter((g) => !g.principal.startsWith('u:')).sort((a, b) => (a.principal < b.principal ? 1 : -1));
  return { rows: [...people, ...groups], everyone: grants.find((g) => g.principal === 'w') ?? null };
}

/**
 * The caller's row first, like Notion ("<Ad> (Siz)"). When they reach the page
 * only through a group (or below full, where only their own way in is listed),
 * a stand-in row with their level is put first; `standIn` says so (read-only).
 */
export function selfFirst(rows: Grant[], meId: string, me: { name: string; level: Level } | null): { rows: Grant[]; standIn: boolean } {
  const key = `u:${meId}`;
  const own = rows.find((g) => g.principal === key);
  if (own) return { rows: [own, ...rows.filter((g) => g !== own)], standIn: false };
  if (!me) return { rows, standIn: false };
  return { rows: [{ principal: key, level: me.level, name: me.name }, ...rows], standIn: true };
}

export const isEmail = (q: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.trim());

export type Suggestion = { key: string; kind: 'person' | 'group' | 'email'; label: string; principal: string; detail?: string; person?: Person };

/**
 * What the invite box offers for `q`: people whose name or email contains it
 * (not those already on the page), the page's teamspace groups that are
 * missing (teamspace pages only), and an unknown email as a guest invite.
 */
export function suggest(q: string, ctx: { people: Person[]; grants: Grant[]; teamspace: { id: string; name: string } | null }): Suggestion[] {
  const m = messages();
  const query = q.trim();
  if (!query) return [];
  const on = new Set(ctx.grants.filter((g) => g.level !== 'none').map((g) => g.principal));
  const nameQ = fold(query);
  const mailQ = query.toLowerCase();
  const out: Suggestion[] = [];
  for (const p of ctx.people) {
    if (on.has(`u:${p.id}`)) continue;
    if (fold(p.name).includes(nameQ) || p.email.toLowerCase().includes(mailQ)) {
      out.push({ key: `u:${p.id}`, kind: 'person', label: p.name, detail: p.email, principal: `u:${p.id}`, person: p });
    }
  }
  if (ctx.teamspace && fold(ctx.teamspace.name).includes(nameQ)) {
    for (const [prefix, label] of [['tm:', m.share.members], ['to:', m.share.owners]] as const) {
      const principal = `${prefix}${ctx.teamspace.id}`;
      if (!on.has(principal)) out.push({ key: principal, kind: 'group', label: label(ctx.teamspace.name), detail: m.share.groupHint, principal });
    }
  }
  if (isEmail(query) && !ctx.people.some((p) => p.email.toLowerCase() === mailQ)) {
    out.push({ key: mailQ, kind: 'email', label: mailQ, principal: mailQ });
  }
  return out;
}
