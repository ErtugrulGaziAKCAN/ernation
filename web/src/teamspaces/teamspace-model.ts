import type { Person } from '../api';

// Pure helpers of the teamspace screens (web/test/teamspace-model.test.ts).

const fold = (s: string) => s.toLocaleLowerCase('tr');

/** People the member search offers: not members yet, never guests (they cannot join teamspaces), by name or email. */
export function memberCandidates(q: string, people: Person[], members: { id: string }[]): Person[] {
  const query = q.trim();
  if (!query) return [];
  const inside = new Set(members.map((m) => m.id));
  const nameQ = fold(query);
  const mailQ = query.toLowerCase();
  return people.filter((p) => p.role !== 'guest' && !inside.has(p.id) && (fold(p.name).includes(nameQ) || p.email.toLowerCase().includes(mailQ)));
}
