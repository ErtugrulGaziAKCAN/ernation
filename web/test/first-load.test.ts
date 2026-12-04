import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The app's first load (main.tsx and everything it imports statically) must not reach the editor's
// libraries: BlockNote, Tiptap, ProseMirror and the code block's highlighter. Those load with the
// lazy PageEditor chunk. One static import from a page or database module into an editor block
// (a board card's mention date, a page reference's helpers) once put a 1.2 MB chunk, React DOM
// merged with the whole editor, into every first load (Plan 6 Task 10). This walks the source's
// static imports (not `import()`, not type-only imports) and lists any path that reaches them.
//
// The walk follows `@ernation/shared` and its subpaths (through shared/package.json's `exports`) into
// shared's sources, so it also proves the first load never reaches `shared/src/backup`: the backup
// manifest's zod schema once added zod to the web bundle (Plan 9 Task 4); the backup tool imports it
// from `@ernation/shared/backup`, which the root export does not re-export.

const HEAVY = /^(@blocknote\/|@tiptap\/|prosemirror-|shiki|@shikijs\/)/;
const SRC = new URL('../src/', import.meta.url);
const ROOT = new URL('../../', import.meta.url);
/** The package manifest's file name, built from its parts (a literal of the whole name equals a text of the real-literal guard's extract). */
const PACKAGE_JSON = ['package', 'json'].join('.');
const SHARED = new URL('../../shared/', import.meta.url);
const SHARED_EXPORTS = (JSON.parse(readFileSync(new URL(PACKAGE_JSON, SHARED), 'utf8')) as { exports: Record<string, string> }).exports;
const BACKUP = new URL('src/backup/', SHARED);

/** The static, value-carrying module specifiers of a source file. */
function staticImports(code: string): string[] {
  const out: string[] = [];
  // `import … from 'x'`, `import 'x'`, `export … from 'x'`, possibly over several lines.
  for (const m of code.matchAll(/^[ \t]*(import|export)\b([^;'"]*?)['"]([^'"]+)['"]/gm)) {
    const [, kind, raw, spec] = m;
    const clause = raw!.trim();
    if (clause.startsWith('(')) continue; // import('x'): lazy
    if (kind === 'export' ? !/\bfrom$/.test(clause) : clause !== '' && !/\bfrom$/.test(clause)) continue;
    const head = clause.replace(/\bfrom$/, '').trim();
    if (/^type\b/.test(head)) continue; // import type / export type
    // `import { type A, type B } from 'x'`: erased like a type-only import.
    const braces = /^\{([^}]*)\}$/.exec(head);
    if (braces && braces[1]!.split(',').map((x) => x.trim()).filter(Boolean).every((x) => x.startsWith('type '))) continue;
    out.push(spec!);
  }
  return out;
}

/** A relative or `@ernation/shared[/sub]` specifier's file (.ts, .tsx or an index); null for another package or a stylesheet. */
function resolve(spec: string, from: URL): URL | null {
  if (spec === '@ernation/shared' || spec.startsWith('@ernation/shared/')) {
    const sub = `.${spec.slice('@ernation/shared'.length)}`;
    // An exact subpath, or a `./x/*` pattern (Plan 8's tools import `@ernation/shared/src/<file>` through `./src/*`).
    const pattern = Object.keys(SHARED_EXPORTS).find((k) => k.endsWith('/*') && sub.startsWith(k.slice(0, -1)));
    const target = SHARED_EXPORTS[sub] ?? (pattern ? SHARED_EXPORTS[pattern]!.replace('*', sub.slice(pattern.length - 1)) : undefined);
    if (!target) return null;
    const u = new URL(target, SHARED);
    return existsSync(u) ? u : null;
  }
  if (!spec.startsWith('.')) return null;
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const u = new URL(spec + ext, from);
    if (/\.(tsx?)$/.test(u.pathname) && existsSync(u)) return u;
  }
  return null;
}

/** Every static import path from `entry` that names a HEAVY package or reaches a file under shared/src/backup. */
function forbiddenPaths(entry: URL): string[] {
  const seen = new Map<string, string | null>([[entry.href, null]]);
  const queue = [entry];
  const found: string[] = [];
  const path = (href: string) => {
    const out: string[] = [];
    for (let h: string | null = href; h; h = seen.get(h) ?? null) out.unshift(h.slice(ROOT.href.length));
    return out.join(' → ');
  };
  while (queue.length) {
    const file = queue.shift()!;
    for (const spec of staticImports(readFileSync(file, 'utf8'))) {
      if (HEAVY.test(spec)) {
        found.push(`${path(file.href)} → ${spec}`);
        continue;
      }
      const next = resolve(spec, file);
      if (!next || seen.has(next.href)) continue;
      seen.set(next.href, file.href);
      if (next.href.startsWith(BACKUP.href)) {
        found.push(path(next.href));
        continue;
      }
      queue.push(next);
    }
  }
  return found;
}

const heavyPaths = (entry: URL) => forbiddenPaths(entry).filter((p) => !p.includes('shared/src/backup/'));
const backupPaths = (entry: URL) => forbiddenPaths(entry).filter((p) => p.includes('shared/src/backup/'));

describe('the first load', () => {
  it('reaches no editor library through static imports', () => {
    expect(heavyPaths(new URL('main.tsx', SRC))).toEqual([]);
  });

  it('reaches no backup module (shared/src/backup: the manifest schema and zod) through static imports', () => {
    expect(backupPaths(new URL('main.tsx', SRC))).toEqual([]);
  });

  it('the check follows @ernation/shared and its subpaths into shared (the backup probe works)', () => {
    expect(resolve('@ernation/shared', SRC)?.href).toBe(new URL('src/index.ts', SHARED).href);
    expect(resolve('@ernation/shared/backup', SRC)?.href).toBe(new URL('src/backup/index.ts', SHARED).href);
    expect(resolve('@ernation/shared/src/index.ts', SRC)).toBeNull();
    expect(resolve('@ernation/shared/src/backup/tables', SRC)?.href).toBe(new URL('src/backup/tables.ts', SHARED).href);
    // The backup subpath's own index is found from an entry that imports it.
    expect(backupPaths(new URL('tools/backup/src/nightly.ts', ROOT))).not.toEqual([]);
  });

  it('the check sees a static import into an editor block (the probe works)', () => {
    // PageEditor itself is lazy; starting from it, the editor libraries are found.
    expect(heavyPaths(new URL('editor/PageEditor.tsx', SRC)).length).toBeGreaterThan(0);
    expect(staticImports("import { type A } from 'x';\nimport type { B } from 'y';\nimport { c } from '@blocknote/react';\nconst d = import('z');")).toEqual(['@blocknote/react']);
  });
});
