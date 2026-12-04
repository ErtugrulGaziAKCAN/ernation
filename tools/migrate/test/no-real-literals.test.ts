import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultBase } from '../src/run-dir';
import known from './real-literals-known.json' with { type: 'json' };
import { findRealLiterals, literalsOf, readRealData, testSources, type RealData } from './real-literals';

// P8-R100: no test literal may carry the owner's Notion content. The first block pins the matcher
// on invented data (runs everywhere); the second compares every test source of the repository with
// the private rehearsal extract and runs only where that run folder exists (the owner's machine,
// never CI). It prints `file:line` and the kind of match, never the text.
// real-literals-known.json lists, as sha256 digests only, texts reviewed as matches that are no one's
// content (`generic`: words and Notion defaults that occur in any workspace) and texts already in the
// public repository before P8-R100 (`preexisting`: Plan 7 fixtures named after the owner's examples),
// which await the owner's ruling; any other match fails.

const ROOT = join(import.meta.dirname, '..', '..', '..');

describe('the real-literal matcher', () => {
  const real: RealData = {
    texts: new Set(['Gizli proje adı', 'Uzun bir paragrafın tam metni burada']),
    formulas: [],
  };
  const formula = 'let(q, prop("Sayı"), z, floor(q / 4), style(repeat("*", z), if(q == 40, "pink", if(q > 20, "brown", "red"))) + style(repeat(".", 10 - z), "gray") + " | " + style(format(q) + " adet", "u"))';

  it('reads single, double and template literals, skipping comments and regular expressions', () => {
    const src = [
      "const a = 'bir'; // 'yorum'",
      'const b = "iki" /* "blok" */;',
      'const re = /"değil"/g;',
      'const t = `üç ${n + "dört"} beş`;',
    ].join('\n');
    expect(literalsOf('x.ts', src).map((l) => [l.line, l.text])).toEqual([
      [1, 'bir'],
      [2, 'iki'],
      [4, 'dört'],
      [4, 'üç 0 beş'],
    ]);
  });

  it('flags a literal equal to a real text, one containing a long real text, and one shaped like a real formula; only file:line and the kind come back', async () => {
    const { skeletonOf } = await import('./real-literals');
    const withFormula: RealData = { ...real, formulas: [skeletonOf(formula)!] };
    const literals = [
      { file: '/r/a.test.ts', line: 3, text: 'Gizli proje adı' },
      { file: '/r/a.test.ts', line: 4, text: `başı ${'Uzun bir paragrafın tam metni burada'} sonu` },
      // The same skeleton with every literal changed.
      { file: '/r/b.test.ts', line: 9, text: formula.replaceAll('"Sayı"', '"Puan"').replaceAll('" adet"', '" tane"').replaceAll('"*"', '"+"') },
      { file: '/r/b.test.ts', line: 10, text: 'Gizli' },
      { file: '/r/b.test.ts', line: 11, text: 'let(a, 1, b, 2, a + b)' },
    ];
    const hits = findRealLiterals(literals, withFormula, '/r');
    expect(hits).toEqual([
      { at: 'a.test.ts:3', kind: 'text' },
      { at: 'a.test.ts:4', kind: 'contains' },
      { at: 'b.test.ts:9', kind: 'formula' },
    ]);
    expect(JSON.stringify(hits)).not.toMatch(/Gizli|paragraf|repeat/);
  });
});

const RUNS = (process.env.MIGRATE_REAL_RUNS ?? 'prova-1').split(':').filter(Boolean).map((r) => join(defaultBase(), r));
const present = RUNS.filter((r) => existsSync(join(r, 'extract')));

describe.skipIf(present.length === 0)('test literals against the private rehearsal extract (local only)', () => {
  it('no test literal matches a text or a formula of the extract', () => {
    const literals = testSources(ROOT).flatMap((f) => literalsOf(f, readFileSync(f, 'utf8')));
    for (const run of present) {
      const hits = findRealLiterals(literals, readRealData(run), ROOT, new Set([...known.generic, ...known.preexisting]));
      // file:line and kind only: never the literal.
      expect(hits.map((h) => `${h.at} (${h.kind})`)).toEqual([]);
    }
  }, 120_000);
});
