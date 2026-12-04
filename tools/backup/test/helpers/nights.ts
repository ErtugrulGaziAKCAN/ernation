// Hand-made nights for the retention, watch and mirror tests: a `gece-<tag>` set (d1 + manifest) and a
// `parca-<tag>` set of random "encrypted" parts, with a manifest that names them. No age needed: these
// tests never decrypt.
import { createHash, randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { manifestSchema, type Asset, type Manifest } from '@ernation/shared/backup';
import type { BackupStore, SetInfo } from '../../src/store/types';

export type Part = Asset & { total_bytes: number };

const HOUR = 3_600_000;

/** Bytes that pass the age header check (the stores refuse anything else but the manifest). */
export function fakeCiphertext(n: number): Buffer {
  return Buffer.concat([Buffer.from('age-encryption.org/v1\n'), randomBytes(n)]);
}

/** A manifest naming `d1` in its gece set and `parts` as file parts. */
export function manifestOf(tag: string, createdAt: number, parts: Part[], storeSets = 0, storeNights: string[] = []): Manifest {
  const id = `gece-${tag}`;
  return manifestSchema.parse({
    v: 1,
    id,
    created_at: createdAt,
    origin: 'https://ernation.test',
    epoch: 'aaaaaaaa-1111-4111-8111-111111111111',
    schema_version: '0002_pages.sql',
    migrations: [],
    store_sets: storeSets,
    store_nights: storeNights,
    d1: { set: id, name: 'd1.tar.gz.age', bytes: 10, sha256: '0'.repeat(64) },
    tables: [],
    appends: [],
    segments: [],
    files: [],
    file_parts: parts,
    rooms: null,
    rooms_part: null,
    dangling: { files: [] },
    stats: { requests: 1, rows: 0, seconds: 0, first_night: false, staged: 0 },
  } satisfies Manifest);
}

export function part(set: string, name: string, bytes = 10): Part {
  return { set, name, bytes, sha256: '0'.repeat(64), total_bytes: bytes };
}

/**
 * A night as listings see it: its parca set (own parts, created a few minutes before) and its gece set,
 * plus the manifest naming its own parts and `carried` parts of older nights.
 */
export function night(tag: string, createdAt: number, opts: { own?: string[]; carried?: Part[]; manifest?: boolean } = {}): { sets: SetInfo[]; manifest: Manifest | null; parts: Part[] } {
  const own = (opts.own ?? ['files-1.tar.age']).map((n) => part(`parca-${tag}`, n));
  const gece: SetInfo = { name: `gece-${tag}`, created_at: createdAt, assets: [{ name: 'd1.tar.gz.age', bytes: 10 }] };
  const manifest = opts.manifest === false ? null : manifestOf(tag, createdAt, [...(opts.carried ?? []), ...own]);
  if (manifest) gece.assets.push({ name: 'manifest.json.gz', bytes: 100 });
  const sets: SetInfo[] = own.length > 0 ? [{ name: `parca-${tag}`, created_at: createdAt - 0.1 * HOUR, assets: own.map((p) => ({ name: p.name, bytes: p.bytes })) }] : [];
  sets.push(gece);
  return { sets, manifest, parts: own };
}

/** One night per day from `first` (a UTC date) for `days` days at 03:47 UTC, each with its own files part. */
export function nightly(first: string, days: number, carried: Part[] = []): { sets: SetInfo[]; manifests: Manifest[] } {
  const sets: SetInfo[] = [];
  const manifests: Manifest[] = [];
  const start = Date.parse(`${first}T03:47:00Z`);
  for (let i = 0; i < days; i++) {
    const at = start + i * 24 * HOUR;
    const n = night(new Date(at).toISOString().slice(0, 10), at, { carried });
    sets.push(...n.sets);
    manifests.push(n.manifest!);
  }
  return { sets, manifests };
}

/**
 * Writes a night into a real store: random parts into `parca-<tag>`, then `d1.tar.gz.age` and the
 * manifest into `gece-<tag>`, last. Returns the manifest (sizes and hashes of what was stored).
 */
export async function writeNight(
  store: BackupStore,
  tmp: string,
  tag: string,
  createdAt: number,
  opts: { own?: string[]; carried?: Part[]; storeNights?: string[] } = {},
): Promise<Manifest> {
  const put = async (set: string, name: string, bytes: Buffer): Promise<Asset> => {
    const file = join(tmp, `${set}-${name}`);
    await writeFile(file, bytes);
    try {
      return await store.put(set, name, file);
    } finally {
      await rm(file, { force: true });
    }
  };
  const own: Part[] = [];
  for (const name of opts.own ?? ['files-1.tar.age']) {
    const bytes = fakeCiphertext(200 + own.length);
    own.push({ ...(await put(`parca-${tag}`, name, bytes)), total_bytes: bytes.length });
  }
  const d1 = await put(`gece-${tag}`, 'd1.tar.gz.age', fakeCiphertext(64));
  const m = manifestSchema.parse({ ...manifestOf(tag, createdAt, [...(opts.carried ?? []), ...own], 0, opts.storeNights ?? []), d1 });
  await put(`gece-${tag}`, 'manifest.json.gz', gzipSync(JSON.stringify(m)));
  return m;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
