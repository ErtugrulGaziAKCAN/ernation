import { expect, test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CELLS, OUT } from './matrix';
import { sweptAt } from './screens';
import { runScreens } from './select';
import type { ScreenResult } from './sweep.spec';

// The merge run of CI's sharded sweep (SWEEP_MERGE=1, playwright.sweep.config.ts): the shards' results
// (SWEEP_SLICE runs) are copied into e2e/.sweep/results first; this proves that together they visited
// every screen in every cell of the matrix exactly once, and summary.ts (the global teardown) then
// tiles all of them into one e2e/.sweep/index.html. Whether a shard found something is that shard's
// verdict, which the aggregate `sweep` job also requires.

test('the shards swept every screen in every cell exactly once', () => {
  const dir = join(OUT, 'results');
  expect(existsSync(dir), `no results in ${dir}`).toBe(true);
  const results = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as ScreenResult[]);
  const seen = new Map<string, number>();
  for (const r of results) seen.set(`${r.cell} ${r.screen}`, (seen.get(`${r.cell} ${r.screen}`) ?? 0) + 1);
  const wanted = CELLS.flatMap((c) => runScreens.filter((s) => sweptAt(s, c.width)).map((s) => `${c.id} ${s.name}`));
  expect(wanted.filter((k) => !seen.has(k)), 'screens no shard swept').toEqual([]);
  expect([...seen].filter(([, n]) => n > 1).map(([k]) => k), 'screens swept more than once').toEqual([]);
  expect([...seen.keys()].filter((k) => !wanted.includes(k)), 'results outside the matrix').toEqual([]);
  const failing = results.filter((r) => r.findings.length).length;
  console.log(`sweep merge: ${runScreens.length} screens × ${CELLS.length} cells, ${failing} failing`);
});
