// A page room refused this tab's editor as older than the room's schema (close 4426, P6-R77): the
// tab reloads to get the current bundle (the desktop app loads the same bundle from the server, so a
// reload fixes it there too). At most once a minute per tab, remembered across the reload in
// sessionStorage: a bundle the server keeps refusing (a stale cache, a minimum set above the deployed
// client) shows the notice and its Reload button instead of looping. Without storage it never reloads
// by itself, since it could not tell a loop.

export const RELOAD_EVERY_MS = 60_000;
const KEY = 'ern.update-reload-at';

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Reloads unless this tab reloaded for an update less than a minute ago (or the clock went back); true when it reloads. */
export function reloadForUpdate(deps: { storage?: Storage | null; now?: number; reload?: () => void } = {}): boolean {
  const storage = deps.storage === undefined ? sessionStore() : deps.storage;
  const now = deps.now ?? Date.now();
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(KEY) ?? NaN);
    if (Number.isFinite(last) && (now < last || now - last < RELOAD_EVERY_MS)) return false;
    storage.setItem(KEY, String(now));
  } catch {
    return false;
  }
  (deps.reload ?? (() => location.reload()))();
  return true;
}
