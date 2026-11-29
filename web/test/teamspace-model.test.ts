import { describe, expect, it } from 'vitest';
import { memberCandidates } from '../src/teamspaces/teamspace-model';

const people = [
  { id: 'a', name: 'Ayşe Yılmaz', email: 'ayse@x.test', role: 'member' as const },
  { id: 'b', name: 'İkinci Üye', email: 'uye2@x.test', role: 'membership_admin' as const },
  { id: 'g', name: 'Misafir', email: 'misafir@x.test', role: 'guest' as const },
  { id: 'o', name: 'Sahip', email: 'sahip@x.test', role: 'owner' as const },
];

describe('memberCandidates', () => {
  it('offers people who are not members yet, never guests, matching name or email (Turkish folding)', () => {
    const members = [{ id: 'o' }];
    expect(memberCandidates('', people, members)).toEqual([]);
    expect(memberCandidates('ikinci', people, members).map((p) => p.id)).toEqual(['b']);
    expect(memberCandidates('İKİNCİ', people, members).map((p) => p.id)).toEqual(['b']);
    expect(memberCandidates('x.test', people, members).map((p) => p.id)).toEqual(['a', 'b']);
    expect(memberCandidates('misafir', people, members)).toEqual([]);
    expect(memberCandidates('sahip', people, members)).toEqual([]);
  });
});
