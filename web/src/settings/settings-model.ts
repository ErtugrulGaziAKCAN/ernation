import type { ManagedPerson, Role } from '../api';
import type { SettingsTab } from './settings-ui';

// Pure rules of the settings window (unit tested): which roles a caller may
// set, who may be disabled, how the people lists are split and filtered, the
// new-password checks and the time zone list. The server enforces the same
// role rules (PATCH /api/users/:id); these only decide what the UI offers.

export const ROLES: Role[] = ['owner', 'membership_admin', 'member', 'guest'];

/** Roles the caller can give to someone whose role is `target` (empty: read-only). */
export function roleChoices(me: Role, target: Role): Role[] {
  if (me === 'owner') return ROLES;
  if (me === 'membership_admin' && (target === 'member' || target === 'guest')) return ['member', 'guest'];
  return [];
}

export const isPeopleAdmin = (role: Role) => role === 'owner' || role === 'membership_admin';

/**
 * Whether `role` may open settings section `tab`: Genel, Notion'dan taşıma (Plan 8 Task 1) and
 * Yedekler (Plan 9 Task 3) are the owner's, Kişiler and Teamspace'ler every non-guest's, the account
 * sections everyone's.
 */
export function settingsTabAllowed(tab: SettingsTab, role: Role): boolean {
  if (tab === 'workspace' || tab === 'import' || tab === 'backups') return role === 'owner';
  if (tab === 'people' || tab === 'teamspaces') return role !== 'guest';
  return true;
}

/** Whether the caller may turn `target` off or back on. */
export function canToggleDisabled(me: Role, meId: string, target: Pick<ManagedPerson, 'id' | 'role'>): boolean {
  if (target.id === meId || !isPeopleAdmin(me)) return false;
  return me === 'owner' || target.role !== 'owner';
}

const collator = new Intl.Collator('tr');
const fold = (s: string) => s.toLocaleLowerCase('tr');

/** Members (every non-guest) and guests, each active first, then by name. */
export function splitPeople<T extends Pick<ManagedPerson, 'name' | 'role' | 'disabled'>>(list: T[]): { members: T[]; guests: T[] } {
  const sorted = [...list].sort((a, b) => Number(a.disabled) - Number(b.disabled) || collator.compare(a.name, b.name));
  return { members: sorted.filter((p) => p.role !== 'guest'), guests: sorted.filter((p) => p.role === 'guest') };
}

/** People whose name (Turkish case folding) or email contains the query. */
export function filterPeople<T extends Pick<ManagedPerson, 'name' | 'email'>>(list: T[], query: string): T[] {
  const q = query.trim();
  if (!q) return list;
  return list.filter((p) => fold(p.name).includes(fold(q)) || p.email.toLowerCase().includes(q.toLowerCase()));
}

export const MIN_PASSWORD = 8;

/** What is wrong with a new password (null: fine); `current` is null when none is set yet. */
export function passwordProblem(next: string, confirm: string, current: string | null): 'tooShort' | 'mismatch' | 'same' | null {
  if (next.length < MIN_PASSWORD) return 'tooShort';
  if (next !== confirm) return 'mismatch';
  if (current !== null && next === current) return 'same';
  return null;
}

/** The browser's own time zone (the automatic choice). */
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** IANA zones for the picker: the runtime's list plus UTC and `keep` (a saved or detected zone). */
export function timeZoneOptions(keep: string | null): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const list = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : [];
  const all = new Set(['UTC', ...list]);
  if (keep) all.add(keep);
  return [...all].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a.localeCompare(b)));
}

/** "Europe/Istanbul" → "(GMT+03:00) Europe/Istanbul". */
export function timeZoneLabel(tz: string, at = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName');
    const off = part?.value === 'GMT' ? 'GMT+00:00' : part?.value;
    return off ? `(${off}) ${tz.replace(/_/g, ' ')}` : tz;
  } catch {
    return tz;
  }
}

/** The workspace's shown name: its own, else the app's. */
export const workspaceLabel = (name: string | null | undefined) => name?.trim() || 'ErNation';
