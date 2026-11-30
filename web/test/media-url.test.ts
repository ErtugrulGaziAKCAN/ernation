// @vitest-environment node
// What a media block may load (Task 9 fix round 1): exactly this app's file addresses and https.
import { describe, expect, it } from 'vitest';
import { mediaSrc, typedMediaUrl } from '../src/editor/media-url';

const P = '0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70';
const F = '9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61';

describe('mediaSrc', () => {
  it('loads this app\'s files and https addresses', () => {
    expect(mediaSrc(`/api/files/${P}/${F}`)).toBe(`/api/files/${P}/${F}`);
    expect(mediaSrc('https://cdn.example.test/a.png')).toBe('https://cdn.example.test/a.png');
    // A space in the path is a URL the browser encodes (an AI or an import may write one).
    expect(mediaSrc('https://files.example.test/a "b".png')).toBe('https://files.example.test/a "b".png');
  });

  it('refuses any other path under /api/files, http and other schemes', () => {
    for (const v of [
      `/api/files/${P}/../../auth/me`,
      `/api/files/../auth/desktop/handoff`,
      `/api/files/${P}/${F}/x`,
      `/api/files/${P}/${F}?x=1`,
      '/auth/me',
      'http://cdn.example.test/a.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'https://',
      'https://exa mple.test/a.png',
      'https://cdn.example.test/a\n.png',
      '',
      null,
      42,
    ]) {
      expect(mediaSrc(v), String(v)).toBeNull();
    }
  });

  it('a typed "Bağlantı" takes https only', () => {
    expect(typedMediaUrl('  https://cdn.example.test/a.png ')).toBe('https://cdn.example.test/a.png');
    expect(typedMediaUrl('http://cdn.example.test/a.png')).toBeNull();
    expect(typedMediaUrl('cdn.example.test/a.png')).toBeNull();
  });
});
