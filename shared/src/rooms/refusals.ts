// The editor's reconnects after a refused threads write (close 4400; P6-R78, P6-R79 B). A room that
// refuses a document's threads items (a device copy holding items a reset room lacks, finding 3)
// refuses every attempt, and the y-partyserver provider reconnects 100 ms after any socket that
// opened. So the attempts after a 4400 wait 1 s, doubling to 30 s. The room answers the client's
// sync step 1 before it reads the client's step 2 and refuses it, so a sync proves nothing: the
// backoff ends only once the room accepted a write from this client (`accepted`, the room's state
// vector covers this document's edits) or the socket stayed open REFUSAL_STABLE_MS with no 4400.
// Shared so the worker tests run it against a real room with the real provider.

export const REFUSED_FIRST_MS = 1000;
export const REFUSED_MAX_MS = 30_000;
/** How long a socket must stay open without a 4400 for the backoff to end. */
export const REFUSAL_STABLE_MS = 10_000;

/** The wait before the next attempt after the `n`-th refusal in a row: 1 s, doubling, at most 30 s. */
export const refusedDelay = (n: number): number => Math.min(REFUSED_FIRST_MS * 2 ** Math.min(Math.max(n - 1, 0), 20), REFUSED_MAX_MS);

type Handler = (...args: never[]) => void;
/** The provider fields `holdAfterRefusals` reads and wraps (y-partyserver's WebsocketProvider). */
export type RefusalProvider = {
  on(name: string, f: Handler): void;
  off(name: string, f: Handler): void;
  shouldConnect: boolean;
  ws: unknown;
  _reconnectWS(): unknown;
};
/** The timers it uses: `reconnect` holds back an attempt, `stable` ends the backoff (tests run them apart). */
export type RefusalTimers = { set(fn: () => void, ms: number, kind: 'reconnect' | 'stable'): unknown; clear(handle: unknown): void };

const realTimers: RefusalTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Wraps the provider's own reconnect (`_reconnectWS`, which its close handler calls ~100 ms after a
 * close): after a 4400 the attempt waits refusedDelay(refusals in a row). `held`: an attempt is
 * waiting; `accepted`: the room took this client's edits (the backoff ends); `stop` gives the
 * provider its reconnect back and drops a waiting attempt.
 */
export function holdAfterRefusals(provider: RefusalProvider, timers: RefusalTimers = realTimers): { held(): boolean; accepted(): void; stop(): void } {
  const own = Object.hasOwn(provider, '_reconnectWS') ? provider._reconnectWS : null;
  const reconnect = provider._reconnectWS.bind(provider);
  let refusals = 0;
  let wait = 0;
  let waiting: unknown = null;
  let stable: unknown = null;
  const clearStable = () => {
    if (stable !== null) timers.clear(stable);
    stable = null;
  };
  const end = () => {
    refusals = 0;
    clearStable();
  };
  const onClose = (e: { code?: number } | null) => {
    clearStable();
    if (e?.code !== 4400) return;
    refusals++;
    wait = refusedDelay(refusals);
  };
  const onStatus = (e: { status?: string } | null) => {
    if (e?.status !== 'connected' || refusals === 0) return;
    clearStable();
    stable = timers.set(() => {
      stable = null;
      refusals = 0;
    }, REFUSAL_STABLE_MS, 'stable');
  };
  provider._reconnectWS = () => {
    if (wait <= 0) return reconnect();
    const ms = wait;
    wait = 0;
    if (waiting !== null) timers.clear(waiting);
    waiting = timers.set(() => {
      waiting = null;
      if (provider.shouldConnect && provider.ws === null) void reconnect();
    }, ms, 'reconnect');
  };
  provider.on('connection-close', onClose as Handler);
  provider.on('status', onStatus as Handler);
  return {
    held: () => waiting !== null,
    accepted: end,
    stop() {
      if (waiting !== null) timers.clear(waiting);
      waiting = null;
      clearStable();
      provider.off('connection-close', onClose as Handler);
      provider.off('status', onStatus as Handler);
      if (own) provider._reconnectWS = own;
      else delete (provider as { _reconnectWS?: unknown })._reconnectWS;
    },
  };
}
