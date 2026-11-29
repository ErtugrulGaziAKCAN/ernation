import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT } from './matrix';

// A clean e2e/.sweep for every run (the old run's screenshots go), and the
// start time for the summary.
export default function setup() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'started'), String(Date.now()));
}
