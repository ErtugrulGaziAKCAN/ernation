import { beforeAll, describe, expect, it } from 'vitest';
import { setLocale } from '../src/i18n';
import { groupGrants, isEmail, levelChoices, principalName, selfFirst, suggest, type Grant, type Person } from '../src/share/share-model';
import { avatarColor, initials } from '../src/ui/avatar-model';

// The labels below are the Turkish ones (Node's navigator says en-US).
beforeAll(() => setLocale('tr'));

const ME = '11111111-1111-4111-8111-111111111111';
const AYSE = '22222222-2222-4222-8222-222222222222';
const IREM = '33333333-3333-4333-8333-333333333333';
const TS = '44444444-4444-4444-8444-444444444444';

const people: Person[] = [
  { id: ME, name: 'Sahip Kişi', email: 'sahip@x.test', role: 'owner' },
  { id: AYSE, name: 'Ayşe Yılmaz', email: 'ayse@x.test', role: 'member' },
  { id: IREM, name: 'İrem Işık', email: 'irem@x.test', role: 'guest' },
];

describe('share model', () => {
  it('levelChoices: Notion order; "İçerik düzenleyebilir" only on databases; "Erişim yok" only where asked', () => {
    expect(levelChoices({ database: false }).map((c) => c.level)).toEqual(['full', 'edit', 'comment', 'view']);
    expect(levelChoices({ database: true }).map((c) => c.level)).toEqual(['full', 'edit', 'edit_content', 'comment', 'view']);
    expect(levelChoices({ database: false, withNone: true }).map((c) => c.level)).toEqual(['full', 'edit', 'comment', 'view', 'none']);
    expect(levelChoices({ database: false }).every((c) => !c.disabled)).toBe(true);
    // Everyone in the workspace gets more than no access only on an open teamspace's page.
    const closed = levelChoices({ database: false, withNone: true, onlyNone: true });
    expect(closed.filter((c) => !c.disabled).map((c) => c.level)).toEqual(['none']);
  });

  it('principalName names people, teamspace groups and everyone; marks the caller', () => {
    expect(principalName({ principal: `u:${AYSE}`, level: 'edit', name: 'Ayşe Yılmaz' }, ME)).toBe('Ayşe Yılmaz');
    expect(principalName({ principal: `u:${ME}`, level: 'full', name: 'Sahip Kişi' }, ME)).toBe('Sahip Kişi (Siz)');
    expect(principalName({ principal: `tm:${TS}`, level: 'full', name: 'Genel' }, ME)).toBe('Genel üyeleri');
    expect(principalName({ principal: `to:${TS}`, level: 'full', name: 'Genel' }, ME)).toBe('Genel sahipleri');
    expect(principalName({ principal: 'w', level: 'view', name: null }, ME)).toBe('Çalışma alanındaki herkes');
    expect(principalName({ principal: `u:${AYSE}`, level: 'view', name: null }, ME)).toBe('Adsız kişi');
  });

  it('groupGrants: people by name (Turkish order), then teamspace groups; everyone apart; no-access rows left out', () => {
    const grants: Grant[] = [
      { principal: 'w', level: 'view', name: null },
      { principal: `to:${TS}`, level: 'full', name: 'Genel' },
      { principal: `u:${IREM}`, level: 'comment', name: 'İrem Işık' },
      { principal: `tm:${TS}`, level: 'none', name: 'Genel' },
      { principal: `u:${AYSE}`, level: 'edit', name: 'Ayşe Yılmaz' },
      { principal: `u:${ME}`, level: 'none', name: 'Sahip Kişi' },
    ];
    const g = groupGrants(grants);
    expect(g.rows.map((r) => r.principal)).toEqual([`u:${AYSE}`, `u:${IREM}`, `to:${TS}`]);
    expect(g.everyone).toEqual({ principal: 'w', level: 'view', name: null });
    expect(groupGrants([]).everyone).toBeNull();
  });

  it("selfFirst: the caller's row leads; without a grant of their own, a stand-in row with their level is added", () => {
    const rows: Grant[] = [
      { principal: `u:${AYSE}`, level: 'edit', name: 'Ayşe Yılmaz' },
      { principal: `u:${ME}`, level: 'full', name: 'Sahip Kişi' },
      { principal: `to:${TS}`, level: 'full', name: 'Genel' },
    ];
    expect(selfFirst(rows, ME, { name: 'Sahip Kişi', level: 'full' })).toEqual({
      rows: [rows[1], rows[0], rows[2]],
      standIn: false,
    });
    const viaGroup = [rows[0]!, rows[2]!];
    expect(selfFirst(viaGroup, ME, { name: 'Sahip Kişi', level: 'comment' })).toEqual({
      rows: [{ principal: `u:${ME}`, level: 'comment', name: 'Sahip Kişi' }, rows[0], rows[2]],
      standIn: true,
    });
    // Unknown own name or level: no stand-in.
    expect(selfFirst(viaGroup, ME, null)).toEqual({ rows: viaGroup, standIn: false });
  });

  it('isEmail accepts plain addresses only', () => {
    expect(isEmail('a@b.co')).toBe(true);
    expect(isEmail('  Ayse@X.test ')).toBe(true);
    for (const bad of ['', 'ayse', 'a@b', 'a b@c.d', '@b.co']) expect(isEmail(bad)).toBe(false);
  });

  it('suggest: people by name or email (Turkish case folding), not those already on the page', () => {
    const grants: Grant[] = [{ principal: `u:${ME}`, level: 'full', name: 'Sahip Kişi' }];
    const base = { people, grants, teamspace: null };
    expect(suggest('', base)).toEqual([]);
    expect(suggest('ayşe', base).map((s) => s.key)).toEqual([`u:${AYSE}`]);
    expect(suggest('AYŞE', base).map((s) => s.key)).toEqual([`u:${AYSE}`]);
    expect(suggest('irem', base).map((s) => s.key)).toEqual([`u:${IREM}`]);
    expect(suggest('İREM', base).map((s) => s.key)).toEqual([`u:${IREM}`]);
    expect(suggest('x.test', base).map((s) => s.key)).toEqual([`u:${AYSE}`, `u:${IREM}`]);
    expect(suggest('sahip', base)).toEqual([]);
    // Someone with a no-access row can be added again.
    expect(suggest('ayşe', { ...base, grants: [{ principal: `u:${AYSE}`, level: 'none', name: 'Ayşe Yılmaz' }] }).map((s) => s.key)).toEqual([`u:${AYSE}`]);
  });

  it('suggest: an unknown email becomes a guest invite; a known one is that person', () => {
    const base = { people, grants: [], teamspace: null };
    expect(suggest('yeni@dis.test', base)).toEqual([{ key: 'yeni@dis.test', kind: 'email', label: 'yeni@dis.test', principal: 'yeni@dis.test' }]);
    expect(suggest('Ayse@X.test', base).map((s) => s.key)).toEqual([`u:${AYSE}`]);
  });

  it('suggest: the teamspace groups on a teamspace page only, when missing', () => {
    const teamspace = { id: TS, name: 'Genel' };
    expect(suggest('gen', { people, grants: [], teamspace }).map((s) => s.key)).toEqual([`tm:${TS}`, `to:${TS}`]);
    const has = [{ principal: `tm:${TS}`, level: 'full' as const, name: 'Genel' }];
    expect(suggest('gen', { people, grants: has, teamspace }).map((s) => s.key)).toEqual([`to:${TS}`]);
    expect(suggest('gen', { people, grants: [], teamspace: null })).toEqual([]);
  });

  it('avatars: up to two initials (Turkish upper case) and a stable palette colour', () => {
    expect(initials('ayşe yılmaz')).toBe('AY');
    expect(initials('irem')).toBe('İ');
    expect(initials('  ')).toBe('?');
    expect(initials('sahip@x.test')).toBe('S');
    expect(avatarColor(AYSE)).toBe(avatarColor(AYSE));
    expect(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']).toContain(avatarColor(IREM));
  });
});
