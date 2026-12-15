// Finanças for the PC (Electron). Opens the app in its own window and keeps it in the tray.
// If the Finanças server is already running on this PC (Docker), the window shows it.
// Otherwise the app runs the same server itself, with the database in the user's data folder,
// so the phone keeps working through the same address (Tailscale, Wi-Fi).
const { app, BrowserWindow, Tray, Menu, shell, dialog, session, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { autoUpdater } = require('electron-updater');

const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'public', 'icons', 'icon-512.png');
let win = null;
let tray = null;
let quitting = false;
let server = null; // the internal server, when this app runs it
let appUrl = null;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => show());

// ---------- settings (config.json in the user's data folder) ----------
const configFile = () => path.join(app.getPath('userData'), 'config.json');
function loadConfig() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { /* first run */ }
  const defaults = {
    modo: 'auto', // auto: use the server already running on this PC, else run its own · interno · externo
    endereco: 'http://localhost:8080',
    porta: 8080,
    senha: crypto.randomBytes(9).toString('base64url'), // password for the phone and other devices
  };
  const merged = { ...defaults, ...c };
  if (JSON.stringify(merged) !== JSON.stringify(c)) saveConfig(merged);
  return merged;
}
function saveConfig(c) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(c, null, 2));
}

async function answers(url) {
  try {
    const r = await fetch(new URL('/api/health', url), { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

// pdftotext for PDF bills: shipped with the Windows installer (resources/poppler).
function addPoppler() {
  for (const dir of [path.join(process.resourcesPath || '', 'poppler'), path.join(__dirname, 'vendor', 'poppler')]) {
    const bin = ['Library/bin', 'bin', '.'].map((d) => path.join(dir, d)).find((d) => fs.existsSync(path.join(d, process.platform === 'win32' ? 'pdftotext.exe' : 'pdftotext')));
    if (bin) { process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`; return; }
  }
}

// Optional settings for the internal server (GMAIL_EMAIL, GMAIL_SENHA_APP, ANTHROPIC_API_KEY…)
// in a .env file in the data folder, the same format as the project's .env.
function loadEnv(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

async function startInternal(cfg) {
  const data = app.getPath('userData');
  loadEnv(path.join(data, '.env'));
  process.env.DB_FILE = process.env.DB_FILE || path.join(data, 'dados', 'financas.db');
  process.env.BACKUP_DIR = process.env.BACKUP_DIR || path.join(data, 'backups');
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  addPoppler();
  const { startServer } = await import(pathToFileURL(path.join(ROOT, 'server', 'app.js')).href);
  try {
    // Open to the network on the usual port so the phone can use it too.
    server = await startServer({ port: cfg.porta, host: '0.0.0.0', password: cfg.senha });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    server = await startServer({ port: 0, host: '127.0.0.1', password: cfg.senha }); // only this PC
  }
  const url = `http://127.0.0.1:${server.port}`;
  // Log this window in by itself: no password on the PC.
  await session.defaultSession.cookies.set({
    url, name: 'fin_sess', value: server.auth.newToken(), httpOnly: true, sameSite: 'lax',
    expirationDate: Math.floor(Date.now() / 1000) + 90 * 86400,
  });
  return url;
}

async function resolveUrl(cfg) {
  if (cfg.modo !== 'interno' && await answers(cfg.endereco)) return cfg.endereco;
  if (cfg.modo === 'externo') {
    dialog.showErrorBox('Finanças', `O Finanças não respondeu em ${cfg.endereco}. Confira se o Docker está ligado, ou mude "modo" para "auto" em ${configFile()}.`);
  }
  return startInternal(cfg);
}

function createWindow() {
  win = new BrowserWindow({
    width: 480, height: 900, minWidth: 380, minHeight: 600,
    title: 'Finanças', icon: ICON, autoHideMenuBar: true, backgroundColor: '#f4f3f9', show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => { if (!process.argv.includes('--oculto')) win.show(); });
  const origin = new URL(appUrl).origin;
  // Links to other sites open in the normal browser; the window only shows the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== origin) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) { win.webContents.reload(); e.preventDefault(); }
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault(); // keep running in the tray: avisos, Gmail and the phone still work
    win.hide();
  });
  win.loadURL(appUrl);
}

function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function phoneInfo(cfg) {
  const lines = server
    ? [`Este PC está rodando o Finanças na porta ${server.port}.`, '', `Senha para entrar pelo celular ou outro computador: ${cfg.senha}`, '', 'No celular, abra o endereço do Tailscale (veja o README) ou http://IP-DESTE-PC:' + server.port + ' na mesma rede Wi-Fi.']
    : [`O app está mostrando o Finanças que roda em ${appUrl} (Docker).`, 'A senha é a do arquivo .env (FINANCAS_SENHA).'];
  dialog.showMessageBox(win, { type: 'info', title: 'Usar no celular', message: 'Usar no celular', detail: lines.join('\n') });
}

function createTray(cfg) {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Finanças');
  const build = () => Menu.buildFromTemplate([
    { label: 'Abrir o Finanças', click: show },
    { label: 'Assistente (Claude)', click: () => { show(); win.loadURL(`${appUrl}/#/assistente`); } },
    { type: 'separator' },
    { label: 'Iniciar com o Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--oculto'] }) },
    { label: 'Usar no celular…', click: () => phoneInfo(cfg) },
    { label: 'Abrir pasta de dados', click: () => shell.openPath(app.getPath('userData')) },
    { label: `Versão ${app.getVersion()}`, enabled: false },
    { label: 'Procurar atualização', click: () => autoUpdater.checkForUpdates().then((r) => { if (!r?.isUpdateAvailable) dialog.showMessageBox(win, { type: 'info', title: 'Atualização', message: 'Você já está na versão mais nova.' }); }).catch((e) => dialog.showErrorBox('Atualização', e.message)) },
    { type: 'separator' },
    { label: 'Sair', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(build());
  tray.on('click', show);
}

// ---------- automatic updates (GitHub releases: every change merged into main) ----------
let updateReady = null;
function startUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (e) => console.warn('atualização:', e.message));
  autoUpdater.on('update-downloaded', async (info) => {
    updateReady = info.version;
    tray?.setToolTip(`Finanças: versão ${info.version} pronta para instalar`);
    if (!win?.isVisible()) { quitting = true; autoUpdater.quitAndInstall(true, true); return; } // nobody is looking: update now
    const r = await dialog.showMessageBox(win, {
      type: 'info', title: 'Atualização', buttons: ['Reiniciar agora', 'Depois'], defaultId: 0, cancelId: 1,
      message: `A versão ${info.version} do Finanças está pronta.`,
      detail: 'Ela entra quando o app reiniciar. Leva alguns segundos.',
    });
    if (r.response === 0) { quitting = true; autoUpdater.quitAndInstall(true, true); }
  });
  const check = () => autoUpdater.checkForUpdates().catch((e) => console.warn('atualização:', e.message));
  setTimeout(check, 10_000);
  setInterval(check, 30 * 60_000).unref?.();
}

app.whenReady().then(async () => {
  app.setAppUserModelId('br.financas.app');
  const cfg = loadConfig();
  try {
    appUrl = await resolveUrl(cfg);
  } catch (e) {
    dialog.showErrorBox('Finanças', `Não consegui abrir o Finanças: ${e.message}`);
    app.exit(1);
    return;
  }
  // Starts with Windows by default (in the tray), so updates, avisos and the phone keep working.
  // The tray's "Iniciar com o Windows" turns it off, and that choice is kept.
  if (app.isPackaged && !cfg.inicioAutomaticoDefinido) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--oculto'] });
    saveConfig({ ...cfg, inicioAutomaticoDefinido: true });
  }
  createWindow();
  createTray(cfg);
  startUpdates();
});

app.on('before-quit', () => { quitting = true; });
app.on('will-quit', async (e) => {
  if (server) { e.preventDefault(); const s = server; server = null; await s.close(); app.quit(); }
});
app.on('window-all-closed', () => { /* stays in the tray */ });
