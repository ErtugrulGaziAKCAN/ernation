import { api } from '../api';
import { errorText } from '../i18n';
import { filePageOf } from './icons';
import { toast } from '../ui/toast';

// Files carried to another page (Plan 3 Task 9 fix round 1, ruling R18): a block moved with
// "Taşı", the children of "Dönüştür › Sayfa", blocks pasted into another page, and a page's
// `file:` icon or cover all hold `/api/files/<their old page>/…` addresses. Such a file follows
// its old page's access and dies with its purge, so it is copied under the new page first
// (POST /api/files/copy) and the address rewritten. A copy that fails (no access to the old page,
// the quota) shows the server's text and keeps the old address.

type Block = { id?: string; type: string; props: Record<string, unknown>; children: Block[] } & Record<string, unknown>;

/** True when `url` is a file of a page other than `pageId`. */
export const isForeignFile = (url: unknown, pageId: string) => {
  const page = filePageOf(url);
  return page !== null && page !== pageId;
};

/**
 * Copies of `urls` under `pageId`, one request per distinct address; a failed copy is left out
 * (its text shown once).
 */
export async function copyFiles(urls: string[], pageId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let failed: unknown = null;
  for (const url of new Set(urls)) {
    try {
      out.set(url, await api.copyFile(url, pageId));
    } catch (e) {
      failed ??= e;
    }
  }
  if (failed) toast(errorText(failed));
  return out;
}

/** The blocks (and their children) with every other page's file copied under `pageId`. */
export async function carryFiles<B extends Block>(blocks: B[], pageId: string): Promise<B[]> {
  const urls: string[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (isForeignFile(b.props?.url, pageId)) urls.push(b.props.url as string);
      walk(b.children ?? []);
    }
  };
  walk(blocks);
  if (!urls.length) return blocks;
  const copies = await copyFiles(urls, pageId);
  const rewrite = (list: Block[]): Block[] =>
    list.map((b) => {
      const url = b.props?.url;
      const next = typeof url === 'string' && copies.has(url) ? { ...b, props: { ...b.props, url: copies.get(url)! } } : b;
      return { ...next, children: rewrite(b.children ?? []) };
    });
  return rewrite(blocks) as B[];
}

/** A page's icon or cover value with another page's `file:` copied under `pageId` (unchanged if the copy fails). */
export async function carryFileValue(value: string | null, pageId: string): Promise<string | null> {
  const m = value ? /^file:([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(value) : null;
  if (!m || m[1] === pageId) return value;
  const url = `/api/files/${m[1]}/${m[2]}`;
  const copy = (await copyFiles([url], pageId)).get(url);
  return copy ? `file:${copy.slice('/api/files/'.length)}` : value;
}
