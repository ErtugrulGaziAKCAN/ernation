import { isFileUrl } from '../page/icons';

// Which addresses a media block may load or link (Plan 3 Task 9, fix round 1): exactly this
// app's file addresses (`/api/files/<page uuid>/<file uuid>`, not any path under it, which the
// browser would resolve to another route) and https addresses. http is left out: on the https
// app it would be blocked or upgraded anyway.

/** The address a media element may load, or null. */
export function mediaSrc(url: unknown): string | null {
  if (isFileUrl(url)) return url;
  if (typeof url !== 'string' || !/^https:\/\//i.test(url) || /\p{Cc}/u.test(url)) return null;
  try {
    return new URL(url).hostname ? url : null;
  } catch {
    return null;
  }
}

/** An address typed or pasted into a media block's "Bağlantı" field: https only, else null. */
export const typedMediaUrl = (typed: string): string | null => {
  const v = typed.trim();
  return isFileUrl(v) ? null : mediaSrc(v);
};
