import { fillParams } from '@ernation/shared';
import { Copy } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ImportKey, type ImportStatus } from '../api';
import { holdStaleReloads } from '../editor/room-epoch';
import { runUntilDone } from './owner-loop';
import { ConfirmDialog } from '../database/ConfirmDialog';
import { errorText, formatDate, useT } from '../i18n';
import { toast } from '../ui/toast';
import { CopyField } from './CopyField';
import { SettingRow, SettingsHeading } from './SettingsParts';

// Ayarlar › Çalışma alanı › Notion'dan taşıma (Plan 8 Task 1; the owner only, spec §11): start the
// one import run (its key shown once, with the Keychain command the migration tool reads it with),
// what it has moved so far, a new key (the older ones stop working), and the end of the move, after
// which the pages that came from Notion are editable and the import never opens again. After the end,
// the close answer (Plan 8 Task 12): the relation ids the close dropped, kept on the run, copied as the
// JSON `migrate close-report --answer <file>` reads.

const KEYCHAIN = 'security add-generic-password -s ernation-migrate-import -a ernation -w';
const KINDS = ['users', 'teamspaces', 'pages', 'databases', 'rows', 'threads', 'files'] as const;

const megabytes = (n: number) => `${(n / 1_048_576).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`;

export function ImportPanel() {
  const m = useT();
  const t = m.settings.importer;
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<ImportKey | null>(null);
  const [confirm, setConfirm] = useState<'start' | 'finish' | 'discard' | 'reset' | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await api.importStatus());
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = status?.run ?? null;
  const newKey = async () => {
    if (!run || busy) return;
    setBusy(true);
    try {
      setFresh(await api.newImportKey(run.id));
      toast(t.newKeyDone);
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // The items the run brought (what a discard deletes for good).
  const items = status ? status.counts.pages + status.counts.databases + status.counts.rows : 0;
  /** Calls `step` until done or paused, showing its progress; stuck calls stop it (owner-loop.ts). */
  const loop = <T extends { done: boolean; paused?: boolean }>(step: () => Promise<T>, label: (r: T) => string, moved: (r: T) => boolean): Promise<T> =>
    runUntilDone({ step, progress: (r) => setProgress(label(r)), moved, stuck: t.noProgress });
  // This tab's own open rooms close with 4410 too when the owner resets the rooms, and that close can
  // arrive after the reset's last answer: from the confirm until this panel closes, a stale page here
  // reopens in place instead of reloading the tab (which would end the loop and lose its result).
  const staleHold = useRef<(() => void) | null>(null);
  useEffect(() => () => staleHold.current?.(), []);
  const [maintenance, setMaintenanceOn] = useState<boolean | null>(null);
  // Read whenever the panel opens (a D1 restore clears the flag, so it is never assumed).
  const loaded = status !== null;
  useEffect(() => {
    if (loaded) void api.maintenance().then((r) => setMaintenanceOn(r.on), () => setMaintenanceOn(null));
  }, [loaded]);

  // The close answer as close-report reads it (`relations_dropped`); a close that dropped nothing kept no report.
  const answer =
    run?.state === 'closed' && status
      ? JSON.stringify({ run: { id: run.id, state: run.state, closed_at: run.closed_at ?? null }, relations_dropped: status.relations_dropped ?? { count: 0, items: [] } }, null, 2)
      : null;
  const copyAnswer = async () => {
    if (answer === null) return;
    try {
      await navigator.clipboard.writeText(answer);
      setManualCopy(false);
      toast(t.answerCopied);
    } catch {
      setManualCopy(true);
      toast(t.answerCopyFailed);
    }
  };

  return (
    <div className="settings-page" data-testid="settings-import">
      <SettingsHeading>{m.settings.tabs.import}</SettingsHeading>
      <p className="settings-row-hint">{t.hint}</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="settings-import-state" data-testid="import-state">
          {run === null
            ? t.none
            : run.state === 'open'
              ? t.open
              : run.state === 'closing'
                ? t.closing
                : run.state === 'discarding'
                  ? t.discarding
                  : run.state === 'discarded'
                    ? t.discarded
                    : t.closed}
        </p>
      )}
      {progress && (
        <p className="settings-row-hint" role="status" data-testid="import-progress">
          {progress}
        </p>
      )}
      {status && (run === null || run.state === 'discarded') && (
        <div className="settings-import-actions">
          <button type="button" className="primary-button small" onClick={() => setConfirm('start')}>
            {t.start}
          </button>
        </div>
      )}
      {fresh && (
        <>
          <CopyField
            label={t.key}
            value={fresh.key}
            copyLabel={t.copyKey}
            copied={t.keyCopied}
            note={fillParams(t.keyOnce, { date: formatDate(fresh.key_expires_at, { dateStyle: 'medium' }) })}
            testId="import-key"
          />
          <p className="settings-row-hint">
            {t.keyHint.split('{command}')[0]}
            <code className="settings-import-command">{KEYCHAIN}</code>
            {t.keyHint.split('{command}')[1]}
          </p>
        </>
      )}
      {status && run !== null && (
        <>
          <SettingsHeading>{t.counts}</SettingsHeading>
          <div className="settings-import-counts" data-testid="import-counts">
            {KINDS.map((k) => (
              <SettingRow key={k} label={t.kinds[k]}>
                <span className="settings-import-value">{status.counts[k].toLocaleString()}</span>
              </SettingRow>
            ))}
            <SettingRow label={t.bytes}>
              <span className="settings-import-value">{megabytes(status.files_bytes)}</span>
            </SettingRow>
            {run.state === 'open' && (
              <SettingRow label={t.locked}>
                <span className="settings-import-value">{status.locked_pages.toLocaleString()}</span>
              </SettingRow>
            )}
          </div>
        </>
      )}
      {answer !== null && (
        <div className="settings-import-answer" data-testid="import-close-answer">
          <SettingsHeading>{t.closeAnswer}</SettingsHeading>
          <p className="settings-row-hint">{fillParams(t.closeAnswerHint, { count: (status?.relations_dropped?.count ?? 0).toLocaleString() })}</p>
          <div className="settings-import-actions">
            <button type="button" className="secondary-button small" onClick={() => void copyAnswer()}>
              <Copy size={14} />
              {t.copyAnswer}
            </button>
          </div>
          {manualCopy && <textarea className="text-input settings-import-json" readOnly value={answer} aria-label={t.closeAnswer} onFocus={(e) => e.currentTarget.select()} />}
        </div>
      )}
      {(run?.state === 'open' || run?.state === 'closing' || run?.state === 'discarding') && (
        <div className="settings-import-actions">
          {run.state === 'open' && (
            <button type="button" className="secondary-button small" disabled={busy} onClick={() => void newKey()}>
              {t.newKey}
            </button>
          )}
          {run.state !== 'discarding' && (
            <button type="button" className="primary-button small" disabled={busy} onClick={() => setConfirm('finish')}>
              {t.finish}
            </button>
          )}
          {run.state !== 'closing' && (
            <button type="button" className="secondary-button small danger" disabled={busy} onClick={() => setConfirm('discard')}>
              {t.discard}
            </button>
          )}
        </div>
      )}
      {/* Shown with no run too: a restore to a bookmark before the load day leaves none (TASIMA §7.2). */}
      {status && (
        <div className="settings-import-answer" data-testid="import-maintenance">
          <SettingsHeading>{t.maintenance}</SettingsHeading>
          <p className="settings-row-hint">{t.maintenanceHint}</p>
          <p className="settings-import-state" data-testid="maintenance-state">
            {maintenance ? t.maintenanceOn : t.maintenanceOff}
          </p>
          <div className="settings-import-actions">
            <button
              type="button"
              className={`secondary-button small${maintenance ? '' : ' danger'}`}
              disabled={busy || maintenance === null}
              onClick={() => {
                setBusy(true);
                void api
                  .setMaintenance(!maintenance)
                  .then((r) => setMaintenanceOn(r.on), (e: unknown) => toast(errorText(e)))
                  .finally(() => setBusy(false));
              }}
            >
              {maintenance ? t.maintenanceEnd : t.maintenanceStart}
            </button>
            <button type="button" className="secondary-button small" disabled={busy || !maintenance} onClick={() => setConfirm('reset')}>
              {t.resetRooms}
            </button>
            <button
              type="button"
              className="secondary-button small"
              disabled={busy || !maintenance}
              onClick={() => {
                setBusy(true);
                let deleted = 0;
                void loop(
                  async () => {
                    const r = await api.reconcileFiles();
                    deleted += r.deleted;
                    return r;
                  },
                  () => fillParams(t.reconcileProgress, { count: deleted.toLocaleString() }),
                  (r) => r.scanned > 0,
                )
                  .then(() => toast(fillParams(t.reconcileDone, { count: deleted.toLocaleString() })), (e: unknown) => toast(errorText(e)))
                  .finally(() => {
                    setProgress(null);
                    setBusy(false);
                  });
              }}
            >
              {t.reconcile}
            </button>
          </div>
          {/* The reset and the reconcile run only under maintenance (P8-R105): the buttons say why they wait. */}
          {maintenance === false && (
            <p className="settings-row-hint" data-testid="maintenance-needed">
              {t.maintenanceNeeded}
            </p>
          )}
          <p className="settings-row-hint">{t.resetRoomsHint}</p>
          <p className="settings-row-hint" data-testid="import-backups-hint">
            {t.backupsHint}
          </p>
        </div>
      )}
      {confirm === 'discard' && run && (
        <ConfirmDialog
          label={t.discard}
          text={fillParams(t.discardConfirm, { count: items.toLocaleString() })}
          action={t.discard}
          danger
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            setBusy(true);
            try {
              const r = await loop(
                () => api.discardImport(run.id),
                (r) => fillParams(t.discardProgress, { pages: r.pages_left.toLocaleString(), rooms: `${r.rooms_left.toLocaleString()}${r.rooms_more ? '+' : ''}` }),
                (r) => r.deleted + r.drained > 0,
              );
              setFresh(null);
              setConfirm(null);
              setProgress(null);
              // The day's D1 budget for it is spent (P8-R105): it goes on where it stopped tomorrow.
              if (r.paused) toast(fillParams(t.discardPaused, { time: formatDate(r.resume_at ?? Date.now(), { dateStyle: 'medium', timeStyle: 'short' }) }));
              else toast(t.discardDone);
            } finally {
              setBusy(false);
              await load();
            }
          }}
        />
      )}
      {confirm === 'reset' && (
        <ConfirmDialog
          label={t.resetRooms}
          text={t.resetRoomsConfirm}
          action={t.resetRooms}
          danger
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            setBusy(true);
            let count = 0;
            staleHold.current ??= holdStaleReloads();
            try {
              await loop(
                async () => {
                  const r = await api.resetRooms();
                  count += r.reset;
                  return r;
                },
                () => fillParams(t.resetRoomsProgress, { count: count.toLocaleString() }),
                (r) => r.reset > 0,
              );
              setConfirm(null);
              setProgress(null);
              toast(fillParams(t.resetRoomsDone, { count: count.toLocaleString() }));
            } finally {
              setBusy(false);
            }
          }}
        />
      )}
      {confirm === 'start' && (
        <ConfirmDialog
          label={t.start}
          text={t.startConfirm}
          action={t.start}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const opened = await api.openImport();
            setFresh({ key: opened.key, key_expires_at: opened.key_expires_at });
            setConfirm(null);
            await load();
          }}
        />
      )}
      {confirm === 'finish' && run && (
        <ConfirmDialog
          label={t.finish}
          text={t.finishConfirm}
          action={t.finish}
          danger
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              await api.closeImport(run.id);
            } catch (e) {
              // A step that failed leaves the run closing: the panel says so, and finishing again completes it.
              await load();
              throw e;
            }
            setFresh(null);
            setConfirm(null);
            toast(t.finished);
            await load();
          }}
        />
      )}
    </div>
  );
}
