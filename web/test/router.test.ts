// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isServerPage, navigate, parseRoute, safeNext, withoutParam } from '../src/router';

describe('router', () => {
  it('safeNext keeps same-origin paths only, by the server rule', () => {
    expect(safeNext('/p/abc?x=1#y')).toBe('/p/abc?x=1#y');
    for (const bad of [null, '', 'https://evil.test/', '//evil.test', '/\\evil.test', '/a\\b', '/sayfa ı', '/a b', `/${'a'.repeat(1024)}`, 'p/abc']) {
      expect(safeNext(bad)).toBe('/');
    }
  });

  it('isServerPage: the OAuth consent page is loaded from the Worker, not routed in the app', () => {
    expect(isServerPage('/authorize?response_type=code&client_id=x')).toBe(true);
    expect(isServerPage('/authorize')).toBe(true);
    expect(isServerPage('/authorized')).toBe(false);
    expect(isServerPage('/p/authorize')).toBe(false);
    expect(isServerPage('/')).toBe(false);
  });

  it('parses the app routes', () => {
    expect(parseRoute('/p/123', '')).toEqual({ name: 'page', pageId: '123' });
    expect(parseRoute('/login', '?error=davet-yok&next=%2F%2Fevil')).toEqual({ name: 'login', error: 'davet-yok', next: '/' });
    expect(parseRoute('/join', '')).toEqual({ name: 'join' });
    expect(parseRoute('/signup', '')).toEqual({ name: 'signup', error: null });
    expect(parseRoute('/signup', '?error=kayit-kapali')).toEqual({ name: 'signup', error: 'kayit-kapali' });
    expect(parseRoute('/nope', '')).toEqual({ name: 'home' });
  });

  it('/p/<id>?v=<view>&peek=<row> parses view and peek', () => {
    expect(parseRoute('/p/123', '?v=v-1&peek=r-9')).toEqual({ name: 'page', pageId: '123', view: 'v-1', peek: 'r-9' });
    expect(parseRoute('/p/123', '?v=v-1')).toEqual({ name: 'page', pageId: '123', view: 'v-1' });
    expect(parseRoute('/p/123', '?v=')).toStrictEqual({ name: 'page', pageId: '123' });
  });

  it('navigate keeps what else lives in the history state, so the stale-reload guard survives a replace or a push (O3)', () => {
    history.replaceState({ ernDepth: 0, ernStaleAt: 12345 }, '', '/p/a');
    navigate('/p/b', { replace: true });
    expect(history.state).toMatchObject({ ernDepth: 0, ernStaleAt: 12345 });
    navigate('/p/c');
    expect(history.state).toMatchObject({ ernDepth: 1, ernStaleAt: 12345 });
  });

  it('?thread=<id> parses onto the page route', () => {
    expect(parseRoute('/p/123', '?thread=t-1')).toEqual({ name: 'page', pageId: '123', thread: 't-1' });
    expect(parseRoute('/p/123', '?thread=')).toStrictEqual({ name: 'page', pageId: '123' });
  });

  it('?peek=<row>&thread=<t> parses both (F27)', () => {
    expect(parseRoute('/p/db-1', '?peek=r-9&thread=t-2')).toEqual({ name: 'page', pageId: 'db-1', peek: 'r-9', thread: 't-2' });
    expect(parseRoute('/p/db-1', '?v=v-1&peek=r-9&thread=t-2')).toEqual({ name: 'page', pageId: 'db-1', view: 'v-1', peek: 'r-9', thread: 't-2' });
  });

  it('withoutParam drops one query parameter and keeps the rest and the anchor (?thread= once applied)', () => {
    expect(withoutParam('/p/1', '?thread=t-1', '', 'thread')).toBe('/p/1');
    expect(withoutParam('/p/db', '?v=v-1&peek=r-9&thread=t-2', '#b-x', 'thread')).toBe('/p/db?v=v-1&peek=r-9#b-x');
    expect(withoutParam('/p/1', '?v=a', '', 'thread')).toBe('/p/1?v=a');
  });
});
