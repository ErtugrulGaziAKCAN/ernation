import { manifestAssets, manifestSchema, type Manifest } from '@ernation/shared/backup';
import { describe, expect, it } from 'vitest';

const sha = (c: string) => c.repeat(64);
const asset = (set: string, name: string, c: string) => ({ set, name, bytes: 10, sha256: sha(c) });

/**
 * A manifest with every field filled: every array holds an entry and nothing nullable is null. A field
 * added to Manifest makes `manifestSchema.parse` fail here until it is added, and the walk below then
 * finds any asset it holds.
 */
const FULL: Manifest = {
  v: 1,
  id: 'gece-2026-12-03',
  created_at: 1,
  origin: 'https://ernation.test',
  epoch: 'e',
  schema_version: '0002',
  migrations: [{ name: '0001', sha256: sha('1') }],
  store_sets: 3,
  store_nights: ['gece-2026-12-02'],
  d1: asset('gece-2026-12-03', 'd1.tar.gz.age', 'a'),
  tables: [{ name: 'pages', kind: 'full', rows: 1, plain_sha256: sha('b') }],
  appends: [{ table: 'changes', epoch: 'e', through: 2, parts: [{ ...asset('parca-2026-12-03', 'changes-e-1.ndjson.gz.age', 'c'), rows: 2, first: 1, through: 2, plain_sha256: sha('d') }] }],
  segments: [{ table: 'history', parts: [{ ...asset('parca-2026-12-02', 'history-1.ndjson.gz.age', 'e'), items: [['h', 1, 2]], total_bytes: 5 }] }],
  files: [{ id: 'f', page_id: 'p', size: 3, sha256: sha('f'), part: 'files-1.tar.age' }],
  file_parts: [{ ...asset('parca-2026-12-01', 'files-1.tar.age', '0'), total_bytes: 3 }],
  rooms: [{ page_id: 'p', sha256: sha('9') }],
  rooms_part: asset('parca-2026-12-03', 'rooms.tar.age', '8'),
  dangling: { files: ['g'] },
  stats: { requests: 1, rows: 1, seconds: 1, first_night: false, staged: 0 },
};

/** Every object anywhere in `value` shaped like an Asset ({ set, name, bytes, sha256 }). */
function walk(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) walk(v, out);
  else if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.set === 'string' && typeof o.name === 'string' && typeof o.bytes === 'number' && typeof o.sha256 === 'string') out.push(`${o.set}/${o.name}`);
    for (const v of Object.values(o)) walk(v, out);
  }
  return out;
}

/** Paths of empty arrays and nulls (a field the fixture leaves unexercised). */
function holes(value: unknown, path = '$', out: string[] = []): string[] {
  if (value === null) out.push(path);
  else if (Array.isArray(value)) {
    if (value.length === 0) out.push(path);
    value.forEach((v, i) => holes(v, `${path}[${i}]`, out));
  } else if (typeof value === 'object') for (const [k, v] of Object.entries(value as object)) holes(v, `${path}.${k}`, out);
  return out;
}

describe('manifestAssets', () => {
  it('names every asset object anywhere in a fully populated manifest, and nothing else', () => {
    expect(manifestSchema.parse(FULL)).toEqual(FULL);
    expect(holes(FULL)).toEqual([]);
    const listed = manifestAssets(FULL).map((a) => `${a.set}/${a.name}`);
    expect(listed.sort()).toEqual(walk(FULL).sort());
    expect(new Set(listed).size).toBe(listed.length);
  });
});
