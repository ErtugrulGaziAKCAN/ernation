import { ApiError, setUnauthorized } from '../api';
import { errorText, messages } from '../i18n';
import { treeWorkspace } from '../shell/tree-store';

// Uploads of a page's files (Plan 3 Task 8's POST /api/files): media blocks (BlockNote's
// `uploadFile`), page icons and covers. The raw bytes are the body, the browser sets
// Content-Length; the answer's `url` (/api/files/<page>/<file>) is what a block or an icon keeps.
// A file over the workspace's per-file limit (`max_file_mb`) is refused here already, with the
// server's own `file_too_large` text, so no bytes travel for nothing. A failure is an Error whose
// message is the server code's text in the interface language.

const MB = 1024 * 1024;
const DEFAULT_MAX_MB = 20;

export class UploadError extends Error {}

/**
 * Blocks whose upload the file panel started (MediaPanel): it shows a failure itself. Any other
 * upload of a block (a file dropped or pasted into the page) is reported by PageEditor's hook.
 */
export const panelUploads = new Set<string>();

/** The per-file limit in MB, from the workspace settings in the tree. */
export const maxFileMb = () => treeWorkspace()?.max_file_mb ?? DEFAULT_MAX_MB;

/**
 * Uploads `file` to `pageId`; resolves to its address, `/api/files/<page>/<file>`. `forComment`:
 * a comment's attachment (Plan 6 Task 4), which the `comment` level may upload (`for=comment`).
 */
export async function uploadFile(pageId: string, file: File, opts: { forComment?: boolean } = {}): Promise<string> {
  const max = maxFileMb();
  if (file.size > max * MB) throw new UploadError(errorText(new ApiError(413, '', 'file_too_large', { max })));
  let res: Response;
  try {
    const purpose = opts.forComment ? '&for=comment' : '';
    res = await fetch(`/api/files?page=${encodeURIComponent(pageId)}${purpose}&name=${encodeURIComponent(file.name || 'dosya')}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
  } catch {
    throw new UploadError(messages().offline);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // an empty or non-JSON body: only the status speaks
  }
  if (res.status === 401) setUnauthorized();
  const body = (data && typeof data === 'object' ? data : {}) as { file?: { url?: unknown }; code?: unknown; params?: unknown; error?: unknown };
  if (res.status !== 201 || typeof body.file?.url !== 'string') {
    const code = typeof body.code === 'string' ? body.code : res.status === 413 ? 'file_too_large' : 'invalid_file';
    const params = body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>) : code === 'file_too_large' ? { max } : null;
    throw new UploadError(errorText(new ApiError(res.status, '', code, params, typeof body.error === 'string' ? body.error : null)));
  }
  return body.file.url;
}
