// Files of the load (Plan 8 Task 10, F52): every `ernfile:<sourceKey>` placeholder the transforms
// left (media blocks, files values, icons, covers, comment attachments) is uploaded once from the
// extract's copy (`files/<sha>`, indexed by `files/index.json`) through `POST /api/import/file`,
// under the page that holds it, and swapped for the answer: `url` (`/api/files/<page>/<file>`) in
// blocks and files values, `ref` (`file:<page>/<file>`) in icons and covers. A file is stored once
// per page that holds it (review M4: an address into another page would follow that page's access and
// trash), kept in `map/files.json` by `<page>:<source key>`, so no file is sent twice. The name goes in
// the multipart body with the bytes, never in the query string (review M11: query strings are logged). A file the extract could not copy or the server
// finds too large is reported (`file:failed`, `file:too_large`) and its block becomes the warning
// callout. Task 4's file route takes a page that already exists (F52: the live-page check), so a
// record that creates its page goes first without its files (`pending`) and again once they are up.
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Block } from '@ernation/shared';
import { MigrateError } from '../config';
import { writePrivate } from '../extract/walk';
import type { FileEntry } from '../extract/files';
import type { ReportSink } from '../report-keys';
import { mk } from '../transform/blocks';
import type { LoadRecord } from './plan';

export const FILES_MAP = 'files.json';
const PLACEHOLDER = /^ernfile:([0-9a-f]{64})$/;
const ANY_PLACEHOLDER = /ernfile:([0-9a-f]{64})/g;

export type Uploaded = { page: string; url: string; ref: string };
export type FileState = Uploaded | { fail: 'file:failed' | 'file:too_large' } | 'pending';

/** The source keys of every placeholder in a record. */
export function fileKeys(r: LoadRecord): string[] {
  return [...new Set([...JSON.stringify(r).matchAll(ANY_PLACEHOLDER)].map((m) => m[1]!))];
}

/** The page a record's files belong to (the files route stores each file under one page). */
export function filePage(r: LoadRecord): string | null {
  if (r.kind === 'page' || r.kind === 'row' || r.kind === 'database') return r.id;
  if (r.kind === 'thread') return r.page;
  return null;
}

/** The uploader's view of the server: one multipart call that answers the status and the JSON body. */
export type UploadCall = (path: string, form: FormData) => Promise<{ status: number; body: Record<string, unknown> }>;

/** D1 rows one stored file writes when the route does not say (Task 4 measured 7, + 3 for the multipart size fix). */
export const FILE_ROWS_ASSUMED = 10;

export class FileResolver {
  readonly #dir: string;
  readonly #index: Record<string, FileEntry>;
  readonly #map: Record<string, Uploaded>;
  /** Failures of this run (a re-run tries again: the user may have raised the limit). */
  readonly #failed = new Map<string, 'file:failed' | 'file:too_large'>();
  uploads = 0;

  private constructor(dir: string, index: Record<string, FileEntry>, map: Record<string, Uploaded>) {
    this.#dir = dir;
    this.#index = index;
    this.#map = map;
  }

  static open(dir: string): FileResolver {
    const read = <T>(p: string, empty: T): T => (existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : empty);
    return new FileResolver(dir, read(join(dir, 'files', 'index.json'), {}), read(join(dir, 'map', FILES_MAP), {}));
  }

  /** What is known of a file on `page` without uploading: uploaded, failed for good this run, or still to upload. */
  known(key: string, page: string | null): FileState {
    const up = page === null ? undefined : this.#map[`${page}:${key}`];
    if (up) return up;
    const failed = this.#failed.get(key);
    if (failed) return { fail: failed };
    const entry = this.#index[key];
    if (!entry || 'failed' in entry) return { fail: 'file:failed' };
    if ('too_large' in entry) return { fail: 'file:too_large' };
    if (!existsSync(join(this.#dir, 'files', entry.sha))) return { fail: 'file:failed' };
    return 'pending';
  }

  /**
   * Uploads one file under `page` (once per page): its state after the call (`pending` when the
   * route does not find the page) and the D1 rows the call wrote (the route's `rows_written`, else
   * FILE_ROWS_ASSUMED for a stored file).
   */
  async upload(key: string, page: string, call: UploadCall): Promise<{ state: FileState; rows: number }> {
    const now = this.known(key, page);
    if (now !== 'pending') return { state: now, rows: 0 };
    const entry = this.#index[key] as { sha: string; size: number; name: string; mime: string };
    const bytes = new Uint8Array(await readFile(join(this.#dir, 'files', entry.sha)));
    const form = new FormData();
    form.append('name', entry.name || 'dosya');
    form.append('file', new Blob([bytes], { type: entry.mime || 'application/octet-stream' }), 'file');
    const q = new URLSearchParams({ page, source_key: key });
    const res = await call(`/api/import/file?${q.toString()}`, form);
    this.uploads++;
    const said = res.body.rows_written;
    const rows = typeof said === 'number' && Number.isInteger(said) && said >= 0 ? said : res.status === 201 ? FILE_ROWS_ASSUMED : 0;
    if (res.status === 200 || res.status === 201) {
      const file = res.body.file as { url?: unknown; ref?: unknown } | undefined;
      if (typeof file?.url !== 'string' || typeof file.ref !== 'string') throw new MigrateError('import_bad_response', 'ErNation dosya yanıtı beklenen biçimde değil.');
      const up = { page, url: file.url, ref: file.ref };
      this.#map[`${page}:${key}`] = up;
      await writePrivate(join(this.#dir, 'map', FILES_MAP), `${JSON.stringify(this.#map, null, 2)}\n`);
      return { state: up, rows };
    }
    // The page is not there yet (404), or an upload of this file is still in flight on the server
    // (409 import_file_pending, Task 4): tried again later in the run.
    if (res.status === 404 || (res.status === 409 && res.body.code === 'import_file_pending')) return { state: 'pending', rows };
    const why = res.status === 413 || res.body.code === 'file_too_large' ? 'file:too_large' : 'file:failed';
    this.#failed.set(key, why);
    return { state: { fail: why }, rows };
  }
}

/** The warning callout that stands for a file that did not move (its block id kept). */
function fileNotice(b: Block): Block {
  const name = typeof b.props.name === 'string' && b.props.name !== '' ? ` «${b.props.name}»` : '';
  return mk('callout', b.id, { icon: '⚠️', backgroundColor: 'yellow' }, [{ type: 'text', text: `Bu dosya taşınamadı${name}.`, styles: {} }], b.children);
}

/**
 * The record with every placeholder resolved: an uploaded file's `url` in blocks and files values,
 * its `ref` in icons and covers; a failed file's block becomes the warning callout, its value item
 * and its icon or cover go (each reported on the record's page, by source key); a `pending` file
 * leaves an empty address, no value item and no icon, until the record is sent again.
 */
export function swapFiles(r: LoadRecord, state: (key: string) => FileState, report: ReportSink): LoadRecord {
  const copy = structuredClone(r) as LoadRecord;
  const object = filePage(r) ?? ('id' in r ? r.id : '');
  const look = (v: unknown): FileState | null => {
    const m = typeof v === 'string' ? PLACEHOLDER.exec(v) : null;
    if (!m) return null;
    const s = state(m[1]!);
    if (typeof s === 'object' && 'fail' in s) report.add({ kind: 'dropped', object, what: s.fail, detail: m[1]! });
    return s;
  };
  const blocks = (list: Block[]): Block[] =>
    list.map((b) => {
      const s = look(b.props.url);
      const children = blocks(b.children);
      if (s === null) return { ...b, children };
      if (s === 'pending') return { ...b, props: { ...b.props, url: '' }, children };
      if ('fail' in s) return fileNotice({ ...b, children });
      return { ...b, props: { ...b.props, url: s.url }, children };
    });
  if (copy.kind === 'page' || copy.kind === 'row' || copy.kind === 'database') {
    for (const field of ['icon', 'cover'] as const) {
      const s = look(copy[field]);
      if (s !== null) copy[field] = s !== 'pending' && !('fail' in s) ? s.ref : null;
    }
  }
  if ((copy.kind === 'page' || copy.kind === 'row') && copy.content) copy.content = blocks(copy.content);
  if (copy.kind === 'row') {
    for (const [prop, value] of Object.entries(copy.props)) {
      if (!Array.isArray(value) || !value.some((f) => typeof (f as { url?: unknown })?.url === 'string' && PLACEHOLDER.test((f as { url: string }).url))) continue;
      const kept = value.flatMap((f) => {
        const s = look((f as { url?: unknown }).url);
        if (s === null) return [f];
        return s === 'pending' || 'fail' in s ? [] : [{ ...(f as object), url: s.url }];
      });
      if (kept.length > 0) copy.props[prop] = kept;
      else delete copy.props[prop];
    }
  }
  if (copy.kind === 'thread') for (const c of copy.comments) c.body = blocks(c.body);
  return copy;
}
