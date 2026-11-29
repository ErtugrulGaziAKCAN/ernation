import { useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n';

// The desktop app's update bar. The shell (desktop/src/main.js) downloads and
// verifies a new version in the background and pushes its state through
// window.ernationDesktop; once it is ready the bar offers to restart. In a
// browser there is no bridge and the bar renders nothing.

interface UpdateStore {
  get(): ErnationUpdateState | null;
  subscribe(listener: () => void): () => void;
}

const stores = new WeakMap<ErnationDesktop, UpdateStore>();

/**
 * The bridge's update state as a store. It listens from its first use (the
 * bridge replays the latest state at once), so nothing pushed before the bar
 * mounts is lost; one store per bridge.
 */
export function updateStore(bridge: ErnationDesktop): UpdateStore {
  const known = stores.get(bridge);
  if (known) return known;
  let state: ErnationUpdateState | null = null;
  const listeners = new Set<() => void>();
  bridge.onUpdate((next) => {
    state = next;
    for (const l of listeners) l();
  });
  const store: UpdateStore = {
    get: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
  };
  stores.set(bridge, store);
  return store;
}

const desktopBridge = (): ErnationDesktop | undefined => (typeof window === 'undefined' ? undefined : window.ernationDesktop);

export function DesktopUpdateBar({ bridge = desktopBridge() }: { bridge?: ErnationDesktop }) {
  return bridge ? <UpdateBar bridge={bridge} /> : null;
}

function UpdateBar({ bridge }: { bridge: ErnationDesktop }) {
  const m = useT();
  const store = updateStore(bridge);
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const version = state?.version;
  // A failed check has no version: nothing to say, it is retried within the hour.
  if (!state || !version || !['ready', 'installing', 'error'].includes(state.status)) return null;
  const key = `${state.status}:${version}`;
  if (dismissed === key) return null;
  const failed = state.status === 'error';
  const installing = state.status === 'installing';
  return (
    <div className="desktop-update" role="status" data-testid="desktop-update">
      <span className="desktop-update-text">{failed ? m.desktopUpdate.failed(version) : m.desktopUpdate.ready(version)}</span>
      {!failed && (
        <button type="button" className="primary-button" disabled={installing} onClick={() => void bridge.installUpdate()}>
          {installing ? m.desktopUpdate.installing : m.desktopUpdate.restart}
        </button>
      )}
      {!installing && (
        <button type="button" className="secondary-button" onClick={() => setDismissed(key)}>
          {m.desktopUpdate.later}
        </button>
      )}
    </div>
  );
}
