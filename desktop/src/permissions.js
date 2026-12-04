'use strict';

// What a page may use (main.js's setPermissionRequestHandler / setPermissionCheckHandler). The
// plain permissions (clipboard, notifications, full screen) go to the app's own origin only.
// `fileSystem` (Plan 9 Task 7: the whole-workspace export writes its ZIP parts into a folder the
// owner picks with showDirectoryPicker) is narrower (review round 1, F3): only the app's main
// window, its top document and the requesting frame on the app's origin (no cross-origin frame,
// no empty requesting URL), a directory, writable access, and never a folder Chromium would call
// sensitive (home, the filesystem root, app data, system folders): Electron routes that check to
// these handlers too, so a blanket yes would lift Chromium's own block. Refused, the page falls
// back to one Save dialog per part.

const { classify } = require('./urls');

const PLAIN = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);

/** A path as compared here: resolved (no `..`), without a trailing separator, case-folded where the file system ignores case. */
function key(p, pathImpl) {
  const resolved = pathImpl.resolve(p);
  const root = pathImpl.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return trimmed.toLowerCase();
}

/**
 * Whether `p` is a folder no page may be granted: a filesystem or drive root, one of `roots.exact`
 * (home, the folder of the users' homes, the volumes folder) or anything under `roots.under`
 * (app data, Library, system folders). `roots.path` is the platform's path module.
 */
function sensitivePath(p, roots) {
  const pathImpl = roots.path;
  if (typeof p !== 'string' || !p || !pathImpl.isAbsolute(p)) return true;
  const k = key(p, pathImpl);
  if (k === key(pathImpl.parse(pathImpl.resolve(p)).root, pathImpl)) return true;
  if ((roots.exact || []).some((e) => key(e, pathImpl) === k)) return true;
  const sep = pathImpl.sep;
  return (roots.under || []).some((u) => {
    const base = key(u, pathImpl);
    return k === base || k.startsWith(base.endsWith(sep) ? base : base + sep);
  });
}

/** An `{ url }` (a webContents' current URL) on the app's origin. */
const onApp = (contents, origin) => !!contents && classify(contents.url || '', origin) === 'app';

/**
 * Whether `permission` is allowed. `origin`: the app's origin; `contents` / `mainContents`: the asking
 * webContents and the main window's (each `{ id, url }`); `details`: Electron's request or check
 * details; `roots`: the sensitive folders (`sensitivePath`).
 */
function permissionAllowed({ permission, origin, contents, mainContents, details = {}, roots }) {
  const requesting = details.requestingUrl;
  if (PLAIN.has(permission)) return classify(requesting || (contents && contents.url) || '', origin) === 'app';
  if (permission !== 'fileSystem') return false;
  if (!requesting || classify(requesting, origin) !== 'app') return false;
  if (details.embeddingOrigin) return false;
  if (!contents || !mainContents || contents.id !== mainContents.id || !onApp(contents, origin)) return false;
  if (details.isDirectory !== true || details.fileAccessType !== 'writable') return false;
  return !sensitivePath(details.filePath, roots);
}

module.exports = { permissionAllowed, sensitivePath };
