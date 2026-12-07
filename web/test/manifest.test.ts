import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIGHT } from './contrast-lib';

// Task 4.1: the installable web app. No service worker (plan R5): rooms refuse old bundles.

const PUBLIC = new URL('../public/', import.meta.url);
const SRC = new URL('../src/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', PUBLIC), 'utf8')) as {
  id: string;
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: { src: string; sizes: string; type: string; purpose?: string }[];
};

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): [number, number] {
  const b = readFileSync(new URL(file.replace(/^\//, ''), PUBLIC));
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return [dv.getUint32(16), dv.getUint32(20)];
}

describe('web app manifest', () => {
  it('has id, name, start_url, scope, display standalone and the three icons with matching files and pixel sizes', () => {
    expect(manifest.id).toBe('/');
    expect(manifest.name).toBe('ErNation');
    expect(manifest.short_name).toBe('ErNation');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.map((i) => `${i.sizes}:${i.purpose ?? 'any'}`).sort()).toEqual(['192x192:any', '512x512:any', '512x512:maskable']);
    for (const i of manifest.icons) {
      const [w, h] = i.sizes.split('x').map(Number);
      expect(i.type).toBe('image/png');
      expect(pngSize(i.src)).toEqual([w, h]);
    }
  });

  it('background_color and theme_color equal the light --bg of theme.css', () => {
    expect(manifest.background_color.toLowerCase()).toBe(LIGHT.bg);
    expect(manifest.theme_color.toLowerCase()).toBe(LIGHT.bg);
  });

  it('index.html links the manifest and its theme-color equals the light --bg', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest"');
    expect(html).toMatch(new RegExp(`<meta name="theme-color" content="${LIGHT.bg}"`, 'i'));
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes"');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default"');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="ErNation"');
    expect(html).toContain('rel="apple-touch-icon"');
  });

  it('no service worker is registered anywhere in web/src', () => {
    for (const rel of readdirSync(SRC, { recursive: true }).filter((n) => /\.(tsx?|js)$/.test(n))) {
      expect(readFileSync(new URL(rel, SRC), 'utf8'), rel).not.toMatch(/serviceWorker\s*\.\s*register/);
    }
  });
});
