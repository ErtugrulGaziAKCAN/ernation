import { describe, expect, it } from 'vitest';
import { parseRoute, safeNext } from '../src/router';

describe('router', () => {
  it('safeNext keeps same-origin paths only, by the server rule', () => {
    expect(safeNext('/p/abc?x=1#y')).toBe('/p/abc?x=1#y');
    for (const bad of [null, '', 'https://evil.test/', '//evil.test', '/\\evil.test', '/a\\b', '/sayfa ı', '/a b', `/${'a'.repeat(1024)}`, 'p/abc']) {
      expect(safeNext(bad)).toBe('/');
    }
  });

  it('parses the app routes', () => {
    expect(parseRoute('/p/123', '')).toEqual({ name: 'page', pageId: '123' });
    expect(parseRoute('/login', '?error=davet-yok&next=%2F%2Fevil')).toEqual({ name: 'login', error: 'davet-yok', next: '/' });
    expect(parseRoute('/join', '')).toEqual({ name: 'join' });
    expect(parseRoute('/nope', '')).toEqual({ name: 'home' });
  });
});
