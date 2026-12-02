import { describe, expect, it } from 'vitest';
import { parseRoomMessage, reconnectNow, trackStatus, type ProviderEvents, type RoomStatus } from '../src/editor/room';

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
