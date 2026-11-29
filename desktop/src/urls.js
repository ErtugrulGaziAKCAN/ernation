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

module.exports = { DEFAULT_ORIGIN, appOrigin, classify };
