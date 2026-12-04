// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type BackupStatus, type User } from '../src/api';
import { setLocale } from '../src/i18n';
import { BackupsPanel } from '../src/settings/Backups';
import { SettingsWindow } from '../src/settings/Settings';
import { closeSettings, openSettings } from '../src/settings/settings-ui';

// Ayarlar › Yedekler (Plan 9 Task 3, review round 1 finding 9): the status's numbers, English plurals,
// D1 Time Travel's window from the status (not a fixed 7), and a member who opens the tab by its name.

const HOUR = 3_600_000;
const status = (o: Partial<BackupStatus> = {}): BackupStatus => ({
  configured: true,
  last_ok: { at: Date.now() - 3 * HOUR - 60_000, manifest: 'gece-2026-12-04', bytes: 2_500_000_000, files: 1234 },
  last_failure: null,
  last_drill: { at: Date.now() - 50 * HOUR, ok: true },
  time_travel_days: 7,
  restoring: false,
  ...o,
});

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.replaceChildren();
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => closeSettings());
  vi.restoreAllMocks();
  setLocale('tr');
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
  await act(async () => {});
}
const text = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent;

describe('BackupsPanel', () => {
  it('Turkish: the night with its size and files, the drill, and Time Travel with the status days', async () => {
    setLocale('tr');
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status());
    await render(<BackupsPanel />);
    expect(text('backups-last-ok')).toBe('3 saat önce · 2,5 GB · 1.234 dosya');
    expect(text('backups-last-drill')).toBe('2 gün önce');
    expect(text('backups-time-travel')).toBe('Zaman yolculuğu: son 7 günün herhangi bir dakikasına dönülebilir. Adımlar: docs/YEDEK.md §1');
  });

  it('English: "1 file" and "files", hours and days, and a Time Travel window other than 7', async () => {
    setLocale('en');
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status({ last_ok: { at: Date.now() - HOUR - 60_000, manifest: 'gece-2026-12-04', bytes: 5_000_000, files: 1 }, time_travel_days: 30 }));
    await render(<BackupsPanel />);
    expect(text('backups-last-ok')).toBe('1 hour ago · 5 MB · 1 file');
    expect(text('backups-last-drill')).toBe('2 days ago');
    expect(text('backups-time-travel')).toBe('Time travel: any minute of the last 30 days can be restored. Steps: docs/YEDEK.md §1');
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status({ last_ok: { at: Date.now() - 50 * HOUR, manifest: 'gece-2026-12-04', bytes: 0, files: 2 } }));
    await render(<BackupsPanel />);
    expect(text('backups-last-ok')).toBe('2 days ago · 0 MB · 2 files');
    expect(text('backups-time-travel')).toBe('Time travel: any minute of the last 7 days can be restored. Steps: docs/YEDEK.md §1');
  });

  it('a restore in progress shows the read-only banner, in both languages', async () => {
    setLocale('tr');
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status({ restoring: true }));
    await render(<BackupsPanel />);
    expect(text('backups-restoring')).toBe('Geri yükleme sürüyor; çalışma alanı kapanana kadar salt okunur.');
    act(() => root.unmount());
    setLocale('en');
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render(<BackupsPanel />);
    expect(text('backups-restoring')).toBe('A restore is in progress; the workspace is read-only until it closes.');
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status());
    await render(<BackupsPanel />);
    expect(text('backups-restoring')).toBeUndefined();
  });

  it('not set up: where the steps are', async () => {
    setLocale('tr');
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status({ configured: false, last_ok: null, last_drill: null }));
    await render(<BackupsPanel />);
    expect(text('backups-not-set-up')).toBe('Yedek kurulmadı. Adımlar: docs/KURULUM.md §10');
    expect(document.querySelector('[data-testid="backups-status"]')).toBeNull();
  });
});

describe('the settings window', () => {
  const person = (role: User['role']): User => ({ id: 'u1', email: 'u@x.test', name: 'Kişi', role, avatar: null, prefs: {} }) as unknown as User;

  it('a member who opens Yedekler by its tab name gets Hesabım, and no status is asked for', async () => {
    setLocale('tr');
    const spy = vi.spyOn(api, 'backupStatus').mockResolvedValue(status());
    act(() => openSettings('backups'));
    await render(<SettingsWindow user={person('member')} />);
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).not.toContain('Yedekler');
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Hesabım');
    expect(document.querySelector('[data-testid="settings-backups"]')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('the owner gets Yedekler right after Notion’dan taşıma', async () => {
    setLocale('tr');
    vi.spyOn(api, 'backupStatus').mockResolvedValue(status());
    act(() => openSettings('backups'));
    await render(<SettingsWindow user={person('owner')} />);
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs.slice(-2)).toEqual(["Notion'dan taşıma", 'Yedekler']);
    expect(document.querySelector('[data-testid="settings-backups"]')).not.toBeNull();
  });
});
