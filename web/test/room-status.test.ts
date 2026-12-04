import { EDITOR_SCHEMA_PARAM, EDITOR_SCHEMA_VERSION, holdAfterRefusals, REFUSAL_STABLE_MS, REFUSED_FIRST_MS, REFUSED_MAX_MS, refusedDelay } from '@ernation/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRoomMessage, reconnectNow, ROOM_PARAMS, trackStatus, type ProviderEvents, type RoomStatus } from '../src/editor/room';

// The editor's connection state (spec §14: "WebSocket koparsa editör 'yeniden bağlanıyor'
// gösterir, Yjs yerelde biriktirir ve bağlanınca birleştirir"), from the y-partyserver
// provider's events, with a fake emitter in place of the provider.

function fakeProvider() {
  const handlers = new Map<string, Set<(...args: never[]) => void>>();
  let disconnected = 0;
  const provider: ProviderEvents & { emit(name: string, ...args: unknown[]): void; disconnected(): number } = {
    on(name, f) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(f);
    },
    off(name, f) {
      handlers.get(name)?.delete(f);
    },
    disconnect() {
      disconnected++;
    },
    emit(name, ...args) {
      for (const f of handlers.get(name) ?? []) (f as (...a: unknown[]) => void)(...args);
    },
    disconnected: () => disconnected,
  };
  return provider;
}

describe('room status', () => {
  it('status maps provider events: connecting → synced → reconnecting → synced', () => {
    const p = fakeProvider();
    const { status, ended, stop } = trackStatus(p);
    const seen: RoomStatus[] = [status.get()];
    status.subscribe(() => seen.push(status.get()));
    p.emit('status', { status: 'connecting' });
    p.emit('status', { status: 'connected' });
    p.emit('sync', true);
    // The socket drops: the provider reports the close, the lost sync and "disconnected".
    p.emit('connection-close', { code: 1006 });
    p.emit('sync', false);
    p.emit('status', { status: 'disconnected' });
    // Failed attempts while offline keep it reconnecting (never back to "connecting").
    p.emit('status', { status: 'connecting' });
    p.emit('connection-close', { code: 1006 });
    p.emit('status', { status: 'connecting' });
    p.emit('status', { status: 'connected' });
    p.emit('sync', true);
    expect(seen).toEqual(['connecting', 'synced', 'reconnecting', 'synced']);
    expect(ended.get()).toBeNull();
    expect(p.disconnected()).toBe(0);
    stop();
    p.emit('connection-close', { code: 1006 });
    expect(status.get()).toBe('synced');
  });

  it('a first connection that fails shows reconnecting, not an endless connecting', () => {
    const p = fakeProvider();
    const { status } = trackStatus(p);
    p.emit('status', { status: 'connecting' });
    expect(status.get()).toBe('connecting');
    p.emit('connection-close', { code: 1006 });
    expect(status.get()).toBe('reconnecting');
  });

  it('close code 4403 is final: the provider stops reconnecting and the room says no access', () => {
    const p = fakeProvider();
    const { status, ended } = trackStatus(p);
    p.emit('sync', true);
    p.emit('connection-close', { code: 4403, reason: 'access_revoked' });
    expect(ended.get()).toBe('no_access');
    expect(p.disconnected()).toBe(1);
    // No reconnecting banner over the no-access state.
    p.emit('status', { status: 'disconnected' });
    expect(status.get()).toBe('synced');
  });

  it('close code 4404 (the page was deleted for good) is final too', () => {
    const p = fakeProvider();
    const { ended } = trackStatus(p);
    p.emit('connection-close', { code: 4404 });
    expect(ended.get()).toBe('deleted');
    expect(p.disconnected()).toBe(1);
  });
});

describe('the editor schema version (P6-R77)', () => {
  it('the room URL carries the editor schema version', () => {
    expect(ROOM_PARAMS).toEqual({ [EDITOR_SCHEMA_PARAM]: String(EDITOR_SCHEMA_VERSION) });
    expect(EDITOR_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('close code 4426 (the room needs a newer editor) is final: the provider stops and the room ends with `update`', () => {
    const p = fakeProvider();
    const { status, ended } = trackStatus(p);
    p.emit('connection-close', { code: 4426, reason: 'update' });
    expect(ended.get()).toBe('update');
    expect(p.disconnected()).toBe(1);
    p.emit('status', { status: 'disconnected' });
    expect(status.get()).toBe('connecting');
  });
});

describe('reconnects after a refused threads write (close 4400)', () => {
  afterEach(() => vi.useRealTimers());

  /** A provider whose own reconnect (`_reconnectWS`, called by its close handler) is counted. */
  function holdable() {
    const p = fakeProvider() as ReturnType<typeof fakeProvider> & { shouldConnect: boolean; ws: unknown; _reconnectWS(): unknown; reconnects: number };
    p.shouldConnect = true;
    p.ws = null;
    p.reconnects = 0;
    p._reconnectWS = () => void p.reconnects++;
    return p;
  }
  /**
   * One refused attempt in the room's real order (P6-R79 B): the socket opens, the room answers the
   * client's sync step 1 (the provider is synced), then reads the client's step 2 and closes it with
   * 4400; the provider then calls its own reconnect.
   */
  const refused = (p: ReturnType<typeof holdable>) => {
    p.emit('status', { status: 'connected' });
    p.emit('sync', true);
    p.emit('connection-close', { code: 4400 });
    p.emit('sync', false);
    p.emit('status', { status: 'disconnected' });
    p._reconnectWS();
  };
  /** Runs one refusal and returns how long the next attempt waited. */
  const waitAfter = (p: ReturnType<typeof holdable>) => {
    const before = p.reconnects;
    refused(p);
    let waited = 0;
    while (p.reconnects === before && waited < 120_000) {
      vi.advanceTimersByTime(500);
      waited += 500;
    }
    return waited;
  };

  it('the delay starts at 1 s and doubles up to 30 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(refusedDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(REFUSED_FIRST_MS).toBe(1000);
    expect(REFUSED_MAX_MS).toBe(30_000);
    expect(REFUSAL_STABLE_MS).toBe(10_000);
  });

  it('the room’s sync reply before each 4400 does not end the backoff: it doubles to 30 s', () => {
    vi.useFakeTimers();
    const p = holdable();
    const hold = holdAfterRefusals(p);
    expect([1, 2, 3, 4, 5, 6, 7].map(() => waitAfter(p))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    hold.stop();
  });

  it('the backoff ends once the room accepts a write, or after 10 s open with no 4400', () => {
    vi.useFakeTimers();
    const p = holdable();
    const hold = holdAfterRefusals(p);
    expect([waitAfter(p), waitAfter(p), waitAfter(p)]).toEqual([1000, 2000, 4000]);
    // The room confirmed this client's edits (its `sv` answer covers them).
    hold.accepted();
    expect(waitAfter(p)).toBe(1000);
    expect(waitAfter(p)).toBe(2000);
    // A socket that stays open 10 s without a refusal: stable again.
    p.emit('status', { status: 'connected' });
    vi.advanceTimersByTime(REFUSAL_STABLE_MS - 1);
    p.emit('connection-close', { code: 1006 });
    p._reconnectWS();
    expect(waitAfter(p)).toBe(4000); // 9.999 s was not stable
    p.emit('status', { status: 'connected' });
    vi.advanceTimersByTime(REFUSAL_STABLE_MS);
    expect(waitAfter(p)).toBe(1000);
    hold.stop();
  });

  it('other closes reconnect with the provider’s own backoff; a stopped provider is not reconnected', () => {
    vi.useFakeTimers();
    const p = holdable();
    const hold = holdAfterRefusals(p);
    p.emit('connection-close', { code: 1006 });
    p._reconnectWS();
    expect(p.reconnects).toBe(1);
    expect(hold.held()).toBe(false);
    p.emit('connection-close', { code: 4400 });
    p._reconnectWS();
    expect(hold.held()).toBe(true);
    p.shouldConnect = false; // destroyed or ended meanwhile
    vi.advanceTimersByTime(60_000);
    expect(p.reconnects).toBe(1);
    // stop() gives the provider its own reconnect back and drops a waiting attempt.
    p.shouldConnect = true;
    p.emit('connection-close', { code: 4400 });
    p._reconnectWS();
    hold.stop();
    vi.advanceTimersByTime(60_000);
    expect(p.reconnects).toBe(1);
    p._reconnectWS();
    expect(p.reconnects).toBe(2);
  });
});

describe('room messages', () => {
  it('reads the room’s custom messages and drops anything else', () => {
    expect(parseRoomMessage('{"type":"readonly"}')).toEqual({ type: 'readonly' });
    // Refused at the room's in-memory cap (F6): the client also drops its local copy.
    expect(parseRoomMessage('{"type":"readonly","full":true}')).toEqual({ type: 'readonly', full: true });
    expect(parseRoomMessage('{"type":"readonly","full":"yes"}')).toEqual({ type: 'readonly' });
    // The room's state vector answer (F2).
    expect(parseRoomMessage('{"type":"sv","id":3,"sv":"AQEC"}')).toEqual({ type: 'sv', id: 3, sv: new Map([[1, 2]]) });
    expect(parseRoomMessage('{"type":"sv","id":"3","sv":"AQEC"}')).toBeNull();
    expect(parseRoomMessage('{"type":"writable"}')).toEqual({ type: 'writable' });
    expect(parseRoomMessage('{"type":"too_large"}')).toEqual({ type: 'too_large' });
    expect(parseRoomMessage('{"type":"fits"}')).toEqual({ type: 'fits' });
    expect(parseRoomMessage('{"type":"meta","cover":"gradient:3","locked":true,"font":"serif","small_text":false,"full_width":true,"extra":1}')).toEqual({
      type: 'meta', cover: 'gradient:3', locked: true, font: 'serif', small_text: false, full_width: true,
    });
    // The page's comment options (Plan 6 Task 5, F39); an unknown value is left out, the rest still applies.
    expect(parseRoomMessage('{"type":"meta","cover":null,"locked":false,"font":"default","small_text":false,"full_width":false,"comments_top":"off","comments_inline":"minimal"}')).toEqual({
      type: 'meta', cover: null, locked: false, font: 'default', small_text: false, full_width: false, comments_top: 'off', comments_inline: 'minimal',
    });
    expect(parseRoomMessage('{"type":"meta","cover":null,"locked":false,"font":"default","small_text":false,"full_width":false,"comments_top":"hide","comments_inline":"margin"}')).toEqual({
      type: 'meta', cover: null, locked: false, font: 'default', small_text: false, full_width: false, comments_inline: 'margin',
    });
    for (const bad of ['', 'x', 'null', '[]', '{"type":"boom"}', '{"type":"meta","font":"comic","locked":false,"cover":null,"small_text":false,"full_width":false}', '{"type":"meta","locked":"yes"}']) {
      expect(parseRoomMessage(bad), bad).toBeNull();
    }
  });
});

describe('going offline', () => {
  it('shows reconnecting at once, and the next sync clears it', () => {
    const p = fakeProvider();
    const { status, lost } = trackStatus(p);
    p.emit('sync', true);
    lost();
    expect(status.get()).toBe('reconnecting');
    p.emit('sync', true);
    expect(status.get()).toBe('synced');
  });
});

describe('back online', () => {
  it('reconnects at once: the backoff starts over and a waiting provider connects now', () => {
    const calls: string[] = [];
    const provider = { ws: null as unknown, shouldConnect: true, wsconnected: false, wsUnsuccessfulReconnects: 6, connect: () => calls.push('connect') };
    reconnectNow(provider);
    expect(provider.wsUnsuccessfulReconnects).toBe(0);
    expect(calls).toEqual(['connect']);
  });

  it('leaves a provider alone that is connected, mid-attempt, or stopped for good', () => {
    const calls: string[] = [];
    const connect = () => calls.push('connect');
    reconnectNow({ ws: {}, shouldConnect: true, wsconnected: true, wsUnsuccessfulReconnects: 0, connect });
    reconnectNow({ ws: {}, shouldConnect: true, wsconnected: false, wsUnsuccessfulReconnects: 3, connect });
    reconnectNow({ ws: null, shouldConnect: false, wsconnected: false, wsUnsuccessfulReconnects: 3, connect });
    expect(calls).toEqual([]);
  });
});
