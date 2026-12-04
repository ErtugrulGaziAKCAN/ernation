'use strict';

// ErNation desktop: a thin shell around the web app. The window shows only
// the app's own origin (src/urls.js); every other link opens in the system
// browser. The shell updates itself from the public repo's GitHub Releases
// (src/updates.js): check 10 s after launch and hourly, download and verify
// in the background, then the web app's update bar offers "Restart and update".
// Google sign-in runs in the system browser (Google refuses embedded windows)
// and comes back as ernation://auth with a one-time code, or with the refusal
// code when the browser sign-in failed; only the latest attempt can finish
// (src/signin.js, src/handoff.js).

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { appOrigin, classify, fileWindowNavigation, isCloseShortcut, windowOpenTarget } = require('./urls');
const { menuTemplate } = require('./menu');
const { onWillPreventUnload, updateAfterStay } = require('./unload');
const { createDownloadHandler } = require('./downloads');
const { permissionAllowed } = require('./permissions');
const { bringToFront } = require('./focus');
const { handoffUrlIn } = require('./handoff');
const { createSignIn } = require('./signin');
const { checkUpdate, downloadUpdate, downloadBackoffMs, bundlePath, pruneUpdateLeftovers, prepareInstall } = require('./updates');
const { tmpdir } = require('node:os');

const ORIGIN = appOrigin(process.env);
const isMac = process.platform === 'darwin';

let win = null;
let update = { status: 'idle' };
let prepared = null; // { candidate, download } once the new version is downloaded and verified
let handedOver = null; // the candidate whose install waits for this app to exit (a restart the user stayed out of)
let refreshing = false;
let downloadFailures = 0;
let retryDownloadAt = 0; // after failed downloads the hourly check waits: 1 h, 2 h, 4 h … 24 h
let started = false; // the first window exists; ernation:// links before that wait in `arrived`
const arrived = [];
// Google sign-in in the system browser: only the latest attempt can sign the app in.
const signIn = createSignIn({
  origin: ORIGIN,
  openExternal: (url) => shell.openExternal(url),
  post: (p, body) =>
    session.defaultSession.fetch(`${ORIGIN}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include',
    }),
});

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
  if (!app.isPackaged || refreshing || update.status === 'installing' || handedOver) return update;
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
  if (!app.isPackaged || update.status !== 'ready') return update;
  // The install was handed over already and the quit was stayed (unsynced edits): quit again.
  if (handedOver) {
    update = { status: 'installing', version: handedOver.version };
    push();
    app.quit();
    return update;
  }
  if (!prepared) return update;
  const { candidate, download } = prepared;
  update = { status: 'installing', version: candidate.version };
  push();
  try {
    await prepareInstall(download, candidate, app.getAppPath());
    // macOS has unpacked the bundle next to the app; the Windows installer still reads its exe.
    if (isMac) await fs.promises.rm(download.directory, { recursive: true, force: true }).catch(() => {});
    prepared = null;
    handedOver = candidate;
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
ipcMain.handle('auth:google', (event) => (fromApp(event) ? signIn.start() : null));
ipcMain.handle('auth:google-cancel', (event) => (fromApp(event) ? signIn.cancel() : null));
// A system notification's click (Plan 6 Task 7): the app's window comes to the front.
ipcMain.handle('window:focus', (event) => (fromApp(event) ? bringToFront(win) : null));

/** An ernation:// link from the OS (open-url, launch or second-instance argv). */
function receiveHandoff(url) {
  if (!started) {
    if (arrived.length < 5) arrived.push(url);
    return;
  }
  redeemHandoff(url);
}

/**
 * A hand-back from the browser for the pending sign-in (src/signin.js): the
 * window comes to the front and loads the app once the code is redeemed (the
 * request goes through the window's session, so its Set-Cookie lands in the
 * app's cookie jar), or the sign-in page with the browser's refusal. Any other
 * link (another site, an abandoned or expired attempt) is left alone.
 */
async function redeemHandoff(url) {
  const action = signIn.accept(url);
  if (action.kind === 'ignore') return;
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.focus();
  const target = await signIn.target(action);
  if (!win || win.isDestroyed()) return;
  win.loadURL(`${ORIGIN}${target}`);
}

function openOutside(url) {
  shell.openExternal(url).catch(() => {});
}

/** The hardened page settings of every window (no Node, isolated, sandboxed). */
function webPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    // The sandboxed preload can only require 'electron': it gets the origin and version here.
    additionalArguments: [`--ernation-origin=${ORIGIN}`, `--ernation-version=${app.getVersion()}`],
  };
}

/**
 * A window for one of the app's uploaded files (a PDF's "Aç"): the same session (its sign-in
 * cookie) and settings as the app, the title "ErNation", and Cmd/Ctrl+W closes it; it only ever
 * shows the app's files (guardFileWindow). The app's window stays where it was.
 */
function fileWindowOptions() {
  return {
    width: 1000,
    height: 820,
    title: 'ErNation',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#191919' : '#ffffff',
    autoHideMenuBar: !isMac,
    ...(isMac ? {} : { icon: path.join(__dirname, '..', 'build', 'icon.png') }),
    webPreferences: webPreferences(),
  };
}

/**
 * A file window's links: another of the app's files opens there (a new window for a new-window
 * link); any other app page opens in the main window, which comes to the front, and the file
 * window closes; other sites go to the system browser; anything else is refused.
 */
function guardFileWindow(child) {
  const contents = child.webContents;
  const toMain = (url) => {
    if (!win || win.isDestroyed()) createWindow();
    win.loadURL(url);
    if (win.isMinimized()) win.restore();
    win.focus();
    if (!child.isDestroyed()) child.close();
  };
  contents.on('did-create-window', (grandchild) => setUpFileWindow(grandchild));
  contents.setWindowOpenHandler(({ url }) => {
    const where = fileWindowNavigation(url, ORIGIN);
    if (where === 'stay') return { action: 'allow', overrideBrowserWindowOptions: fileWindowOptions() };
    if (where === 'main') toMain(url);
    else if (where === 'external') openOutside(url);
    return { action: 'deny' };
  });
  const onNavigate = (event, legacyUrl) => {
    if (event.isMainFrame === false) return;
    const url = event.url || legacyUrl;
    const where = fileWindowNavigation(url, ORIGIN);
    if (where === 'stay') return;
    event.preventDefault();
    if (where === 'main') toMain(url);
    else if (where === 'external') openOutside(url);
  };
  contents.on('will-navigate', onNavigate);
  contents.on('will-redirect', onNavigate);
}

function setUpFileWindow(child) {
  guardFileWindow(child);
  // The PDF viewer would name the window after the file's id; it keeps the app's name.
  child.on('page-title-updated', (event) => event.preventDefault());
  const close = (event, input) => {
    if (!isCloseShortcut(input, isMac)) return;
    event.preventDefault();
    if (!child.isDestroyed()) child.close();
  };
  child.webContents.on('before-input-event', close);
  // The PDF viewer runs in a guest page of its own: its keys reach that page, not the window's.
  const onContents = (_event, contents) => {
    if (contents.hostWebContents === child.webContents) contents.on('before-input-event', close);
  };
  app.on('web-contents-created', onContents);
  child.on('closed', () => app.removeListener('web-contents-created', onContents));
}

function guard(contents) {
  contents.on('did-create-window', (child) => setUpFileWindow(child));
  contents.setWindowOpenHandler(({ url }) => {
    const kind = windowOpenTarget(url, ORIGIN);
    if (kind === 'file') return { action: 'allow', overrideBrowserWindowOptions: fileWindowOptions() };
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
    // Windows and Linux show it in the title bar and taskbar; macOS takes the bundle's icon.icns.
    ...(isMac ? {} : { icon: path.join(__dirname, '..', 'build', 'icon.png') }),
    webPreferences: webPreferences(),
  });
  guard(win.webContents);
  // The page refuses to unload while edits are unsynced (its beforeunload): ask, as a browser would.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = onWillPreventUnload(event, { win, locale: app.getLocale(), showMessageBoxSync: (w, o) => dialog.showMessageBoxSync(w, o) });
    // Stayed during "Restart to update": the quit is cancelled, the bar offers the restart again (N5).
    if (choice === 'stay' && update.status === 'installing') {
      update = updateAfterStay(update, handedOver?.notes);
      push();
    }
  });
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
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(isMac)));
}

/** The folders no page may be granted (permissions.js `sensitivePath`), for this platform. */
function sensitiveRoots() {
  const home = app.getPath('home');
  if (process.platform === 'win32') {
    const env = process.env;
    return {
      path: path.win32,
      exact: [home, path.win32.dirname(home)],
      under: [app.getPath('appData'), app.getPath('userData'), path.win32.join(home, 'AppData'), env.SystemRoot || env.windir || 'C:\\Windows', env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData].filter(Boolean),
    };
  }
  return {
    path: path.posix,
    exact: [home, path.posix.dirname(home), '/Volumes', '/media', '/mnt'],
    under: [app.getPath('appData'), app.getPath('userData'), path.posix.join(home, 'Library'), path.posix.join(home, '.config'), '/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private', '/var', '/opt', '/proc', '/sys', '/dev', '/boot', '/root'],
  };
}

function lockDownSession() {
  const ses = session.defaultSession;
  const roots = sensitiveRoots();
  const asContents = (c) => (c && !c.isDestroyed() ? { id: c.id, url: c.getURL() } : null);
  const mainContents = () => (win && !win.isDestroyed() ? asContents(win.webContents) : null);
  // The plain permissions for the app's origin; `fileSystem` only for the main window and a writable
  // folder the owner picked that is not a sensitive one (permissions.js; Plan 9 Task 7, review F3).
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permissionAllowed({ permission, origin: ORIGIN, contents: asContents(contents), mainContents: mainContents(), details: details || {}, roots }));
  });
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const d = { ...(details || {}), requestingUrl: (details && details.requestingUrl) || (permission === 'fileSystem' ? '' : requestingOrigin) };
    return permissionAllowed({ permission, origin: ORIGIN, contents: asContents(contents), mainContents: mainContents(), details: d, roots });
  });
  // A file a page saves (a chart's PNG or SVG, the PDF viewer's Save): a Save dialog over its window.
  ses.on('will-download', createDownloadHandler({
    downloads: () => app.getPath('downloads'),
    locale: () => app.getLocale(),
    fromWebContents: (contents) => BrowserWindow.fromWebContents(contents),
    showSaveDialog: (w, o) => dialog.showSaveDialog(w, o),
  }));
}

/** ernation:// opens this app: the bundle's Info.plist and the installer declare it; this keeps the OS pointed here. */
function registerProtocol() {
  if (app.isPackaged) app.setAsDefaultProtocolClient('ernation');
  // A dev run (`electron .`) on Windows or Linux: the OS must start electron with the app path.
  // macOS cannot pass arguments that way, so a dev run there leaves the packaged app registered.
  else if (!isMac && process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('ernation', process.execPath, [path.resolve(process.argv[1])]);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerProtocol();
  // macOS hands the link over by event, also on a cold start (before ready); Windows and Linux in argv.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    receiveHandoff(url);
  });
  const atLaunch = handoffUrlIn(process.argv);
  if (atLaunch) receiveHandoff(atLaunch);

  app.on('second-instance', (_event, argv) => {
    const url = handoffUrlIn(argv);
    if (url) receiveHandoff(url);
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('app.ernation.desktop');
    // About ErNation shows the shell version, so a self-update is visible there.
    app.setAboutPanelOptions({ applicationName: 'ErNation', applicationVersion: app.getVersion(), copyright: 'GPL-3.0' });
    lockDownSession();
    buildMenu();
    createWindow();
    started = true;
    for (const url of arrived.splice(0)) redeemHandoff(url);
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
