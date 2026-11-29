'use strict';

// ErNation desktop: a thin shell around the web app. The window shows only
// the app's own origin (src/urls.js); every other link opens in the system
// browser. The shell updates itself from the public repo's GitHub Releases
// (src/updates.js): check 10 s after launch and hourly, download and verify
// in the background, then the web app's update bar offers "Restart and update".

const { app, BrowserWindow, Menu, ipcMain, nativeTheme, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { appOrigin, classify } = require('./urls');
const { checkUpdate, downloadUpdate, downloadBackoffMs, bundlePath, pruneUpdateLeftovers, prepareInstall } = require('./updates');
const { tmpdir } = require('node:os');

const ORIGIN = appOrigin(process.env);
const isMac = process.platform === 'darwin';

let win = null;
let update = { status: 'idle' };
let prepared = null; // { candidate, download } once the new version is downloaded and verified
let refreshing = false;
let downloadFailures = 0;
let retryDownloadAt = 0; // after failed downloads the hourly check waits: 1 h, 2 h, 4 h … 24 h

function push() {
  if (!win || win.isDestroyed()) return;
  const { status, version, notes, message } = update;
  win.webContents.send('update:state', { status, version, notes, message });
}

async function dropPrepared() {
  if (prepared) await fs.promises.rm(prepared.download.directory, { recursive: true, force: true }).catch(() => {});
  prepared = null;
}

/**
 * Checks GitHub and downloads a newer version. With a version already
 * prepared the check is quiet: the bar keeps showing 'ready' unless an even
 * newer version turns up. A manual check (update:check) skips the backoff.
 */
async function refreshUpdate({ manual = false } = {}) {
  if (!app.isPackaged || refreshing || update.status === 'installing') return update;
  if (!manual && Date.now() < retryDownloadAt) return update;
  refreshing = true;
  if (!prepared) {
    update = { status: 'checking' };
    push();
  }
  let downloading = false;
  try {
    const candidate = await checkUpdate(app.getVersion());
    if (!candidate) {
      await dropPrepared();
      update = { status: 'idle' };
    } else if (!prepared || prepared.candidate.version !== candidate.version) {
      await dropPrepared();
      update = { status: 'downloading', version: candidate.version, notes: candidate.notes };
      push();
      downloading = true;
      const download = await downloadUpdate(candidate);
      prepared = { candidate, download };
      downloadFailures = 0;
      retryDownloadAt = 0;
      update = { status: 'ready', version: candidate.version, notes: candidate.notes };
    }
  } catch (error) {
    if (downloading) {
      downloadFailures += 1;
      retryDownloadAt = Date.now() + downloadBackoffMs(downloadFailures);
    }
    // A prepared version stays offered; otherwise the bar stays hidden (no version) until a later check.
    if (!prepared) update = { status: 'error', message: error.message };
  } finally {
    refreshing = false;
  }
  push();
  return update;
}

/** Old update leftovers: a finished Windows handoff in the temp dir, a macOS stage next to the bundle. */
function pruneLeftovers() {
  const places = [{ dir: tmpdir(), prefix: 'ernation-update-' }];
  if (isMac) places.push({ dir: path.dirname(bundlePath(app.getAppPath())), prefix: '.ernation-update-' });
  pruneUpdateLeftovers(places).catch(() => {});
}

async function installUpdate() {
  if (!app.isPackaged || update.status !== 'ready' || !prepared) return update;
  const { candidate, download } = prepared;
  update = { status: 'installing', version: candidate.version };
  push();
  try {
    await prepareInstall(download, candidate, app.getAppPath());
    // macOS has unpacked the bundle next to the app; the Windows installer still reads its exe.
    if (isMac) await fs.promises.rm(download.directory, { recursive: true, force: true }).catch(() => {});
    prepared = null;
    app.quit();
  } catch (error) {
    await dropPrepared();
    // The version is kept so the bar can say the install failed.
    update = { status: 'error', version: candidate.version, message: error.message };
    push();
  }
  return update;
}

/** Only the app's own page may use the bridge. */
function fromApp(event) {
  const frame = event.senderFrame;
  return !!frame && classify(frame.url, ORIGIN) === 'app';
}

ipcMain.handle('update:check', (event) => (fromApp(event) ? refreshUpdate({ manual: true }) : null));
ipcMain.handle('update:install', (event) => (fromApp(event) ? installUpdate() : null));

function openOutside(url) {
  shell.openExternal(url).catch(() => {});
}

function guard(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    const kind = classify(url, ORIGIN);
    if (kind === 'external') openOutside(url);
    // The web app has its own tabs; an app link asked for a new window opens here.
    else if (kind === 'app') contents.loadURL(url);
    return { action: 'deny' };
  });
  const onNavigate = (event, legacyUrl) => {
    if (event.isMainFrame === false) return;
    const url = event.url || legacyUrl;
    const kind = classify(url, ORIGIN);
    if (kind === 'app') return;
    event.preventDefault();
    if (kind === 'external') openOutside(url);
  };
  contents.on('will-navigate', onNavigate);
  // A server redirect to another site (Google sign-in) goes to the browser too.
  contents.on('will-redirect', onNavigate);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'ErNation',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#191919' : '#ffffff',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    autoHideMenuBar: !isMac,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // The sandboxed preload can only require 'electron': it gets the origin and version here.
      additionalArguments: [`--ernation-origin=${ORIGIN}`, `--ernation-version=${app.getVersion()}`],
    },
  });
  guard(win.webContents);
  // A reload or a navigation starts a new page: give it the current update state.
  win.webContents.on('dom-ready', push);
  // Offline at launch: try again every 10 s until the site answers.
  win.webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.loadURL(classify(url, ORIGIN) === 'app' ? url : `${ORIGIN}/`);
    }, 10000);
  });
  win.on('closed', () => { win = null; });
  win.loadURL(`${ORIGIN}/`);
}

function buildMenu() {
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : [{ label: 'File', submenu: [{ role: 'quit' }] }]),
    { role: 'editMenu' },
    { role: 'viewMenu' },
    // No Close item: ⌘W / Ctrl+W close a tab in the web app, not the window.
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : [])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);

function lockDownSession() {
  const ses = session.defaultSession;
  const allowed = (origin, permission) => PERMISSIONS.has(permission) && classify(origin || '', ORIGIN) === 'app';
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowed(details.requestingUrl || contents.getURL(), permission));
  });
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => allowed(requestingOrigin, permission));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('app.ernation.desktop');
    lockDownSession();
    buildMenu();
    createWindow();
    if (app.isPackaged) {
      pruneLeftovers();
      setTimeout(() => refreshUpdate(), 10 * 1000).unref();
      setInterval(() => refreshUpdate(), 60 * 60 * 1000).unref();
    }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  // The session cookie lives in the persistent default session; write it out before quitting.
  app.on('before-quit', () => { session.defaultSession.cookies.flushStore().catch(() => {}); });
  app.on('will-quit', () => { if (prepared) fs.rmSync(prepared.download.directory, { recursive: true, force: true }); });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
