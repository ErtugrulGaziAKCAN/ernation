'use strict';

// Which site the window shows, and what happens to every other URL.
// The window only ever holds the app's own origin: web and mail links go to
// the system browser, anything else (file:, javascript:, data:) is refused.

const DEFAULT_ORIGIN = 'https://ernation.chairman-atlas.workers.dev';

function parse(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The app's origin: ERNATION_URL when it names a local dev server
 * (http://localhost:<port>) or a Workers preview (https://<name>.workers.dev),
 * else the live site.
 */
function appOrigin(env = process.env) {
  const url = parse((env && env.ERNATION_URL) || '');
  if (!url || url.username || url.password) return DEFAULT_ORIGIN;
  const local = url.protocol === 'http:' && url.hostname === 'localhost' && url.port !== '';
  const workers = url.protocol === 'https:' && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.workers\.dev$/.test(url.hostname);
  return local || workers ? url.origin : DEFAULT_ORIGIN;
}

/** 'app' for the app's own origin, 'external' for other http(s) and mailto links, 'blocked' for the rest. */
function classify(value, origin) {
  const url = parse(value);
  if (!url) return 'blocked';
  if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin) return 'app';
  if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') return 'external';
  return 'blocked';
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_PATH = new RegExp(`^/api/files/${UUID}/${UUID}$`);

/**
 * Where a link the page opens in a new window goes: 'file' for one of the app's uploaded files
 * (a PDF's "Aç"), shown in a window of its own so the app stays where it was; otherwise what
 * `classify` says ('app' loads in the window, 'external' goes to the browser, 'blocked').
 */
function windowOpenTarget(value, origin) {
  const kind = classify(value, origin);
  if (kind !== 'app') return kind;
  return FILE_PATH.test(parse(value).pathname) ? 'file' : 'app';
}

/**
 * Where a file window (windowOpenTarget 'file') may go: 'stay' for another of the app's files,
 * 'main' for any other app page (it opens in the main window, and the file window closes),
 * 'external' for other sites and mail (the system browser), 'blocked' for the rest.
 */
function fileWindowNavigation(value, origin) {
  const kind = windowOpenTarget(value, origin);
  if (kind === 'file') return 'stay';
  return kind === 'app' ? 'main' : kind;
}

/** True for the key press that closes a file window: Cmd+W on a Mac, Ctrl+W elsewhere. */
function isCloseShortcut(input, mac) {
  if (!input || input.type !== 'keyDown' || String(input.key).toLowerCase() !== 'w' || input.shift || input.alt) return false;
  return mac ? !!input.meta && !input.control : !!input.control && !input.meta;
}

module.exports = { DEFAULT_ORIGIN, appOrigin, classify, fileWindowNavigation, isCloseShortcut, windowOpenTarget };
