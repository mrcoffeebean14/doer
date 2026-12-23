// Main process. Mirrors the original's structure: one shared state, and windows/shortcuts/tray derived from it.
const {
  app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, screen,
  Tray, Menu, nativeImage, nativeTheme, clipboard, Notification, safeStorage,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bridge = require('./chat-bridge');
const vad = require('./vad');
const speechmatics = require('./speechmatics');
const deepgram = require('./deepgram');
const sttRouter = require('./stt-router');
// Rust (native/): speaker + mic recording with echo removal, meeting detection, capture-hiding check. Windows only.
const native = require('./native/doer-native.node');

// Doer used to be called Glance. On the first run, move its data (settings, API keys, saved sessions, chat
// logins) into Doer's folder. Only for the default data folder (tests use their own), and before the
// single-instance lock below starts writing there. Electron creates the folder (empty) before this runs.
const OLD_DATA = path.join(app.getPath('appData'), 'glance');
const dataDir = app.getPath('userData');
if (dataDir.toLowerCase() === path.join(app.getPath('appData'), app.getName()).toLowerCase()
  && fs.existsSync(path.join(OLD_DATA, 'state.json')) && !fs.existsSync(path.join(dataDir, 'state.json'))) {
  try {
    for (const entry of fs.readdirSync(OLD_DATA)) {
      if (!fs.existsSync(path.join(dataDir, entry))) fs.renameSync(path.join(OLD_DATA, entry), path.join(dataDir, entry));
    }
    fs.rmdirSync(OLD_DATA); // only succeeds if everything moved
  } catch (e) {
    console.error(`Couldn't fully move ${OLD_DATA} to ${dataDir}: ${e.message}`);
  }
}

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const USER_DATA = app.getPath('userData');
const STATE_FILE = path.join(USER_DATA, 'state.json');
const SESSIONS_DIR = path.join(USER_DATA, 'sessions');
const MODELS_DIR = path.join(USER_DATA, 'models'); // Silero VAD
const PRELOAD = path.join(__dirname, 'preload.js');
const PRODUCT = 'Doer';
const APP_ICON = path.join(__dirname, 'assets', 'icon.png');

// ---------------------------------------------------------------- state
const DEFAULT_SHORTCUTS = {
  toggleVisibility: 'CommandOrControl+\\',
  ask: 'CommandOrControl+Enter',
  askWithScreen: 'CommandOrControl+Shift+Enter',
  clear: 'CommandOrControl+R',
  toggleSession: 'CommandOrControl+Shift+\\',
  moveUp: 'CommandOrControl+Up',
  moveDown: 'CommandOrControl+Down',
  moveLeft: 'CommandOrControl+Left',
  moveRight: 'CommandOrControl+Right',
  scrollUp: 'CommandOrControl+Shift+Up',
  scrollDown: 'CommandOrControl+Shift+Down',
};
const PERSISTED = {
  // provider: the main chat service. chatIds: the chat each service posts into; if the main one fails before
  // answering, the question goes to the other (if it has a chat). chatId = chatIds[provider], kept for old data.
  provider: 'chatgpt', chatIds: { chatgpt: '', claude: '' }, chatId: '',
  newChatPerSession: false, // each session starts new chats instead of using chatIds
  isInvisible: false, noFocusWhenInvisible: false, isAmbientEnabled: false, hideChatHidesControlWindow: false,
  // 'on-demand': a screenshot goes out only with the 📷 button / askWithScreen shortcut. 'always': with every question.
  screenshotMode: 'on-demand', smartMode: false, shortcuts: DEFAULT_SHORTCUTS, theme: 'system', openAtLogin: false,
  transcriptionLanguage: 'en-US', transcriptionQuality: 'standard', outputLanguage: 'en-US', micDeviceId: 'default',
  // The playback device recorded as "them": 'default', 'communications' (where Teams and other call apps
  // often play), or a device id.
  outputDeviceId: 'default',
  micProcessing: true, // echo cancellation: removes what the speakers play from the mic (native AEC3)
  detectMeetings: true, // offer to start listening when Zoom / Teams / Meet starts using the mic
  // Transcription: the primary cloud provider, with the other one as the automatic fallback.
  primaryCloudProvider: 'deepgram', // 'deepgram' | 'speechmatics'
  // API keys are stored encrypted (see sealKey); each falls back to its env var (DEEPGRAM_API_KEY, SPEECHMATICS_API_KEY).
  deepgramApiKey: '',
  speechmaticsApiKey: '',
  speechmaticsRegion: 'global', // 'global' | 'eu' | 'us'
  modes: [], activeModeId: null,
};
const RUNTIME = {
  appVersion: app.getVersion(), defaultShortcuts: DEFAULT_SHORTCUTS,
  showChat: true, showDashboard: true, dashboardFocusCount: 0,
  chatWindowIsExpanded: false, isChatMoreMenuOpen: false, isChatModesMenuOpen: false,
  isChatRunning: false, isRecordingShortcut: false, isCapturingScreenshot: false,
  session: null, showSessionInactivityModal: false, transcriberStatus: null,
  audioError: null, captureLeak: false, activeSttProvider: null, // the provider transcribing right now
  deepgramEnvKey: !!process.env.DEEPGRAM_API_KEY, speechmaticsEnvKey: !!process.env.SPEECHMATICS_API_KEY,
};

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
let state = { ...PERSISTED, ...readJson(STATE_FILE, {}), ...RUNTIME };
state.shortcuts = { ...DEFAULT_SHORTCUTS, ...state.shortcuts };
state.chatIds = { ...PERSISTED.chatIds, ...state.chatIds };
if (state.chatId && !state.chatIds[state.provider]) state.chatIds[state.provider] = state.chatId; // from before chatIds

// API keys are kept encrypted on disk (Windows DPAPI through safeStorage) and plain in memory.
// safeStorage only works once the app is ready: the key is opened in app.whenReady, before anything uses it.
const sealKey = (k) => (!k || k.startsWith('enc:') ? k : `enc:${safeStorage.encryptString(k).toString('base64')}`);
function openKey(k) {
  if (!k?.startsWith('enc:')) return k ?? '';
  try { return safeStorage.decryptString(Buffer.from(k.slice(4), 'base64')); } catch { return ''; }
}
const KEYS = ['deepgramApiKey', 'speechmaticsApiKey'];
const apiKey = (provider) => state[`${provider}ApiKey`] || process.env[`${provider.toUpperCase()}_API_KEY`] || '';

function patch(p) {
  state = { ...state, ...p };
  state.chatId = state.chatIds[state.provider] ?? '';
  if (!state.showChat) Object.assign(state, { isChatMoreMenuOpen: false, isChatModesMenuOpen: false });
  if (!state.session) state.showSessionInactivityModal = false;
  const saved = Object.fromEntries(Object.keys(PERSISTED).map((k) => [k, state[k]]));
  for (const k of KEYS) saved[k] = sealKey(state[k]);
  fs.writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2));
  update();
}

// ---------------------------------------------------------------- windows
let control, chat, dashboard, tray = null, loaded = false, quitting = false;
let lastDashboardFocus = 0;
// Like the original: the expanded chat keeps one height and scrolls inside, rather than growing with the
// reply (resizing a transparent window on every streamed chunk makes it jump).
const CHAT_EXPANDED_HEIGHT = 500;

const send = (w, ch, v) => { if (w && !w.isDestroyed()) w.webContents.send(ch, v); };
const broadcast = (ch, v) => [control, chat, dashboard].forEach((w) => send(w, ch, v));

function createWindows() {
  const { bounds, workArea } = screen.getPrimaryDisplay();
  const overlay = {
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
    fullscreenable: false, minimizable: false, maximizable: false, closable: false, show: false, acceptFirstMouse: true,
    webPreferences: { preload: PRELOAD, backgroundThrottling: false },
  };
  control = new BrowserWindow({ ...overlay, width: 163, height: 50, x: bounds.x + Math.round((bounds.width - 163) / 2), y: workArea.y + 25 });
  chat = new BrowserWindow({ ...overlay, width: 540, height: 140, movable: false });
  for (const w of [control, chat]) w.setAlwaysOnTop(true, 'screen-saver');

  dashboard = new BrowserWindow({
    width: 1050, height: 700, minWidth: 800, minHeight: 600, show: false, title: PRODUCT, autoHideMenuBar: true, icon: APP_ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#09090B' : '#FFFFFF', webPreferences: { preload: PRELOAD },
  });
  dashboard.on('close', (e) => { if (!quitting) { e.preventDefault(); patch({ showDashboard: false }); } });

  const pages = [[control, 'control.html'], [chat, 'chat.html'], [dashboard, 'dashboard.html']];
  Promise.all(pages.map(([w, file]) => w.loadFile(path.join(__dirname, file)))).then(() => { loaded = true; update(); });
}

function setVisible(w, on) {
  if (on && !w.isVisible()) w.showInactive();
  else if (!on && w.isVisible()) w.hide();
}

// The chat panel hangs 6px under the control pill, centred on it, or 6px above it when there's no room below (the pill
// near the bottom of the screen).
// Windows are moved with setBounds and a fixed size, never setPosition: at fractional display scaling (125%, 150%)
// every setPosition re-rounds the window's size up, so a dragged window grew ~1 px per move. And only when the spot
// changes, so a state update that changes nothing doesn't touch the window.
const PILL = { width: 163, height: 50 };
let chatPositionApplied = '';
function positionChat() {
  const c = control.getBounds(), h = chatHeight();
  const wa = screen.getDisplayMatching(c).workArea;
  const x = c.x + Math.round((c.width - 540) / 2);
  const y = c.y + c.height + 6 + h <= wa.y + wa.height ? c.y + c.height + 6 : c.y - 6 - h;
  if (`${x},${y},${h}` === chatPositionApplied) return;
  chatPositionApplied = `${x},${y},${h}`;
  chat.setBounds({ x, y, width: 540, height: h });
}

// Anywhere on the display it's dragged to, fully on screen. Kept on screen by its real size: Windows may make it a few
// px bigger than asked (56 high at 100% scaling), and that size no longer changes.
function moveControlTo(x, y) {
  const wa = screen.getDisplayMatching({ x, y, ...PILL }).workArea;
  const real = control.getBounds();
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  control.setBounds({
    x: clamp(x, wa.x, wa.x + wa.width - Math.max(PILL.width, real.width)),
    y: clamp(y, wa.y, wa.y + wa.height - Math.max(PILL.height, real.height)),
    ...PILL,
  });
  positionChat();
}
const moveControlBy = (dx, dy) => { const [x, y] = control.getPosition(); moveControlTo(x + dx, y + dy); };
function resetControlPosition() {
  const { bounds, workArea } = screen.getDisplayMatching(control.getBounds());
  moveControlTo(bounds.x + Math.round((bounds.width - PILL.width) / 2), workArea.y + 25);
}

function chatHeight() {
  if (state.chatWindowIsExpanded) return CHAT_EXPANDED_HEIGHT;
  if (state.isChatMoreMenuOpen || state.isChatModesMenuOpen) return 500;
  return (state.isInvisible ? 152 : 140) + (state.session ? 44 : 0); // + live transcript strip
}
// Compared with the height last applied, not read back: on Windows a frameless transparent window reports
// a content size 2 px bigger than it was given, so a read-back never matched and every state update
// resized the window (toggling resizable each time), which made it jump.
let chatSizeApplied = 0;
function sizeChat() {
  const h = chatHeight();
  if (h !== chatSizeApplied) {
    chatSizeApplied = h;
    chat.setResizable(true); // Windows ignores setSize on non-resizable windows.
    chat.setMinimumSize(0, 0);
    chat.setContentSize(540, h);
    chat.setResizable(false);
  }
  positionChat();
}

function updateWindows() {
  if (!loaded) return;
  const protect = state.isInvisible || state.isCapturingScreenshot;
  const focusable = !(state.isInvisible && state.noFocusWhenInvisible);
  for (const w of [control, chat]) {
    w.setContentProtection(protect);
    if (w.isFocusable() !== focusable) { w.setFocusable(focusable); w.setSkipTaskbar(true); }
  }
  dashboard.setContentProtection(protect);
  // Ask Windows whether the hiding took (WDA_EXCLUDEFROMCAPTURE needs Windows 10 2004+). Set directly:
  // update() broadcasts state right after this.
  state.captureLeak = protect && [control, chat, dashboard].some((w) => !native.isHiddenFromCapture(w.getNativeWindowHandle()));
  const active = !!state.session || state.isAmbientEnabled;
  setVisible(control, active && (state.showChat || !state.hideChatHidesControlWindow));
  setVisible(chat, active && state.showChat);
  sizeChat();
  if (state.showDashboard) {
    if (!dashboard.isVisible()) dashboard.show();
    if (state.dashboardFocusCount !== lastDashboardFocus) dashboard.focus();
  } else if (dashboard.isVisible()) dashboard.hide();
  lastDashboardFocus = state.dashboardFocusCount;
}

function openDashboard(page) {
  if (page) send(dashboard, 'dashboard-navigate', page);
  patch({ showDashboard: true, dashboardFocusCount: state.dashboardFocusCount + 1 });
}

// ---------------------------------------------------------------- shortcuts
function toggleChat() {
  const show = !state.showChat;
  patch({ showChat: show });
  if (show && !state.isInvisible) { if (chat.isFocusable()) chat.focus(); send(chat, 'chat-focus-input'); }
  if (!show) send(chat, 'chat-blur-input');
}

const SHORTCUT_ACTIONS = {
  toggleVisibility: toggleChat,
  ask: () => send(chat, 'chat-submit', { withScreen: false }),
  askWithScreen: () => send(chat, 'chat-submit', { withScreen: true }),
  clear: () => clearChat(),
  toggleSession: () => (state.session ? endSession() : startSession()),
  moveUp: () => moveControlBy(0, -80),
  moveDown: () => moveControlBy(0, 80),
  moveLeft: () => moveControlBy(-80, 0),
  moveRight: () => moveControlBy(80, 0),
  scrollUp: () => send(chat, 'chat-scroll', -240),
  scrollDown: () => send(chat, 'chat-scroll', 240),
};
const registered = {};
function updateShortcuts() {
  const active = loaded && (!!state.session || state.isAmbientEnabled);
  const chatOn = active && state.showChat;
  const enabled = state.isRecordingShortcut ? {} : {
    toggleVisibility: active, ask: chatOn, askWithScreen: chatOn, clear: chatOn, toggleSession: loaded,
    moveUp: active, moveDown: active, moveLeft: active, moveRight: active, scrollUp: chatOn, scrollDown: chatOn,
  };
  for (const key of Object.keys(SHORTCUT_ACTIONS)) {
    const want = enabled[key] ? state.shortcuts[key] : null;
    if (registered[key] === want) continue;
    if (registered[key]) globalShortcut.unregister(registered[key]);
    registered[key] = null;
    try {
      if (want && globalShortcut.register(want, SHORTCUT_ACTIONS[key])) registered[key] = want;
      else if (want) console.warn(`Shortcut ${want} is taken by another app`);
    } catch { console.warn(`Invalid shortcut: ${want}`); }
  }
}

// ---------------------------------------------------------------- tray
// The logo; while recording, with a red dot (assets/, rendered by tools/render-icons.js; @1.5x/@2x picked
// automatically at higher display scaling). The tray is the recording indicator, so if an icon file ever
// fails to load, a drawn dot stands in (red while recording) rather than an empty icon that looks idle.
function dotIcon([r, g, b]) {
  const s = 16, buf = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const a = Math.max(0, Math.min(1, 7 - Math.hypot(x - 7.5, y - 7.5)));
    buf.set([b * a, g * a, r * a, 255 * a], (y * s + x) * 4); // BGRA, premultiplied
  }
  return nativeImage.createFromBitmap(buf, { width: s, height: s });
}
const trayIcon = (file, fallback) => {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', file));
  return icon.isEmpty() ? dotIcon(fallback) : icon;
};
const TRAY_ICONS = { idle: trayIcon('tray.png', [120, 120, 140]), recording: trayIcon('tray-rec.png', [220, 60, 50]) };

function updateTray() {
  // Like the original: no tray icon at all while invisible.
  if (!loaded || state.isInvisible) { tray?.destroy(); tray = null; return; }
  if (!tray) {
    tray = new Tray(TRAY_ICONS.idle);
    tray.setToolTip(PRODUCT);
    tray.on('click', () => openDashboard());
  }
  tray.setImage(state.session ? TRAY_ICONS.recording : TRAY_ICONS.idle);
  const controlShown = !!state.session || state.isAmbientEnabled;
  tray.setContextMenu(Menu.buildFromTemplate([
    !state.session && { label: 'Start Listening', click: startSession },
    controlShown && { label: `${state.showChat ? 'Hide' : 'Show'} ${PRODUCT}`, click: () => patch({ showChat: !state.showChat }) },
    controlShown && { label: state.isInvisible ? 'Disable Invisibility' : 'Enable Invisibility', click: () => patch({ isInvisible: !state.isInvisible }) },
    { type: 'separator' },
    { label: 'View Sessions', click: () => openDashboard('sessions') },
    { label: 'Preferences', click: () => openDashboard('general') },
    { type: 'separator' },
    state.session && { label: 'Stop Listening', click: endSession },
    { label: `Quit ${PRODUCT}`, click: () => app.quit() },
  ].filter(Boolean)));
}

// ---------------------------------------------------------------- update loop
let lastLogin = null;
function update() {
  nativeTheme.themeSource = state.theme;
  if (lastLogin !== state.openAtLogin) { lastLogin = state.openAtLogin; app.setLoginItemSettings({ openAtLogin: state.openAtLogin }); }
  updateWindows();
  updateShortcuts();
  updateTray();
  broadcast('state', state);
}

// ---------------------------------------------------------------- session
let inactivityTimer = null;
function bumpActivity() {
  clearTimeout(inactivityTimer);
  if (!state.session) return;
  // 10 minutes with no new transcript or chat: ask whether the user is still there.
  inactivityTimer = setTimeout(() => patch({
    showChat: false, showDashboard: true, dashboardFocusCount: state.dashboardFocusCount + 1, showSessionInactivityModal: true,
  }), 10 * 60000);
}

function startSession() {
  if (state.session || !loaded) return;
  messages = [];
  resetChatRouting();
  emitMessages();
  patch({
    session: {
      id: crypto.randomUUID(), createdAt: Date.now(), modeId: state.activeModeId,
      language: state.transcriptionLanguage, quality: state.transcriptionQuality, transcript: [],
    },
    showChat: true, chatWindowIsExpanded: false,
  });
  const session = state.session;
  listening = createTranscription({
    roles: ['me', 'them'], language: session.language, quality: session.quality,
    onSpeaking: (role, on) => send(chat, 'voice-activity', { role, on }),
    onLine: (role, text) => {
      if (state.session?.id !== session.id) return;
      patch({ session: { ...state.session, transcript: addLine(state.session.transcript, { role, text, createdAt: Date.now() }) } });
      bumpActivity();
    },
    // The words being spoken right now, before they're final: shown greyed out. Sent on their own rather
    // than through state, which would rebroadcast everything to every window several times a second.
    onPartial: (role, text) => state.session?.id === session.id
      && [chat, dashboard].forEach((w) => send(w, 'transcript-partial', { role, text })),
    // Without any key the session still runs (asking about the screen works), just with no transcript.
    onChange: (change) => state.session?.id === session.id
      && patch({ activeSttProvider: change.provider, transcriberStatus: describeProviderChange(change) }),
  });
  syncAudio();
  vad.loadVad(MODELS_DIR).catch((e) => patch({ transcriberStatus: `Speech detection failed to load: ${e.message}` }));
  warmChat();
  bumpActivity();
}

// ---------------------------------------------------------------- audio → transcript
// Silero VAD runs locally on each source: it drives the "who is talking" dots and decides what to send. Only
// speech goes to the cloud (silence isn't sent, which saves credits), and when the VAD hears the speaker stop,
// the utterance is closed so its words arrive promptly. stt-router.js picks the provider and fails over.
let listening = null; // transcription of the running session (roles me + them)

const PROVIDER_LABELS = { deepgram: 'Deepgram', speechmatics: 'Speechmatics' };
const providerOrder = () => (state.primaryCloudProvider === 'speechmatics' ? ['speechmatics', 'deepgram'] : ['deepgram', 'speechmatics']);

function cloudProviders({ language, quality }) {
  const create = {
    // nova-3 has every language Doer offers.
    deepgram: (o) => deepgram.createStream({ ...o, model: 'nova-3', language }),
    speechmatics: (o) => speechmatics.createStream({
      ...o, language, region: state.speechmaticsRegion, operatingPoint: quality === 'high' ? 'enhanced' : 'standard',
    }),
  };
  return providerOrder().map((name) => ({ name, label: PROVIDER_LABELS[name], apiKey: apiKey(name), create: create[name] }));
}

// The status line for a provider change; null when the primary simply started.
function describeProviderChange({ provider, error, skipped }) {
  const label = (p) => PROVIDER_LABELS[p];
  if (!provider) {
    return error
      ? `${error.message}. No other transcription provider is available, so the transcript has stopped.`
      : 'Add a Deepgram or Speechmatics API key in Audio Settings to get a transcript.';
  }
  if (error) return `${error.message}. Switched to ${label(provider)}.`;
  if (skipped.length) return `No ${label(skipped[0])} API key: using ${label(provider)}.`;
  return null;
}

// A line that continues the speaker's unfinished sentence (no end punctuation, under 4 s ago) joins it
// rather than starting a new line, so a pause mid-sentence doesn't split it ("Can you" / "tell me?").
// A sentence an Ask cut off (cut, see markCut) waits longer: its rest arrives only once the speaker stops.
function addLine(transcript, line) {
  const { cut, ...last } = transcript.at(-1) ?? {};
  if (last.role === line.role && line.createdAt - last.createdAt < (cut ? 30000 : 4000) && !/[.?!]["')]*$/.test(last.text)) {
    return [...transcript.slice(0, -1), { ...last, text: `${last.text} ${line.text}`, createdAt: line.createdAt }];
  }
  return [...transcript, line];
}

// The lines an Ask's catch-up just ended mid-sentence (those that arrived since `since`).
function markCut(since) {
  const t = state.session?.transcript ?? [];
  if (!t.some((l) => l.createdAt >= since)) return;
  patch({ session: { ...state.session, transcript: t.map((l) => (l.createdAt >= since ? { ...l, cut: true } : l)) } });
}

// Speech detection per role + the provider router. push(role, audio), flush(), close(), reset().
function createTranscription({ roles, language, quality, onSpeaking, onLine, onPartial, onChange }) {
  const router = sttRouter.createRouter({ providers: cloudProviders({ language, quality }), roles, onLine, onPartial, onChange });
  const vads = Object.fromEntries(roles.map((role) => [role, vad.createSegmenter(MODELS_DIR, {
    onSpeaking: (on) => { onSpeaking(role, on); if (!on) router.flush(role); },
    onAudio: (audio) => router.push(role, audio),
  })]));
  return {
    push: (role, audio) => vads[role]?.push(audio),
    // Ends the sentences being spoken now and waits (briefly) for their words.
    flush: async () => { await Promise.all(Object.values(vads).map((v) => v.flush())); await router.flush(); },
    // Ends the cloud streams cleanly, so no connection is left open.
    close: () => router.close(),
    // Starts over from the primary provider (after an API key was changed).
    reset: () => router.reset(cloudProviders({ language, quality })),
  };
}

// Native recording runs while a session or the mic test needs it. me = mic (echo removed), them = speakers.
let audioTimer = null;
function syncAudio({ restart = false } = {}) {
  const want = !!listening || !!micTest;
  if (audioTimer && (!want || restart)) {
    clearInterval(audioTimer);
    audioTimer = null;
    native.stopCapture();
    patch({ audioError: null });
  }
  if (!want || audioTimer) return;
  native.startCapture({ micId: state.micDeviceId, outputId: state.outputDeviceId, echoCancel: state.micProcessing });
  audioTimer = setInterval(drainAudio, 100);
}

// Hands the audio recorded since the last read to the session and the mic test.
function drainAudio() {
  if (!audioTimer) return;
  const { me, them, error } = native.read();
  if (error && error !== state.audioError) patch({ audioError: error });
  if (me.length) { listening?.push('me', me); micTest?.push('me', me); }
  if (them.length) listening?.push('them', them);
}

// When you ask, end the sentence being spoken right now and wait for its words, so the
// question includes the latest words (the original uploads that unfinished audio for the same reason).
// The last <100 ms still in the native buffer goes in first.
async function catchUpAudio() {
  const since = Date.now();
  drainAudio();
  await listening?.flush();
  markCut(since);
}

let ending = false;
async function endSession() {
  if (!state.session || ending) return;
  ending = true;
  const done = listening;
  listening = null;
  syncAudio();
  // Let the provider deliver the last words (at most a few seconds) and close its connections.
  await done?.close();
  ending = false;
  const s = state.session;
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const mode = state.modes.find((m) => m.id === s.modeId);
  fs.writeFileSync(path.join(SESSIONS_DIR, `${s.id}.json`), JSON.stringify({
    ...s, endedAt: Date.now(), modeName: mode?.name ?? 'General',
    messages: messages.filter((m) => m.status !== 'running').map(({ screenshot, ...m }) => m),
  }, null, 2));
  clearTimeout(inactivityTimer);
  patch({ session: null, activeSttProvider: null });
}

// ---------------------------------------------------------------- chat
let messages = []; // { id, role, display, text, html, status, screenshot, error, note, transcriptUpTo, timing }
let running = null, pending = null;

// Where questions go. Each chat remembers what it has already been given (keyed provider:chatId): the mode last
// delivered there, and the last transcript line sent there. So a chat switched to mid-session gets the mode and
// the whole transcript, and a chat that has them gets only what's new. Both count only after a send succeeds.
let sentModes = {}, sentUpTo = {};
let onBackup = false; // the main service failed this session: the other one goes first until the session ends
let sessionChats = {}; // newChatPerSession: the chat each service started this session
function resetChatRouting() { sentModes = {}; sentUpTo = {}; onBackup = false; sessionChats = {}; }

// The chats to try, in order. A service needs a chat, unless each session starts a new one ('' = new chat).
function chatTargets() {
  const order = state.provider === 'claude' ? ['claude', 'chatgpt'] : ['chatgpt', 'claude'];
  if (onBackup) order.reverse();
  const fresh = state.newChatPerSession && !!state.session;
  return order.map((name) => ({ name, chatId: fresh ? sessionChats[name] ?? '' : state.chatIds[name] }))
    .filter((t) => fresh || t.chatId);
}
const chatKey = (name, chatId) => `${name}:${chatId || 'new'}`;
const languageName = (code) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code.split('-')[0]);
const emitMessages = () => send(chat, 'chat-messages', messages);

// Opens the chat in its hidden window ahead of the first question, so that question doesn't wait for the page.
function warmChat() {
  const [t] = chatTargets();
  if (t) bridge.warmup({ provider: bridge.PROVIDERS[t.name], chatId: t.chatId });
}

async function screenshot() {
  patch({ isCapturingScreenshot: true }); // keeps the overlay out of its own screenshot
  try {
    const d = screen.getDisplayMatching(chat.getBounds());
    const k = Math.min(1, 1920 / Math.max(d.size.width, d.size.height));
    const sources = await desktopCapturer.getSources({
      types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * k), height: Math.round(d.size.height * k) },
    });
    const src = sources.find((s) => s.display_id === String(d.id)) ?? sources[0];
    if (!src || src.thumbnail.isEmpty()) throw new Error('Screen capture failed.');
    return src.thumbnail;
  } finally {
    patch({ isCapturingScreenshot: false });
  }
}

// What this chat hasn't seen yet: the mode (once per chat), then (only if attached) a screenshot note, the transcript
// lines new to this chat (the newest MAX_TRANSCRIPT characters of them), and the question.
const MAX_TRANSCRIPT = 30000;
// rewrite (Humanize): no transcript, so the chat rewrites its last answer instead of answering the conversation.
function buildMessage(text, key, withScreen, rewrite = false) {
  const since = sentUpTo[key] ?? 0;
  let lines = rewrite ? [] : (state.session?.transcript ?? []).filter((l) => l.createdAt > since);
  let trimmed = false;
  for (let n = lines.reduce((sum, l) => sum + l.text.length, 0); n > MAX_TRANSCRIPT && lines.length > 1; trimmed = true) n -= lines.shift().text.length;
  const mode = state.modes.find((m) => m.id === state.activeModeId);
  const modeKey = mode ? `${mode.id}:${mode.updatedAt}` : 'general';
  const sendMode = mode && modeKey !== sentModes[key];
  const files = sendMode && (mode.files ?? []).map((f) => `<file name="${f.name}">\n${f.text}\n</file>`).join('\n');
  const body = [
    sendMode && mode.prompt && `<instructions>\n${mode.prompt}\n</instructions>`,
    files && `<reference_files>\n${files}\n</reference_files>`,
    state.outputLanguage !== 'en-US' && `<output_language>\nRespond in ${languageName(state.outputLanguage)}.\n</output_language>`,
    state.smartMode && '<smart_mode>\nThink carefully and reason step by step before answering.\n</smart_mode>',
    withScreen && '<screen>\nA screenshot of my screen is attached.\n</screen>',
    lines.length && `<audio_transcript>\n${trimmed ? '[earlier transcript trimmed]\n' : ''}${lines.map((l) => `- ${l.role === 'me' ? 'Me' : 'Them'}: ${l.text}`).join('\n')}\n</audio_transcript>`,
    text,
  ].filter(Boolean).join('\n\n');
  return { body, upTo: lines.at(-1)?.createdAt ?? since, modeKey };
}

async function ask({ text, display, withScreen = false, rewrite = false }) {
  patch({ chatWindowIsExpanded: true });
  if (running) { pending = { text, display, withScreen, rewrite }; bridge.cancel(); return; } // newest question wins, like the original
  bumpActivity();
  withScreen ||= state.screenshotMode === 'always';
  const timing = {
    askedAt: Date.now(), builtAt: null, sentAt: null, firstWordAt: null, finishedAt: null,
    provider: state.provider, withScreen, promptChars: 0, failedOver: false,
  };
  const user = { id: crypto.randomUUID(), role: 'user', text, display: display || text, withScreen, rewrite };
  const reply = { id: crypto.randomUUID(), role: 'assistant', text: '', html: '', status: 'running', timing };
  messages.push(user, reply);
  running = reply;
  patch({ isChatRunning: true });
  emitMessages();
  try {
    const targets = chatTargets();
    if (!targets.length) throw new Error(`No chat connected. Open ${PRODUCT} settings → AI chat and paste a chat link.`);
    const image = withScreen ? await screenshot() : null; // the screen as it is when you ask
    if (image) { user.screenshot = image.resize({ width: 480 }).toDataURL(); emitMessages(); }
    await catchUpAudio();
    for (let i = 0; ; i++) {
      const t = targets[i], p = bridge.PROVIDERS[t.name];
      // A rewrite in a chat that didn't write the answer (switched service, new chat) gets the answer's text too.
      const answer = rewrite && messages.findLast((m) => m.role === 'assistant' && m.status === 'complete' && m.text);
      const elsewhere = answer && answer.chatKey !== chatKey(t.name, t.chatId);
      const question = elsewhere ? `${text}\n\nThe answer to rewrite:\n<answer>\n${answer.text}\n</answer>` : text;
      const { body, upTo, modeKey } = buildMessage(question, chatKey(t.name, t.chatId), withScreen, rewrite);
      Object.assign(timing, { builtAt: Date.now(), promptChars: body.length, provider: t.name });
      user.transcriptUpTo = upTo;
      try {
        const r = await bridge.send({
          provider: p, chatId: t.chatId, text: body, image,
          onSent: () => { timing.sentAt = Date.now(); },
          onUpdate: (u) => {
            if (timing.firstWordAt === null && u.text) timing.firstWordAt = Date.now();
            Object.assign(reply, u);
            send(chat, 'chat-update', reply);
          },
        });
        const now = Date.now();
        if (timing.firstWordAt === null && r.text) timing.firstWordAt = now;
        timing.finishedAt = now;
        timing.how = r.how; // how the end was detected: 'stop-button', or 'quiet' (the 2.5 s fallback)
        // Only now does this chat count as having the mode and these lines (a new chat: under the ID it got).
        if (!t.chatId && r.chatId) sessionChats[t.name] = r.chatId;
        const key = chatKey(t.name, t.chatId || r.chatId);
        sentModes[key] = modeKey;
        sentUpTo[key] = upTo; // unchanged by a rewrite (no lines sent): the next question still gets them
        Object.assign(reply, { text: r.text, html: r.html, status: 'complete', chatKey: key });
        break;
      } catch (e) {
        // Switch to the other service only for a recognised problem (e.code), and only before any answer text
        // arrived: otherwise two half-answers would mix. Then stay on it for the rest of the session.
        const next = targets[i + 1];
        if (!e.code || e.cancelled || reply.text || !next) throw e;
        timing.failedOver = true;
        timing.problem = e.code;
        onBackup = next.name !== state.provider;
        reply.note = `${e.message} Asked ${bridge.PROVIDERS[next.name].name} instead.`;
        emitMessages();
      }
    }
  } catch (e) {
    timing.finishedAt ??= Date.now();
    timing.problem = e.code ?? timing.problem; // auth | captcha | limit | selector | network | unknown_stall
    if (e.code === 'selector' && app.isPackaged) bridge.updateSelectors(USER_DATA); // a fix may be published
    Object.assign(reply, { status: e.cancelled ? 'complete' : 'error', error: e.message });
  }
  running = null;
  patch({ isChatRunning: false });
  emitMessages();
  bumpActivity();
  if (pending) { const p = pending; pending = null; ask(p); }
}

function clearChat() {
  if (running) bridge.cancel();
  pending = null;
  messages = [];
  resetChatRouting();
  emitMessages();
  send(chat, 'chat-clear-input');
  patch({ chatWindowIsExpanded: false });
}

// ---------------------------------------------------------------- notes (dashboard)
async function generateNotes(id) {
  const file = path.join(SESSIONS_DIR, `${id}.json`);
  const s = readJson(file, null);
  if (!s) throw new Error('Session not found.');
  const mode = state.modes.find((m) => m.id === s.modeId);
  const sections = mode?.sections?.length ? mode.sections : [
    { title: 'Overview', prompt: 'Concise overview of the conversation and any note-worthy points that were mentioned.' },
    { title: 'Action Items', prompt: 'All action items that were said I would do after the meeting.' },
  ];
  const transcript = s.transcript.map((l) => `- ${l.role === 'me' ? 'Me' : 'Them'}: ${l.text}`).join('\n') || '(no transcript)';
  // In a new chat, in a window of its own: never collides with a live question (see chat-bridge sendFresh).
  const r = await bridge.sendFresh({
    provider: bridge.PROVIDERS[state.provider],
    text: `Write meeting notes for the conversation below, with exactly these sections:\n${sections.map((x) => `## ${x.title}\n${x.prompt}`).join('\n')}\n\n<audio_transcript>\n${transcript}\n</audio_transcript>`,
  });
  s.notes = r;
  fs.writeFileSync(file, JSON.stringify(s, null, 2));
  return r;
}

// ---------------------------------------------------------------- IPC
const PATCHABLE = new Set([...Object.keys(PERSISTED), 'showChat', 'showDashboard', 'chatWindowIsExpanded',
  'isChatMoreMenuOpen', 'isChatModesMenuOpen', 'isRecordingShortcut', 'showSessionInactivityModal']);

ipcMain.handle('get-state', () => state);
ipcMain.handle('patch-state', (_e, p) => {
  const clean = Object.fromEntries(Object.entries(p).filter(([k]) => PATCHABLE.has(k)));
  // A pasted chat link is reduced to its ID. chatId (the main service's chat) is stored in chatIds.
  const chatIdOf = (v) => String(v ?? '').trim().split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
  if ('chatId' in clean) clean.chatIds = { ...state.chatIds, ...clean.chatIds, [clean.provider ?? state.provider]: chatIdOf(clean.chatId) };
  delete clean.chatId;
  if (clean.chatIds) clean.chatIds = Object.fromEntries(Object.keys(PERSISTED.chatIds).map((k) => [k, chatIdOf(clean.chatIds[k] ?? state.chatIds[k])]));
  if (clean.showSessionInactivityModal === false) bumpActivity();
  const audioChanged = ['micDeviceId', 'outputDeviceId', 'micProcessing'].some((k) => k in clean && clean[k] !== state[k]);
  const chatChanged = ['chatIds', 'provider', 'newChatPerSession'].some((k) => k in clean && JSON.stringify(clean[k]) !== JSON.stringify(state[k]));
  if (chatChanged) onBackup = false; // a new setup gets a fresh try with the main service
  const keysChanged = KEYS.some((k) => k in clean && clean[k] !== state[k]);
  patch(clean);
  if (audioChanged) syncAudio({ restart: true });
  if (keysChanged) listening?.reset(); // a fixed key gets a fresh try, starting with the primary
  if (chatChanged) warmChat();

});
ipcMain.handle('get-messages', () => messages);
ipcMain.on('ask', (_e, q) => ask(q));
ipcMain.on('chat-retry', () => {
  const i = messages.findLastIndex((m) => m.role === 'user');
  if (i < 0 || running) return;
  const { text, display, withScreen, rewrite } = messages[i];
  messages = messages.slice(0, i);
  ask({ text, display, withScreen, rewrite });
});
ipcMain.on('clear-chat', () => clearChat());
ipcMain.on('chat-dismiss-error', () => {
  messages = messages.filter((m) => m.status !== 'error');
  emitMessages();
});
ipcMain.on('copy-text', (_e, t) => clipboard.writeText(String(t)));
ipcMain.on('control-window-drag', (_e, { x, y }) => moveControlTo(x, y));
ipcMain.on('control-window-reset-position', () => { resetControlPosition(); sizeChat(); });
ipcMain.on('control-window-toggle-chat', toggleChat);
ipcMain.on('open-dashboard', (_e, page) => {
  openDashboard(page);
  if (page) patch({ showChat: false }); // the original hides the chat when jumping to settings from it
});
ipcMain.on('start-session', startSession);
ipcMain.on('end-session', endSession);
ipcMain.handle('list-mics', () => native.listInputDevices());
ipcMain.handle('list-output-devices', () => native.listOutputDevices());

// Audio settings → Test Microphone: the same recording, speech detection and cloud transcription a session uses.
let micTest = null;
ipcMain.on('mic-test', (_e, on) => {
  const previous = micTest;
  micTest = null;
  previous?.flush().then(() => previous.close()); // keep its last words, then close its connection
  if (!on) { syncAudio(); return; }
  const heard = (t) => send(dashboard, 'mic-test-heard', t);
  // A running session already holds both of Speechmatics' free concurrent connections (me + them).
  if (state.session) { heard('A session is running, so the test can’t transcribe (it would need a third cloud connection). End the session to test transcription.'); return; }
  micTest = createTranscription({
    roles: ['me'], language: state.transcriptionLanguage, quality: state.transcriptionQuality,
    onSpeaking: (_role, speaking) => send(dashboard, 'mic-test-speaking', speaking),
    onLine: (_role, text, provider) => heard(`${text} (${PROVIDER_LABELS[provider]})`),
    onChange: (change) => { const note = describeProviderChange(change); if (note) heard(note); },
  });
  syncAudio({ restart: true }); // picks up the mic chosen in the dashboard
});
ipcMain.on('login', (_e, name) => bridge.login(bridge.PROVIDERS[name in bridge.PROVIDERS ? name : state.provider]));
ipcMain.handle('list-sessions', () => {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  return fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(SESSIONS_DIR, f), null)).filter(Boolean)
    .map(({ id, createdAt, endedAt, modeName, transcript, messages: m }) => ({
      id, createdAt, endedAt, modeName,
      preview: (m?.find((x) => x.role === 'user')?.display ?? transcript[0]?.text ?? 'No activity').slice(0, 120),
      timings: (m ?? [])
        // Finished answers only: a cancelled one (replaced by a newer question) is 'complete' with an error.
        .filter((x) => x.role === 'assistant' && x.status === 'complete' && !x.error && x.timing?.askedAt && x.timing?.finishedAt)
        .map((x) => x.timing),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
});
ipcMain.handle('get-session', (_e, id) => readJson(path.join(SESSIONS_DIR, `${path.basename(id)}.json`), null));
ipcMain.handle('delete-session', (_e, id) => fs.rmSync(path.join(SESSIONS_DIR, `${path.basename(id)}.json`), { force: true }));
ipcMain.handle('generate-notes', (_e, id) => generateNotes(path.basename(id)));
ipcMain.on('quit-app', () => app.quit());

// ---------------------------------------------------------------- lifecycle
// Meeting detection: when Zoom / Teams / Meet starts using the mic, offer to start listening. Once per
// meeting: an app is offered again only after it has let go of the mic.
let meetingsSeen = new Set(), toast = null; // keep the toast referenced: a collected one loses its click handler
function checkMeetings() {
  const now = new Set(native.activeMeetingApps().map((m) => m.app));
  // No toast while invisible: it would show up in a screen share.
  if (state.detectMeetings && !state.session && !state.isInvisible && Notification.isSupported()) {
    const names = { zoom: 'Zoom', teams: 'Teams', meet: 'Google Meet' };
    for (const a of now) {
      if (meetingsSeen.has(a)) continue;
      toast = new Notification({ title: `${names[a]} is using your mic`, body: `Click to start ${PRODUCT} listening.`, icon: APP_ICON });
      toast.on('click', startSession);
      toast.show();
    }
  }
  meetingsSeen = now;
}

app.whenReady().then(() => {
  for (const k of KEYS) state[k] = openKey(state[k]);
  app.setAppUserModelId('com.doer.app'); // = build.appId; Windows toasts need it
  createWindows();
  warmChat();
  update();
  screen.on('display-metrics-changed', () => moveControlBy(0, 0));
  setInterval(checkMeetings, 5000);
  // Updates come from GitHub Releases (see "build" in package.json); only an installed build can update.
  // Page selector fixes for the chat sites, published between releases (see chat-bridge updateSelectors).
  if (app.isPackaged) {
    const check = () => { autoUpdater.checkForUpdatesAndNotify().catch(() => {}); bridge.updateSelectors(USER_DATA); };
    check();
    setInterval(check, 6 * 3600e3);
  }
});
app.on('second-instance', () => openDashboard());
app.on('before-quit', () => {
  quitting = true;
  native.stopCapture();
  // Best effort: sends EndOfStream; the sockets close with the process either way, which ends the sessions.
  [listening, micTest].forEach((l) => l?.close());
  for (const w of BrowserWindow.getAllWindows()) w.destroy(); // overlays are closable: false
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {});
