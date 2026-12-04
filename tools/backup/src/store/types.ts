// Where backup sets live: one set per night (`gece-…`, `parca-…`), each a flat list of named assets.
import type { Asset } from '@ernation/shared/backup';

export type SetInfo = { name: string; created_at: number; assets: { name: string; bytes: number }[] };

export interface BackupStore {
  listSets(): Promise<SetInfo[]>;
  /** One set looked up by its name, outside any listing (null: no such set). */
  findSet(set: string): Promise<SetInfo | null>;
  /** Uploads `file` as `set/name` (creating the set) and returns its size and SHA-256. */
  put(set: string, name: string, file: string): Promise<Asset>;
  get(set: string, name: string, toFile: string): Promise<void>;
  /** Deletes a set and everything in it; a set that is already gone is not an error. */
  deleteSet(set: string): Promise<void>;
  /** Deletes one asset of a set (a part no kept manifest names any more); an asset already gone is not an error. */
  deleteAsset(set: string, name: string): Promise<void>;
}

/** A set or asset name: letters, digits, dot, dash and underscore, not starting with a dot. */
export const STORE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
