import { useId, useMemo, useRef } from 'react';
import { api, type Prefs, type User } from '../api';
import { errorText, LOCALES, messages, setLocale, useLocale, useT, type Locale } from '../i18n';
import { updateMe } from '../me';
import { setTheme, useThemeChoice, type ThemeChoice } from '../theme';
import { toast } from '../ui/toast';
import { browserTimeZone, timeZoneLabel, timeZoneOptions } from './settings-model';
import { SettingRow, SettingsHeading } from './SettingsParts';

// Tercihler: theme (light / dark / system), language (Turkish / English),
// week starts on Monday, time zone (automatic = the browser's, or a chosen
// IANA zone). Stored in users.prefs on the server (account-wide); the theme
// and the language also keep a local copy for the first paint. A change shows
// at once and is saved in the background.

export function Preferences({ user }: { user: User }) {
  const m = useT();
  const theme = useThemeChoice();
  const locale = useLocale();
  const prefs = user.prefs ?? {};
  const ids = { theme: useId(), lang: useId(), week: useId(), auto: useId(), tz: useId() };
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
    // The saved language before this change; none saved means the browser's (no local copy).
    const langBefore = before.lang ?? null;
    updateMe({ prefs: apply(before, patch) });
    try {
      await api.patchUser(user.id, { prefs: patch });
      toast(messages().settings.saved); // read now: a language change re-rendered with new texts
    } catch (e) {
      updateMe({ prefs: apply(latest.current, undo) });
      if ('theme' in patch) setTheme(themeBefore);
      if ('lang' in patch) setLocale(langBefore);
      toast(errorText(e)); // after the rollback: in the restored language
    }
  };

  return (
    <div className="settings-page" data-testid="settings-preferences">
      <SettingsHeading>{m.settings.appearance}</SettingsHeading>
      <SettingRow label={m.settings.theme} hint={m.settings.themeHint} htmlFor={ids.theme}>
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
              {m.settings.themes[t]}
            </option>
          ))}
        </select>
      </SettingRow>

      <SettingsHeading>{m.settings.languageTime}</SettingsHeading>
      <SettingRow label={m.settings.language} hint={m.settings.languageHint} htmlFor={ids.lang}>
        <select
          id={ids.lang}
          className="settings-select"
          value={locale}
          onChange={(e) => {
            const v = e.target.value as Locale;
            setLocale(v);
            void save({ lang: v });
          }}
        >
          {LOCALES.map((l) => (
            <option key={l} value={l} lang={l}>
              {m.settings.languages[l]}
            </option>
          ))}
        </select>
      </SettingRow>
      <SettingRow label={m.settings.weekStart} hint={m.settings.weekStartHint} htmlFor={ids.week}>
        <Switch id={ids.week} checked={weekMonday} onChange={(on) => void save({ week_start: on ? 'monday' : 'sunday' })} />
      </SettingRow>
      <SettingRow label={m.settings.autoTimeZone} hint={m.settings.autoTimeZoneHint(detected)} htmlFor={ids.auto}>
        <Switch id={ids.auto} checked={auto} onChange={(on) => void save({ time_zone: on ? null : detected })} />
      </SettingRow>
      <SettingRow label={m.settings.timeZone} hint={m.settings.timeZoneHint} htmlFor={ids.tz}>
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
