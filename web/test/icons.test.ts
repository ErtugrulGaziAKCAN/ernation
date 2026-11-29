import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The app icon (spec §2): brand/icon.svg is the source; `npm run icons` writes the rasters below.

const repo = new URL('../../', import.meta.url);
const at = (p: string) => new URL(p, repo);

const FILES = [
  'brand/icon.svg',
  'web/public/favicon.svg',
  'web/public/icon-192.png',
  'web/public/icon-512.png',
  'web/public/apple-touch-icon.png',
  'desktop/build/icon.png',
  'desktop/build/icon.icns',
  'desktop/build/icon.ico',
];

/** Width and height from a PNG's IHDR chunk (bytes 16..23, big-endian). */
function pngSize(path: string): [number, number] {
  const b = readFileSync(at(path));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  expect([...b.subarray(0, 8)], `${path} is a PNG`).toEqual(sig);
  expect(String.fromCharCode(...b.subarray(12, 16)), `${path} starts with IHDR`).toBe('IHDR');
  const u32 = (o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
  return [u32(16), u32(20)];
}

describe('app icon', () => {
  it.each(FILES)('%s exists', (f) => {
    expect(existsSync(at(f))).toBe(true);
  });

  it.each([
    ['web/public/icon-192.png', 192],
    ['web/public/icon-512.png', 512],
    ['web/public/apple-touch-icon.png', 180],
    ['desktop/build/icon.png', 1024],
  ] as const)('%s is %i px square', (f, size) => {
    expect(pngSize(f)).toEqual([size, size]);
  });

  it.each(['brand/icon.svg', 'web/public/favicon.svg'])('%s draws the E as a path, not text', (f) => {
    const svg = readFileSync(at(f), 'utf8');
    expect(svg).not.toMatch(/<text[\s>]/);
    expect(svg).toMatch(/<path[\s>]/);
  });

  it('icon.icns and icon.ico carry their magic numbers', () => {
    expect(String.fromCharCode(...readFileSync(at('desktop/build/icon.icns')).subarray(0, 4))).toBe('icns');
    expect([...readFileSync(at('desktop/build/icon.ico')).subarray(0, 4)]).toEqual([0, 0, 1, 0]);
  });
});
