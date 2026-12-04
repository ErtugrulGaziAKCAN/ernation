import { describe, expect, it } from 'vitest';
import { canToggleDisabled, filterPeople, passwordProblem, roleChoices, settingsTabAllowed, splitPeople, timeZoneOptions, workspaceLabel } from '../src/settings/settings-model';

const p = (id: string, name: string, role: 'owner' | 'membership_admin' | 'member' | 'guest', disabled = false) => ({
  id, name, email: `${id}@x.test`, role, disabled, pages: [],
});

describe('settings-model', () => {
  it('roleChoices: the owner sets any role; a membership admin only member and guest, and nothing on owners or admins; others nothing', () => {
    expect(roleChoices('owner', 'member')).toEqual(['owner', 'membership_admin', 'member', 'guest']);
    expect(roleChoices('membership_admin', 'member')).toEqual(['member', 'guest']);
    expect(roleChoices('membership_admin', 'guest')).toEqual(['member', 'guest']);
    expect(roleChoices('membership_admin', 'owner')).toEqual([]);
    expect(roleChoices('membership_admin', 'membership_admin')).toEqual([]);
    expect(roleChoices('member', 'guest')).toEqual([]);
    expect(roleChoices('guest', 'member')).toEqual([]);
  });

  it('canToggleDisabled: admins on others; a membership admin never on an owner; nobody on themselves', () => {
    expect(canToggleDisabled('owner', 'a', p('b', 'B', 'owner'))).toBe(true);
    expect(canToggleDisabled('owner', 'a', p('a', 'A', 'owner'))).toBe(false);
    expect(canToggleDisabled('membership_admin', 'a', p('b', 'B', 'owner'))).toBe(false);
    expect(canToggleDisabled('membership_admin', 'a', p('b', 'B', 'membership_admin'))).toBe(true);
    expect(canToggleDisabled('member', 'a', p('b', 'B', 'guest'))).toBe(false);
  });

  it('splitPeople puts guests apart, active before disabled, then by name (Turkish order)', () => {
    const { members, guests } = splitPeople([p('1', 'Zeynep', 'member'), p('2', 'Çağla', 'owner'), p('3', 'Ali', 'member', true), p('4', 'Misafir', 'guest'), p('5', 'Ceren', 'membership_admin')]);
    expect(members.map((m) => m.name)).toEqual(['Ceren', 'Çağla', 'Zeynep', 'Ali']);
    expect(guests.map((m) => m.name)).toEqual(['Misafir']);
  });

  it('filterPeople matches name (Turkish case folding) or email', () => {
    const list = [p('ilker', 'İlker Işık', 'member'), p('bob', 'Bob', 'member')];
    expect(filterPeople(list, 'ilker').map((x) => x.id)).toEqual(['ilker']);
    expect(filterPeople(list, 'IŞIK').map((x) => x.id)).toEqual(['ilker']);
    expect(filterPeople(list, 'BOB@X').map((x) => x.id)).toEqual(['bob']);
    expect(filterPeople(list, '  ')).toHaveLength(2);
  });

  it('passwordProblem: at least 8 characters, the two copies equal, different from the current one', () => {
    expect(passwordProblem('kısa', 'kısa', 'eski-sifre')).toBe('tooShort');
    expect(passwordProblem('uzun-sifre-1', 'uzun-sifre-2', 'eski-sifre')).toBe('mismatch');
    expect(passwordProblem('eski-sifre', 'eski-sifre', 'eski-sifre')).toBe('same');
    expect(passwordProblem('yeni-sifre', 'yeni-sifre', 'eski-sifre')).toBeNull();
    expect(passwordProblem('yeni-sifre', 'yeni-sifre', null)).toBeNull();
  });

  it('timeZoneOptions lists IANA zones with the current one first-class and keeps an unknown saved one', () => {
    const zones = timeZoneOptions('Europe/Istanbul');
    expect(zones).toContain('Europe/Istanbul');
    expect(zones).toContain('UTC');
    expect(new Set(zones).size).toBe(zones.length);
    expect(timeZoneOptions('Antarctica/Troll')).toContain('Antarctica/Troll');
  });

  it('workspaceLabel falls back to the app name when the workspace has none', () => {
    expect(workspaceLabel(null)).toBe('ErNation');
    expect(workspaceLabel('  ')).toBe('ErNation');
    expect(workspaceLabel('Ekip Alanı')).toBe('Ekip Alanı');
  });
});

describe('settings sections by role', () => {
  it('Genel and Notion’dan taşıma are the owner’s; Kişiler and Teamspace’ler every non-guest’s (Plan 8 Task 1)', () => {
    expect(settingsTabAllowed('import', 'owner')).toBe(true);
    // Yedekler (Plan 9 Task 3) is the owner's too: a member who opens it by name gets Hesabım.
    expect(settingsTabAllowed('backups', 'owner')).toBe(true);
    for (const role of ['membership_admin', 'member', 'guest'] as const) {
      expect(settingsTabAllowed('import', role)).toBe(false);
      expect(settingsTabAllowed('backups', role)).toBe(false);
      expect(settingsTabAllowed('workspace', role)).toBe(false);
      expect(settingsTabAllowed('account', role)).toBe(true);
    }
    expect(settingsTabAllowed('people', 'member')).toBe(true);
    expect(settingsTabAllowed('people', 'guest')).toBe(false);
  });
});
