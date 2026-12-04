// A BackupStore on a local folder: one subfolder per set, one file per asset. Used by the tests, the local
// drill and a local run; an asset is written under a temporary name and renamed, so a set never shows a
// half-written asset.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Asset } from '@ernation/shared/backup';
import { STORE_NAME, type BackupStore, type SetInfo } from './types';

export class DirStore implements BackupStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async listSets(): Promise<SetInfo[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const sets: SetInfo[] = [];
    for (const name of names.sort()) {
      const s = await this.findSet(name);
      if (s) sets.push(s);
    }
    return sets;
  }

  async findSet(name: string): Promise<SetInfo | null> {
    if (!STORE_NAME.test(name)) return null;
    const dir = join(this.root, name);
    const st = await stat(dir).catch(() => null);
    if (!st?.isDirectory()) return null;
    const assets: SetInfo['assets'] = [];
    for (const file of (await readdir(dir)).sort()) {
      if (!STORE_NAME.test(file)) continue;
      assets.push({ name: file, bytes: (await stat(join(dir, file))).size });
    }
    return { name, created_at: Math.round(st.birthtimeMs || st.mtimeMs), assets };
  }

  async put(set: string, name: string, file: string): Promise<Asset> {
    const dir = join(this.root, checkName(set));
    await mkdir(dir, { recursive: true });
    const part = join(dir, `.${checkName(name)}.partial`);
    await copyFile(file, part);
    const { bytes, sha256 } = await hashFile(part);
    await rename(part, join(dir, name));
    return { set, name, bytes, sha256 };
  }

  async get(set: string, name: string, toFile: string): Promise<void> {
    await copyFile(join(this.root, checkName(set), checkName(name)), toFile);
  }

  async deleteSet(set: string): Promise<void> {
    await rm(join(this.root, checkName(set)), { recursive: true, force: true });
  }

  async deleteAsset(set: string, name: string): Promise<void> {
    await rm(join(this.root, checkName(set), checkName(name)), { force: true });
  }
}

function checkName(name: string): string {
  if (!STORE_NAME.test(name)) throw new Error('store_name_invalid');
  return name;
}

export async function hashFile(file: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest('hex') };
}
