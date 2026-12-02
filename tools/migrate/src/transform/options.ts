// Option ids (F2): a UUID-shaped Notion option id would be masked as a hidden page id in every view
// (P5-R43/R61), so it becomes `n` + its 32 hex digits (deterministic, not UUID-shaped, ≤ 64
// characters); any other id is kept. The map is saved for views, values and verify.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export function mapOptionId(id: string): string {
  return UUID.test(id) ? 'n' + id.replace(/-/g, '').toLowerCase() : id;
}

/** Writes `<run>/map/options.json`: Notion option id → ErNation option id, every option of the extract. */
export function writeOptionMap(runDir: string, options: ReadonlyMap<string, string>): string {
  const dir = join(runDir, 'map');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'options.json');
  writeFileSync(path, JSON.stringify(Object.fromEntries([...options].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), null, 2) + '\n', { mode: 0o600 });
  return path;
}
