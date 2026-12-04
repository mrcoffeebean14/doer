const { app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const bridge = require('./chat-bridge');
const transcriber = require('./transcriber');

if (!app.requestSingleInstanceLock()) app.quit();

const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
let settings = { provider: 'chatgpt', chatId: '', invisible: true, screenshot: true };
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch {}

const DEFAULT_PROMPT = 'Look at my screen and help with whatever I am working on. Be concise.';
const CONVO_PROMPT = 'Based on the conversation and my screen, what should I say next? Be concise.';
const WIDTH = 540;
const MODELS_DIR = transcriber.defaultCacheDir(app.getPath('userData'));
let win;
let transcript = []; // { role: 'me' | 'them', text }

function buildPrompt(text) {
  const convo = transcript.map((l) => `${l.role === 'me' ? 'Me' : 'Them'}: ${l.text}`).join('\n').slice(-6000);
  const q = text.trim() || (convo ? CONVO_PROMPT : DEFAULT_PROMPT);
  return convo ? `Live conversation transcript (Me = me, Them = the other side):\n${convo}\n\n${q}` : q;
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    width: WIDTH, height: 60,
    x: workArea.x + Math.round((workArea.width - WIDTH) / 2), y: workArea.y + 25,
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    hasShadow: false, fullscreenable: false, minimizable: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(settings.invisible);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => win.showInactive());
}

// Screenshot of the display the overlay is on, long edge capped at 1920 (same as the original).
async function screenshot() {
  const d = screen.getDisplayMatching(win.getBounds());
  const k = Math.min(1, 1920 / Math.max(d.size.width, d.size.height));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(d.size.width * k), height: Math.round(d.size.height * k) },
  });
  const src = sources.find((s) => s.display_id === String(d.id)) ?? sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('Screen capture failed.');
  return src.thumbnail;
}

const toRenderer = (ch, v) => { if (!win.isDestroyed()) win.webContents.send(ch, v); };
const move = (dx, dy) => { const [x, y] = win.getPosition(); win.setPosition(x + dx, y + dy); };

const SHORTCUTS = {
  'CommandOrControl+\\': () => (win.isVisible() ? win.hide() : win.showInactive()),
  'CommandOrControl+Enter': () => toRenderer('trigger-ask'),
  'CommandOrControl+R': () => { transcript = []; toRenderer('clear'); },
  // userGesture=true: getDisplayMedia (system audio) needs a user activation.
  'CommandOrControl+Shift+\\': () => win.webContents.executeJavaScript('toggleSession()', true),
  'CommandOrControl+Up': () => move(0, -40),
  'CommandOrControl+Down': () => move(0, 40),
  'CommandOrControl+Left': () => move(-40, 0),
  'CommandOrControl+Right': () => move(40, 0),
  'CommandOrControl+Shift+Up': () => toRenderer('scroll', -120),
  'CommandOrControl+Shift+Down': () => toRenderer('scroll', 120),
};

let busy = false;
ipcMain.handle('ask', async (_e, text) => {
  if (busy) throw new Error('Still waiting on the previous answer.');
  if (!settings.chatId) throw new Error('Set a chat ID in settings first.');
  busy = true;
  try {
    return await bridge.send({
      provider: bridge.PROVIDERS[settings.provider],
      chatId: settings.chatId,
      text: buildPrompt(String(text)),
      image: settings.screenshot ? await screenshot() : null,
      onText: (t) => toRenderer('answer', t),
    });
  } finally {
    busy = false;
  }
});

ipcMain.handle('get-settings', () => settings);
ipcMain.handle('save-settings', (_e, patch) => {
  // Accept a full chat URL or a bare ID.
  if ('chatId' in patch) patch.chatId = String(patch.chatId).trim().split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
  if (patch.provider && !bridge.PROVIDERS[patch.provider]) delete patch.provider;
  settings = { ...settings, ...patch };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  win.setContentProtection(settings.invisible);
  return settings;
});
ipcMain.on('session', (_e, on) => {
  if (!on) return;
  toRenderer('transcript-status', 'Loading speech model (first time downloads ~80 MB)…');
  transcriber.load(MODELS_DIR)
    .then(() => toRenderer('transcript-status', 'Listening…'))
    .catch((e) => toRenderer('transcript-status', `Speech model failed: ${e.message}`));
});
ipcMain.handle('transcribe', async (_e, role, audio) => {
  try {
    const text = await transcriber.transcribe(MODELS_DIR, audio);
    if (!text) return;
    transcript.push({ role, text });
    toRenderer('transcript', transcript.slice(-8));
  } catch (e) {
    toRenderer('transcript-status', `Transcription failed: ${e.message}`);
  }
});
ipcMain.on('login', () => bridge.login(bridge.PROVIDERS[settings.provider]));
ipcMain.on('quit', () => app.quit());
ipcMain.on('resize', (_e, h) => {
  // Windows ignores setSize on non-resizable windows.
  win.setResizable(true);
  win.setSize(WIDTH, Math.ceil(h));
  win.setResizable(false);
});

app.whenReady().then(() => {
  // System audio: getDisplayMedia gets the screen + Windows loopback audio (the renderer drops the video).
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then(([src]) => cb(src ? { video: src, audio: 'loopback' } : {}))
      .catch(() => cb({}));
  });
  createWindow();
  for (const [key, fn] of Object.entries(SHORTCUTS)) {
    if (!globalShortcut.register(key, fn)) console.warn(`Shortcut ${key} is taken by another app`);
  }
});
app.on('will-quit', () => globalShortcut.unregisterAll());
