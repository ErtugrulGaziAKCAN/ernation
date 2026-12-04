import { fillParams } from '@ernation/shared';
import { useEffect, useState } from 'react';
import { api, type BackupStatus } from '../api';
import { errorText, useLocale, useT, type Locale } from '../i18n';
import { SettingRow, SettingsHeading } from './SettingsParts';
import { formatBytes } from './WorkspaceGeneral';

// Ayarlar › Çalışma alanı › Yedekler (Plan 9 Task 3; the owner only, spec §6): what the nightly
// encrypted backup reported (GET /api/backup/status): the last good night with its size and file
// count, the last failure's code, the last restore drill; before the backup tool has reported once,
// where its setup steps are. D1 Time Travel's window and the rewind runbook are always shown. The
// backups themselves live in a private repository; nothing here reads or restores them.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago `at` was, in one unit ("37 saat", "3 days"): minutes under an hour, hours under two days, else days. */
export function elapsed(at: number, now: number, locale: Locale): string {
  const d = Math.max(0, now - at);
  const [n, unit] = d < HOUR ? [Math.max(1, Math.floor(d / MINUTE)), 'minute'] : d < 2 * DAY ? [Math.floor(d / HOUR), 'hour'] : [Math.floor(d / DAY), 'day'];
  return new Intl.NumberFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { style: 'unit', unit, unitDisplay: 'long' }).format(n);
}

export function BackupsPanel() {
  const m = useT();
  const t = m.settings.backups;
  const locale = useLocale();
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.backupStatus().then(
      (s) => live && setStatus(s),
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  const now = Date.now();
  const tag = locale === 'tr' ? 'tr-TR' : 'en-US';
  const ago = (at: number) => elapsed(at, now, locale);
  const ok = status?.last_ok ?? null;
  const failure = status?.last_failure ?? null;
  const drill = status?.last_drill ?? null;
  // A failure after the last good night is the backup's state now; an older one is history.
  const failing = failure !== null && (ok === null || failure.at > ok.at);

  return (
    <div className="settings-page" data-testid="settings-backups">
      <SettingsHeading>{m.settings.tabs.backups}</SettingsHeading>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {status?.restoring && (
        <p className="settings-backups-state" role="status" data-testid="backups-restoring">
          {t.restoring}
        </p>
      )}
      {status && !status.configured && (
        <p className="settings-backups-state" data-testid="backups-not-set-up">
          {t.notSetUp}
        </p>
      )}
      {status?.configured && (
        <div className="settings-backups" data-testid="backups-status">
          <SettingRow
            label={t.lastNightly}
            hint={
              failure && (
                <span className={failing ? 'settings-backups-failing' : undefined} data-testid="backups-last-failure">
                  {fillParams(t.lastFailure, { code: failure.code ?? '—' })}
                </span>
              )
            }
          >
            <span className="settings-backups-value" data-testid="backups-last-ok">
              {ok
                ? t.lastNightlyValue(ago(ok.at), formatBytes(ok.bytes ?? 0, tag), ok.files ?? 0, (ok.files ?? 0).toLocaleString(tag))
                : t.none}
            </span>
          </SettingRow>
          <SettingRow label={t.lastDrill}>
            <span className="settings-backups-value" data-testid="backups-last-drill">
              {drill ? fillParams(drill.ok ? t.lastDrillValue : t.lastDrillFailed, { when: ago(drill.at) }) : t.none}
            </span>
          </SettingRow>
        </div>
      )}
      {status && (
        <p className="settings-row-hint" data-testid="backups-time-travel">
          {t.timeTravel(status.time_travel_days)}
        </p>
      )}
    </div>
  );
}
