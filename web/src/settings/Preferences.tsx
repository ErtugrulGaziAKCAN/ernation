import { useId, useMemo, useRef } from 'react';
import { api, type Prefs, type User } from '../api';
import { tr } from '../i18n/tr';
import { updateMe } from '../me';
import { setTheme, useThemeChoice, type ThemeChoice } from '../theme';
import { toast } from '../ui/toast';
import { browserTimeZone, timeZoneLabel, timeZoneOptions } from './settings-model';
import { SettingRow, SettingsHeading } from './SettingsParts';

// Tercihler: theme (light / dark / system), week starts on Monday, time zone
// (automatic = the browser's, or a chosen IANA zone). Stored in users.prefs
// on the server (account-wide); the theme also keeps its local copy for the
// first paint. A change shows at once and is saved in the background.

export function Preferences({ user }: { user: User }) {
  const theme = useThemeChoice();
  const prefs = user.prefs ?? {};
  const ids = { theme: useId(), week: useId(), auto: useId(), tz: useId() };
  const detected = browserTimeZone();
  const zones = useMemo(() => timeZoneOptions(prefs.time_zone ?? detected), [prefs.time_zone, detected]);
  const weekMonday = (prefs.week_start ?? 'monday') === 'monday';
  const auto = !prefs.time_zone;

  // The latest prefs (App's state), so a late failure rolls back onto what is current now, not a stale snapshot.
  const latest = useRef(prefs);
  latest.current = prefs;
  const apply = (base: Prefs, patch: Partial<Record<keyof Prefs, string | null>>): Prefs => {
    const next: Prefs = { ...base };
    for (const [k, v] of Object.entries(patch) as [keyof Prefs, string | null | undefined][]) {
      if (v === null || v === undefined) delete next[k];
      else (next as Record<string, string>)[k] = v;
    }
    return next;
  };

  const save = async (patch: { [K in keyof Prefs]: Prefs[K] | null }) => {
    const before = latest.current;
    // What to put back for exactly these keys if the server refuses.
    const undo = Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof Prefs] ?? null])) as Partial<Record<keyof Prefs, string | null>>;
    const themeBefore = theme;
    updateMe({ prefs: apply(before, patch) });
    try {
      await api.patchUser(user.id, { prefs: patch });
      toast(tr.settings.saved);
    } catch (e) {
      updateMe({ prefs: apply(latest.current, undo) });
      if ('theme' in patch) setTheme(themeBefore);
      toast((e as Error).message);
    }
  };

  return (
    <div className="settings-page" data-testid="settings-preferences">
      <SettingsHeading>{tr.settings.appearance}</SettingsHeading>
      <SettingRow label={tr.settings.theme} hint={tr.settings.themeHint} htmlFor={ids.theme}>
        <select
          id={ids.theme}
          className="settings-select"
          value={theme}
          onChange={(e) => {
            const v = e.target.value as ThemeChoice;
            setTheme(v);
            void save({ theme: v });
          }}
        >
          {(['light', 'dark', 'system'] as const).map((t) => (
            <option key={t} value={t}>
              {tr.settings.themes[t]}
            </option>
          ))}
        </select>
      </SettingRow>

      <SettingsHeading>{tr.settings.dateTime}</SettingsHeading>
      <SettingRow label={tr.settings.weekStart} hint={tr.settings.weekStartHint} htmlFor={ids.week}>
        <Switch id={ids.week} checked={weekMonday} onChange={(on) => void save({ week_start: on ? 'monday' : 'sunday' })} />
      </SettingRow>
      <SettingRow label={tr.settings.autoTimeZone} hint={tr.settings.autoTimeZoneHint(detected)} htmlFor={ids.auto}>
        <Switch id={ids.auto} checked={auto} onChange={(on) => void save({ time_zone: on ? null : detected })} />
      </SettingRow>
      <SettingRow label={tr.settings.timeZone} hint={tr.settings.timeZoneHint} htmlFor={ids.tz}>
        <select id={ids.tz} className="settings-select wide" value={prefs.time_zone ?? detected} disabled={auto} onChange={(e) => void save({ time_zone: e.target.value })}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {timeZoneLabel(z)}
            </option>
          ))}
        </select>
      </SettingRow>
    </div>
  );
}

/** Notion's toggle: a checkbox styled as a switch (role=switch). */
function Switch({ id, checked, onChange }: { id: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <input
      id={id}
      type="checkbox"
      role="switch"
      className="settings-switch"
      checked={checked}
      aria-checked={checked}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}
