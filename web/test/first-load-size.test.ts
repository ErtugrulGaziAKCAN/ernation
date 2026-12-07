// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

// The first load's JavaScript in bytes (P6-R78): the entry chunk and every chunk index.html makes the
// browser fetch before the app runs (`<script type="module">`, `<link rel="modulepreload">`, boot.js).
// first-load.test.ts keeps the editor's libraries out of it by import path; this keeps its size in
// check. It builds the bundle (vite, ~2 s) into a temporary folder and fails above FIRST_LOAD_MAX.
// The mobile web plan's phone layout (viewport hooks, sheets, swipe, drawer, phone header, comments sheet) takes it from 1,280,000 to 1,300,000.
// Plan 9 (Ayarlar > Yedekler, workspace export) took it from 1,265,000 to 1,280,000 (measured 1,272,884 after merging Plan 8 into Plan 9).
// Plan 8's rooms epoch and device-copy judging (room-epoch.ts, room.ts) take the limit from 1,250,000 to
// 1,265,000 (measured 1,250,441 after merging Plan 7 into Plan 8). Measured at 1,196,276 bytes for Plan 6 (index 727 KB, TabStrip 224 KB, unsynced 142 KB, yjs 86 KB).

export const FIRST_LOAD_MAX = 1_300_000;
const WEB = new URL('..', import.meta.url).pathname;

/** The scripts index.html loads before the app runs, as paths under the build folder. */
function firstLoadScripts(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="\/([^"]+\.js)"[^>]*>/g)) out.add(m[1]!);
  for (const m of html.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="\/([^"]+\.js)"[^>]*>/g)) out.add(m[1]!);
  return [...out];
}

/** The first load's bytes and whether they fit FIRST_LOAD_MAX. */
function firstLoad(html: string, sizeOf: (path: string) => number): { bytes: number; scripts: string[]; fits: boolean } {
  const scripts = firstLoadScripts(html);
  const bytes = scripts.reduce((n, s) => n + sizeOf(s), 0);
  return { bytes, scripts, fits: bytes <= FIRST_LOAD_MAX };
}

describe('the first load in bytes', () => {
  it('the check counts the entry, its modulepreloads and boot.js, and fails above FIRST_LOAD_MAX', () => {
    const html = `<script src="/boot.js"></script><script type="module" crossorigin src="/assets/index-a.js"></script>
      <link rel="modulepreload" crossorigin href="/assets/react-b.js"><link rel="stylesheet" href="/assets/index-c.css">
      <link rel="modulepreload" crossorigin href="/assets/react-b.js">`;
    const sizes: Record<string, number> = { 'boot.js': 1_000, 'assets/index-a.js': 1_000_000, 'assets/react-b.js': 299_000 };
    expect(firstLoad(html, (s) => sizes[s]!)).toEqual({ bytes: 1_300_000, scripts: ['boot.js', 'assets/index-a.js', 'assets/react-b.js'], fits: true });
    sizes['assets/react-b.js'] = 299_001;
    expect(firstLoad(html, (s) => sizes[s]!).fits).toBe(false);
  });

  it(`the built app's first load is at most ${FIRST_LOAD_MAX.toLocaleString('en')} bytes`, () => {
    const out = mkdtempSync(`${tmpdir()}/ernation-first-load-`);
    try {
      // The web package's own vite (npm keeps a different version at the root for other packages; chunking differs).
      const vite = [`${WEB}node_modules/vite/bin/vite.js`, `${WEB}../node_modules/vite/bin/vite.js`].find((p) => existsSync(p))!;
      expect(vite).toBeDefined();
      // As `npm run build`: a production build, not vitest's test mode (NODE_ENV=test builds React's development bundle).
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VITEST|NODE_ENV|TEST$)/.test(k)));
      execFileSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], {
        cwd: WEB, stdio: 'pipe', timeout: 180_000, env: { ...env, NODE_ENV: 'production' },
      });
      const html = readFileSync(`${out}/index.html`, 'utf8');
      const load = firstLoad(html, (s) => statSync(`${out}/${s}`).size);
      console.log(`first load: ${load.bytes} bytes in ${load.scripts.length} scripts`);
      expect(load.scripts.some((s) => /^assets\/index-.*\.js$/.test(s))).toBe(true);
      expect(load.bytes).toBeLessThanOrEqual(FIRST_LOAD_MAX);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 240_000);
});
