import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The app's first load (main.tsx and everything it imports statically) must not reach the editor's
// libraries: BlockNote, Tiptap, ProseMirror and the code block's highlighter. Those load with the
// lazy PageEditor chunk. One static import from a page or database module into an editor block
// (a board card's mention date, a page reference's helpers) once put a 1.2 MB chunk, React DOM
// merged with the whole editor, into every first load (Plan 6 Task 10). This walks the source's
// static imports (not `import()`, not type-only imports) and lists any path that reaches them.

const HEAVY = /^(@blocknote\/|@tiptap\/|prosemirror-|shiki|@shikijs\/)/;
const SRC = new URL('../src/', import.meta.url);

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

/** A relative specifier's file (.ts, .tsx or an index), or null for a package or a stylesheet. */
function resolve(spec: string, from: URL): URL | null {
  if (!spec.startsWith('.')) return null;
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const u = new URL(spec + ext, from);
    if (/\.(tsx?)$/.test(u.pathname) && existsSync(u)) return u;
  }
  return null;
}

function heavyPaths(entry: URL): string[] {
  const seen = new Map<string, string | null>([[entry.href, null]]);
  const queue = [entry];
  const found: string[] = [];
  const path = (href: string) => {
    const out: string[] = [];
    for (let h: string | null = href; h; h = seen.get(h) ?? null) out.unshift(h.slice(SRC.href.length));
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
      queue.push(next);
    }
  }
  return found;
}

describe('the first load', () => {
  it('reaches no editor library through static imports', () => {
    expect(heavyPaths(new URL('main.tsx', SRC))).toEqual([]);
  });

  it('the check sees a static import into an editor block (the probe works)', () => {
    // PageEditor itself is lazy; starting from it, the editor libraries are found.
    expect(heavyPaths(new URL('editor/PageEditor.tsx', SRC)).length).toBeGreaterThan(0);
    expect(staticImports("import { type A } from 'x';\nimport type { B } from 'y';\nimport { c } from '@blocknote/react';\nconst d = import('z');")).toEqual(['@blocknote/react']);
  });
});
