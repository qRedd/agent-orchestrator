'use strict';

const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const APP_NAME = 'Agent Orchestrator';
const HOST = '127.0.0.1';
const PORT = Number(process.env.ORCH_PORT || 4747);
const BASE_URL = `http://${HOST}:${PORT}`;
const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;

function isProject(dir) {
  try {
    return fs.existsSync(path.join(dir, 'dist', 'server.js'))
      && JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'agent-orchestrator';
  } catch {
    return false;
  }
}

/** The packaged exe lives inside the project, so walk up until the server build is found. */
function findProjectRoot() {
  let dir = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  for (;;) {
    if (isProject(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const projectRoot = findProjectRoot();
if (projectRoot) {
  app.setPath('userData', process.env.ORCH_DESKTOP_PROFILE || path.join(projectRoot, 'desktop', '.profile'));
}

const quitRequested = process.argv.includes('--quit');
let win = null;
let tray = null;
let server = null; // only set when this app started the server
let startError = '';
let quitting = false;
let stopping = false;
let busy = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dataDir() {
  return process.env.ORCH_DATA_DIR ? path.resolve(process.env.ORCH_DATA_DIR) : path.join(projectRoot, 'data');
}

function request(pathname, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: pathname, headers, timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** 'free' | 'ours' | 'other'. Checked without sending the token to an unknown program. */
async function probePort() {
  const r = await request('/api/health');
  if (r) return r.status === 401 && r.body.includes('orchestrator token') ? 'ours' : 'other';
  return new Promise((resolve) => {
    const socket = require('node:net').connect(PORT, HOST);
    socket.setTimeout(1500, () => { socket.destroy(); resolve('other'); });
    socket.on('connect', () => { socket.destroy(); resolve('other'); });
    socket.on('error', () => resolve('free'));
  });
}

async function activeJobs() {
  try {
    const token = fs.readFileSync(path.join(dataDir(), 'auth-token'), 'utf8').trim();
    const r = await request('/api/health', { 'x-orchestrator-token': token });
    const stats = JSON.parse(r.body).stats;
    return stats.activeCount + stats.pendingCount;
  } catch {
    return 0;
  }
}

function findNode() {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir.trim().replace(/^"|"$/g, ''), 'node.exe');
    if (fs.existsSync(exe)) return exe;
  }
  const fallback = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe');
  return fs.existsSync(fallback) ? fallback : null;
}

/** Starts the server, or connects to one that is already running. Throws a readable message on failure. */
async function ensureServer() {
  const state = await probePort();
  if (quitting || state === 'ours') return;
  if (state === 'other') throw new Error(`Port ${PORT} is used by another program. Close it and try again.`);

  const node = findNode();
  if (!node) throw new Error('Node.js was not found on this computer.');

  fs.mkdirSync(dataDir(), { recursive: true });
  const logPath = path.join(dataDir(), 'desktop-server.log');
  // Keep the log of the previous run: after a crash, that is the one that explains it.
  try { fs.renameSync(logPath, path.join(dataDir(), 'desktop-server.prev.log')); } catch { /* first run */ }
  const log = fs.openSync(logPath, 'w');
  let child;
  try {
    // The IPC channel carries the shutdown request; Windows has no graceful SIGTERM.
    child = spawn(node, [path.join(projectRoot, 'dist', 'server.js')], {
      cwd: projectRoot,
      env: process.env,
      stdio: ['ignore', log, log, 'ipc'],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(log);
  }
  server = child;
  let ended = false;
  const onEnd = () => {
    if (ended) return;
    ended = true;
    if (server === child) server = null;
    updateTray();
    if (!stopping && !busy) showError('The server stopped unexpectedly.');
  };
  child.on('error', onEnd);
  child.on('exit', onEnd);

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (ended) throw new Error(`The server could not start. Details in:\n${logPath}`);
    if ((await probePort()) === 'ours') return;
    await sleep(200);
  }
  await stopServer();
  throw new Error(`The server did not respond in time. Details in:\n${logPath}`);
}

async function stopServer() {
  const child = server;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return; // no 'exit' event would come any more
  stopping = true;
  try {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    if (child.exitCode === null && child.connected) child.send('shutdown', () => {});
    const result = await Promise.race([exited, sleep(STOP_TIMEOUT_MS).then(() => 'timeout')]);
    if (result === 'timeout' && child.exitCode === null) {
      await new Promise((resolve) => {
        const k = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
        k.on('close', resolve);
        k.on('error', resolve);
      });
    }
    if (server === child) server = null;
  } finally {
    stopping = false;
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function showPage(title, text) {
  if (!win || win.isDestroyed()) return;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${APP_NAME}</title>
<style>html{color-scheme:dark}body{margin:0;height:100vh;display:grid;place-content:center;gap:8px;padding:24px;box-sizing:border-box;background:#000;color:#F2F3F4;-webkit-app-region:drag;font:14px/1.5 "Segoe UI",sans-serif}h1{margin:0;font-size:20px}p{margin:0;color:#AEB3BA;white-space:pre-wrap;max-width:60ch}</style>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></html>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
}

function showError(message) {
  if (quitting) return;
  startError = message;
  updateTray();
  showPage('The orchestrator is not running', `${message}\n\nRight-click the icon next to the clock and choose “Restart server”.`);
  showWindow();
}

async function startAndLoad() {
  if (busy || quitting) return;
  busy = true;
  startError = '';
  updateTray();
  try {
    showPage('Starting…', 'Preparing the orchestrator.');
    await ensureServer();
    if (win && !win.isDestroyed()) await win.loadURL(BASE_URL).catch(() => {});
  } catch (err) {
    showError(err.message);
  } finally {
    busy = false;
    updateTray();
  }
}

let asking = false;

/** One question at a time: a second click while it is open counts as "no". */
async function confirmInterrupt(action) {
  if (asking) return false;
  asking = true;
  try {
    return await askInterrupt(action);
  } finally {
    asking = false;
  }
}

async function askInterrupt(action) {
  const count = await activeJobs();
  if (count === 0) return true;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: APP_NAME,
    message: count === 1 ? 'One request is still running.' : `${count} requests are still running.`,
    detail: `If you choose “${action}”, they will be interrupted.`,
    buttons: [action, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
}

async function restartServer() {
  if (busy || quitting) return;
  if (server) {
    if (!(await confirmInterrupt('Restart')) || busy || quitting) return;
    busy = true;
    updateTray();
    try {
      await stopServer();
    } finally {
      busy = false;
    }
  }
  await startAndLoad();
}

async function quitApp() {
  if (quitting) return;
  if (server && !(await confirmInterrupt('Quit'))) return;
  if (quitting) return;
  quitting = true;
  updateTray();
  await stopServer();
  app.quit();
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 390,
    minHeight: 520,
    title: APP_NAME,
    icon: path.join(projectRoot, 'assets', 'agent-orchestrator.ico'),
    backgroundColor: '#000000',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#000000', symbolColor: '#F2F3F4', height: 36 },
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.on('page-title-updated', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  // Windows is shutting down or signing out: before-quit is not emitted.
  win.on('session-end', () => { if (server && server.connected) server.send('shutdown', () => {}); });

  const wc = win.webContents;
  // The page's theme-color meta tag drives the title bar, so it follows the light/dark switch.
  wc.on('did-change-theme-color', (_e, color) => {
    if (!win || win.isDestroyed()) return;
    const bar = /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#000000';
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(bar.slice(i, i + 2), 16));
    const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 128;
    win.setTitleBarOverlay({ color: bar, symbolColor: light ? '#1A1C1F' : '#F2F3F4', height: 36 });
    win.setBackgroundColor(bar);
  });
  const isOwn = (url) => { try { return new URL(url).origin === BASE_URL; } catch { return false; } };
  wc.on('will-navigate', (e, url) => { if (!isOwn(url)) e.preventDefault(); });
  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) setImmediate(() => shell.openExternal(url));
    return { action: 'deny' };
  });
}

function updateTray() {
  if (!tray) return;
  const status = quitting ? 'Quitting…'
    : busy ? 'Starting…'
    : startError ? 'Server stopped'
    : server ? 'Server running'
    : 'Connected to a server started separately';
  tray.setToolTip(`${APP_NAME}: ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${APP_NAME}`, click: showWindow },
    { label: status, enabled: false },
    { type: 'separator' },
    { label: 'Restart server', enabled: !busy && !quitting && Boolean(server || startError), click: () => void restartServer() },
    { type: 'separator' },
    { label: 'Quit', enabled: !quitting, click: () => void quitApp() },
  ]));
}

if (!projectRoot) {
  app.whenReady().then(() => {
    dialog.showErrorBox(APP_NAME, 'Cannot find the server. The app must stay in the agent-orchestrator project folder.');
    app.quit();
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit(); // the running instance receives 'second-instance'
} else if (quitRequested) {
  app.quit(); // nothing is running
} else {
  app.on('second-instance', (_e, argv) => {
    if (argv.includes('--quit')) void quitApp();
    else showWindow();
  });
  app.on('window-all-closed', () => {});
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    void quitApp();
  });
  app.whenReady().then(() => {
    app.setAppUserModelId('local.agent-orchestrator.desktop');
    Menu.setApplicationMenu(null);
    const allowed = (permission) => permission === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed(permission));
    createWindow();
    tray = new Tray(nativeImage.createFromPath(path.join(projectRoot, 'assets', 'agent-orchestrator.ico')));
    tray.on('click', showWindow);
    void startAndLoad();
  });
}
