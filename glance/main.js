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
const transcriber = require('./transcriber');
const vad = require('./vad');
const speechmatics = require('./speechmatics');
// Rust (native/): speaker + mic recording with echo removal, meeting detection, capture-hiding check. Windows only.
const native = require('./native/glance-native.node');

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const USER_DATA = app.getPath('userData');
const STATE_FILE = path.join(USER_DATA, 'state.json');
const SESSIONS_DIR = path.join(USER_DATA, 'sessions');
const MODELS_DIR = transcriber.defaultCacheDir(USER_DATA);
const PRELOAD = path.join(__dirname, 'preload.js');
const PRODUCT = 'Glance';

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
  provider: 'chatgpt', chatId: '',
  isInvisible: false, noFocusWhenInvisible: false, isAmbientEnabled: false, hideChatHidesControlWindow: false,
  // 'on-demand': a screenshot goes out only with the 📷 button / askWithScreen shortcut. 'always': with every question.
  screenshotMode: 'on-demand', smartMode: false, shortcuts: DEFAULT_SHORTCUTS, theme: 'system', openAtLogin: false,
  transcriptionLanguage: 'en-US', transcriptionQuality: 'standard', outputLanguage: 'en-US', micDeviceId: 'default',
  micProcessing: true, // echo cancellation: removes what the speakers play from the mic (native AEC3)
  detectMeetings: true, // offer to start listening when Zoom / Teams / Meet starts using the mic
  // 'local': Whisper on this computer. 'speechmatics': Speechmatics real-time (cloud), with Whisper as the fallback.
  transcriptionProvider: 'local',
  speechmaticsApiKey: '', // stored encrypted (see sealKey); falls back to the SPEECHMATICS_API_KEY env var
  speechmaticsRegion: 'global', // 'global' | 'eu' | 'us'
  modes: [], activeModeId: null,
};
const RUNTIME = {
  appVersion: app.getVersion(), defaultShortcuts: DEFAULT_SHORTCUTS,
  showChat: true, showDashboard: true, dashboardFocusCount: 0,
  chatWindowIsExpanded: false, isChatMoreMenuOpen: false, isChatModesMenuOpen: false,
  isChatRunning: false, isRecordingShortcut: false, isCapturingScreenshot: false,
  session: null, showSessionInactivityModal: false, transcriberStatus: null,
  audioError: null, captureLeak: false, speechmaticsEnvKey: !!process.env.SPEECHMATICS_API_KEY,
};

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
let state = { ...PERSISTED, ...readJson(STATE_FILE, {}), ...RUNTIME };
state.shortcuts = { ...DEFAULT_SHORTCUTS, ...state.shortcuts };

// The Speechmatics key is kept encrypted on disk (Windows DPAPI through safeStorage) and plain in memory.
// safeStorage only works once the app is ready: the key is opened in app.whenReady, before anything uses it.
const sealKey = (k) => (!k || k.startsWith('enc:') ? k : `enc:${safeStorage.encryptString(k).toString('base64')}`);
function openKey(k) {
  if (!k?.startsWith('enc:')) return k ?? '';
  try { return safeStorage.decryptString(Buffer.from(k.slice(4), 'base64')); } catch { return ''; }
}
const speechmaticsKey = () => state.speechmaticsApiKey || process.env.SPEECHMATICS_API_KEY || '';

function patch(p) {
  state = { ...state, ...p };
  if (!state.showChat) Object.assign(state, { isChatMoreMenuOpen: false, isChatModesMenuOpen: false });
  if (!state.session) state.showSessionInactivityModal = false;
  const saved = Object.fromEntries(Object.keys(PERSISTED).map((k) => [k, state[k]]));
  saved.speechmaticsApiKey = sealKey(state.speechmaticsApiKey);
  fs.writeFileSync(STATE_FILE, JSON.stringify(saved, null, 2));
  update();
}

// ---------------------------------------------------------------- windows
let control, chat, dashboard, tray = null, loaded = false, quitting = false;
let lastDashboardFocus = 0, chatExpandedHeight = 500;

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
    width: 1050, height: 700, minWidth: 800, minHeight: 600, show: false, title: PRODUCT, autoHideMenuBar: true,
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

// The chat panel hangs 6px under the control pill, centred on it.
function positionChat() {
  const c = control.getBounds(), b = chat.getBounds();
  chat.setPosition(c.x + Math.round((c.width - b.width) / 2), c.y + c.height + 6);
}

function moveControlTo(x, y) {
  const wa = screen.getDisplayMatching({ x, y, width: 163, height: 50 }).workArea;
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  // Keep room under the pill for the chat panel.
  control.setPosition(clamp(x, wa.x, wa.x + wa.width - 163), clamp(y, wa.y, wa.y + wa.height - 50 - 150));
  positionChat();
}
const moveControlBy = (dx, dy) => { const [x, y] = control.getPosition(); moveControlTo(x + dx, y + dy); };
function resetControlPosition() {
  const { bounds, workArea } = screen.getDisplayMatching(control.getBounds());
  moveControlTo(bounds.x + Math.round((bounds.width - 163) / 2), workArea.y + 25);
  chatExpandedHeight = 500;
}

function chatHeight() {
  if (state.chatWindowIsExpanded) return chatExpandedHeight;
  if (state.isChatMoreMenuOpen || state.isChatModesMenuOpen) return 500;
  return (state.isInvisible ? 152 : 140) + (state.session ? 44 : 0); // + live transcript strip
}
function sizeChat() {
  if (chat.getContentSize()[1] !== chatHeight()) {
    chat.setResizable(true); // Windows ignores setSize on non-resizable windows.
    chat.setMinimumSize(0, 0);
    chat.setContentSize(540, chatHeight());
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
function dotIcon([r, g, b]) {
  const s = 16, buf = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const a = Math.max(0, Math.min(1, 7 - Math.hypot(x - 7.5, y - 7.5)));
    buf.set([b * a, g * a, r * a, 255 * a], (y * s + x) * 4); // BGRA, premultiplied
  }
  return nativeImage.createFromBitmap(buf, { width: s, height: s });
}

function updateTray() {
  // Like the original: no tray icon at all while invisible.
  if (!loaded || state.isInvisible) { tray?.destroy(); tray = null; return; }
  if (!tray) {
    tray = new Tray(dotIcon([120, 120, 140]));
    tray.setToolTip(PRODUCT);
    tray.on('click', () => openDashboard());
  }
  tray.setImage(dotIcon(state.session ? [220, 60, 50] : [120, 120, 140]));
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
  emitMessages();
  const wantsCloud = state.transcriptionProvider === 'speechmatics';
  const cloud = wantsCloud && !!speechmaticsKey();
  patch({
    session: {
      id: crypto.randomUUID(), createdAt: Date.now(), modeId: state.activeModeId,
      language: state.transcriptionLanguage, quality: state.transcriptionQuality, transcript: [],
      provider: cloud ? 'speechmatics' : 'local',
    },
    showChat: true, chatWindowIsExpanded: false,
  });
  startSegmenters(state.session);
  syncAudio();
  // Speechmatics sessions load only the VAD (the "who is talking" dots + deciding what audio to send).
  loadSpeechModels(state.session, {
    whisper: !cloud,
    note: wantsCloud && !cloud ? 'No Speechmatics API key set (Audio Settings), so this session uses local Whisper.' : null,
  });
  bumpActivity();
}

function loadSpeechModels(s, { whisper, note = null }) {
  patch({ transcriberStatus: note ?? (whisper ? 'Loading speech models (first time downloads them)…' : null) });
  Promise.all([whisper && transcriber.load(MODELS_DIR, s.language, s.quality), vad.loadVad(MODELS_DIR)])
    .then(() => {
      if (state.session?.id !== s.id) return;
      if (!note) patch({ transcriberStatus: null });
      // A note stays up for a while, then clears if nothing replaced it.
      else setTimeout(() => state.transcriberStatus === note && patch({ transcriberStatus: null }), 15000);
    })
    .catch((e) => patch({ transcriberStatus: `Speech model failed: ${e.message}` }));
}

// ---------------------------------------------------------------- audio → sentences → transcript
// A listener turns one audio source into transcript lines. Silero VAD always runs: it drives the "who is
// talking" dots and cuts sentences. The words come from either
// - local Whisper: one transcription per finished sentence, or
// - Speechmatics: audio is streamed while someone speaks and silence isn't sent (saves credits); when the
//   VAD hears the speaker stop, the utterance is closed (ForceEndOfUtterance) so its words arrive promptly.
// After a Speechmatics failure (key, quota, network…) the listener carries on with Whisper.
let segmenters = null;      // { me, them } listeners of the running session
const inflight = new Set(); // Whisper transcriptions not finished yet

function createListener({ cloud, language, quality, onSpeaking, onLine, onCloudError, onWhisperError }) {
  let stream = cloud ? speechmatics.createStream({
    apiKey: speechmaticsKey(), region: state.speechmaticsRegion, language,
    operatingPoint: quality === 'high' ? 'enhanced' : 'standard',
    onTranscript: onLine,
    onError: (e) => { stream = null; onCloudError(e); },
  }) : null;
  const seg = vad.createSegmenter(MODELS_DIR, {
    onSpeaking: (on) => { onSpeaking(on); if (!on) stream?.flush(); },
    onAudio: cloud ? (audio) => stream?.push(audio) : null,
    onSegment: (audio) => {
      if (stream) return;
      const job = transcriber.transcribe(MODELS_DIR, audio, language, quality)
        .then(onLine, onWhisperError)
        .finally(() => inflight.delete(job));
      inflight.add(job);
    },
  });
  return {
    push: seg.push,
    // Ends the sentence being spoken now and waits for its words (Speechmatics; Whisper is awaited via inflight).
    flush: async () => { await seg.flush(); await stream?.flush(); },
    // Switch to Whisper from here on.
    useLocal: () => { const s = stream; stream = null; return s?.close(); },
    // EndOfStream + disconnect, so no Speechmatics session is left open.
    close: () => stream?.close(),
  };
}

function startSegmenters(s) {
  let fellBack = false;
  const fallBack = (e) => {
    if (fellBack || state.session?.id !== s.id) return;
    fellBack = true;
    Object.values(segmenters ?? {}).forEach((l) => l.useLocal());
    loadSpeechModels(s, { whisper: true, note: `${e.message}. Using local Whisper for the rest of this session.` });
  };
  segmenters = Object.fromEntries(['me', 'them'].map((role) => [role, createListener({
    cloud: s.provider === 'speechmatics', language: s.language, quality: s.quality,
    onSpeaking: (on) => send(chat, 'voice-activity', { role, on }),
    onLine: (text) => {
      if (!text || state.session?.id !== s.id) return;
      patch({ session: { ...state.session, transcript: [...state.session.transcript, { role, text, createdAt: Date.now() }] } });
      bumpActivity();
    },
    onCloudError: fallBack,
    onWhisperError: (e) => patch({ transcriberStatus: `Transcription failed: ${e.message}` }),
  })]));
}

// Native recording runs while a session or the mic test needs it. me = mic (echo removed), them = speakers.
let audioTimer = null;
function syncAudio({ restart = false } = {}) {
  const want = !!segmenters || !!micTest;
  if (audioTimer && (!want || restart)) {
    clearInterval(audioTimer);
    audioTimer = null;
    native.stopCapture();
    patch({ audioError: null });
  }
  if (!want || audioTimer) return;
  native.startCapture({ micId: state.micDeviceId, echoCancel: state.micProcessing });
  audioTimer = setInterval(() => {
    const { me, them, error } = native.read();
    if (error && error !== state.audioError) patch({ audioError: error });
    if (me.length) { segmenters?.me.push(me); micTest?.push(me); }
    if (them.length) segmenters?.them.push(them);
  }, 100);
}

// When you ask, end the sentence being spoken right now and wait for pending transcriptions, so the
// question includes the latest words (the original uploads that unfinished audio for the same reason).
async function catchUpAudio() {
  if (!segmenters) return;
  await Promise.all(Object.values(segmenters).map((s) => s.flush()));
  await Promise.race([Promise.all(inflight), new Promise((r) => setTimeout(r, 8000))]);
}

let ending = false;
async function endSession() {
  if (!state.session || ending) return;
  ending = true;
  const listeners = Object.values(segmenters);
  segmenters = null;
  syncAudio();
  // Let Speechmatics deliver the last words (at most a few seconds) and free its sessions.
  await Promise.all(listeners.map((l) => l.close()));
  ending = false;
  const s = state.session;
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const mode = state.modes.find((m) => m.id === s.modeId);
  fs.writeFileSync(path.join(SESSIONS_DIR, `${s.id}.json`), JSON.stringify({
    ...s, endedAt: Date.now(), modeName: mode?.name ?? 'General',
    messages: messages.filter((m) => m.status !== 'running').map(({ screenshot, ...m }) => m),
  }, null, 2));
  clearTimeout(inactivityTimer);
  patch({ session: null });
}

// ---------------------------------------------------------------- chat
let messages = []; // { id, role, display, text, html, status, screenshot, error, transcriptUpTo }
let running = null, pending = null, lastModeKey = null;
const languageName = (code) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code.split('-')[0]);
const emitMessages = () => send(chat, 'chat-messages', messages);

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

// Mode/context once, then (only if attached) a screenshot note, the new transcript lines, and the question.
function buildMessage(text, since, withScreen) {
  const lines = (state.session?.transcript ?? []).filter((l) => l.createdAt > since);
  const mode = state.modes.find((m) => m.id === state.activeModeId);
  const modeKey = mode ? `${mode.id}:${mode.updatedAt}` : 'general';
  const sendMode = mode && modeKey !== lastModeKey;
  lastModeKey = modeKey;
  const files = sendMode && (mode.files ?? []).map((f) => `<file name="${f.name}">\n${f.text}\n</file>`).join('\n');
  const body = [
    sendMode && mode.prompt && `<instructions>\n${mode.prompt}\n</instructions>`,
    files && `<reference_files>\n${files}\n</reference_files>`,
    state.outputLanguage !== 'en-US' && `<output_language>\nRespond in ${languageName(state.outputLanguage)}.\n</output_language>`,
    state.smartMode && '<smart_mode>\nThink carefully and reason step by step before answering.\n</smart_mode>',
    withScreen && '<screen>\nA screenshot of my screen is attached.\n</screen>',
    lines.length && `<audio_transcript>\n${lines.map((l) => `- ${l.role === 'me' ? 'Me' : 'Them'}: ${l.text}`).join('\n')}\n</audio_transcript>`,
    text,
  ].filter(Boolean).join('\n\n');
  return { body, upTo: lines.at(-1)?.createdAt ?? since };
}

async function ask({ text, display, withScreen = false }) {
  patch({ chatWindowIsExpanded: true });
  if (running) { pending = { text, display, withScreen }; bridge.cancel(); return; } // newest question wins, like the original
  bumpActivity();
  withScreen ||= state.screenshotMode === 'always';
  const since = messages.findLast((m) => m.role === 'user')?.transcriptUpTo ?? 0;
  const user = { id: crypto.randomUUID(), role: 'user', text, display: display || text, withScreen };
  const reply = { id: crypto.randomUUID(), role: 'assistant', text: '', html: '', status: 'running' };
  messages.push(user, reply);
  running = reply;
  patch({ isChatRunning: true });
  emitMessages();
  try {
    if (!state.chatId) throw new Error(`No chat connected. Open ${PRODUCT} settings → AI chat and paste a chat link.`);
    const image = withScreen ? await screenshot() : null; // the screen as it is when you ask
    if (image) { user.screenshot = image.resize({ width: 480 }).toDataURL(); emitMessages(); }
    await catchUpAudio();
    const { body, upTo } = buildMessage(text, since, withScreen);
    user.transcriptUpTo = upTo;
    const r = await bridge.send({
      provider: bridge.PROVIDERS[state.provider], chatId: state.chatId, text: body, image,
      onUpdate: (u) => { Object.assign(reply, u); send(chat, 'chat-update', reply); },
    });
    Object.assign(reply, r, { status: 'complete' });
  } catch (e) {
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
  const r = await bridge.send({
    provider: bridge.PROVIDERS[state.provider], chatId: state.chatId,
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
  if ('chatId' in clean) clean.chatId = String(clean.chatId).trim().split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
  if (clean.showSessionInactivityModal === false) bumpActivity();
  const audioChanged = ['micDeviceId', 'micProcessing'].some((k) => k in clean && clean[k] !== state[k]);
  patch(clean);
  if (audioChanged) syncAudio({ restart: true });
});
ipcMain.handle('get-messages', () => messages);
ipcMain.on('ask', (_e, q) => ask(q));
ipcMain.on('chat-retry', () => {
  const i = messages.findLastIndex((m) => m.role === 'user');
  if (i < 0 || running) return;
  const { text, display, withScreen } = messages[i];
  messages = messages.slice(0, i);
  ask({ text, display, withScreen });
});
ipcMain.on('chat-dismiss-error', () => {
  messages = messages.filter((m) => m.status !== 'error');
  emitMessages();
});
ipcMain.on('copy-text', (_e, t) => clipboard.writeText(String(t)));
ipcMain.on('chat-window-resize', (_e, h) => {
  chatExpandedHeight = Math.min(Math.max(Math.ceil(h), 350), 640);
  if (state.chatWindowIsExpanded) sizeChat();
});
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

// Audio settings → Test Microphone: the same speech detection + Whisper a session uses, reported live.
let micTest = null;
ipcMain.on('mic-test', (_e, on) => {
  const previous = micTest;
  micTest = null;
  previous?.flush().then(() => previous.close()); // keep its last words, then free its Speechmatics session
  if (!on) { syncAudio(); return; }
  const heard = (t) => send(dashboard, 'mic-test-heard', t);
  // A running session already holds Speechmatics' 2 free concurrent sessions (me + them), so the test
  // uses local Whisper then. Otherwise it tests the selected provider (one session).
  const wantsCloud = state.transcriptionProvider === 'speechmatics';
  const cloud = wantsCloud && !!speechmaticsKey() && !state.session;
  if (wantsCloud && !cloud) {
    heard(state.session ? 'A session is using Speechmatics, so this test uses local Whisper.' : 'No Speechmatics API key set, so this test uses local Whisper.');
  }
  const test = micTest = createListener({
    cloud, language: state.transcriptionLanguage, quality: state.transcriptionQuality,
    onSpeaking: (speaking) => send(dashboard, 'mic-test-speaking', speaking),
    onLine: (t) => heard(t || '(speech detected, but no words recognised)'),
    onCloudError: (e) => { heard(`${e.message}. Testing with local Whisper instead.`); test.useLocal(); },
    onWhisperError: (e) => heard(`Transcription failed: ${e.message}`),
  });
  syncAudio({ restart: true }); // picks up the mic chosen in the dashboard
});
ipcMain.on('login', () => bridge.login(bridge.PROVIDERS[state.provider]));
ipcMain.handle('list-sessions', () => {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  return fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(SESSIONS_DIR, f), null)).filter(Boolean)
    .map(({ id, createdAt, endedAt, modeName, transcript, messages: m }) => ({
      id, createdAt, endedAt, modeName,
      preview: (m?.find((x) => x.role === 'user')?.display ?? transcript[0]?.text ?? 'No activity').slice(0, 120),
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
      toast = new Notification({ title: `${names[a]} is using your mic`, body: `Click to start ${PRODUCT} listening.` });
      toast.on('click', startSession);
      toast.show();
    }
  }
  meetingsSeen = now;
}

app.whenReady().then(() => {
  state.speechmaticsApiKey = openKey(state.speechmaticsApiKey);
  app.setAppUserModelId('com.glance.app'); // = build.appId; Windows toasts need it
  createWindows();
  update();
  screen.on('display-metrics-changed', () => moveControlBy(0, 0));
  setInterval(checkMeetings, 5000);
  // Updates come from GitHub Releases (see "build" in package.json); only an installed build can update.
  if (app.isPackaged) {
    const check = () => autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    check();
    setInterval(check, 6 * 3600e3);
  }
});
app.on('second-instance', () => openDashboard());
app.on('before-quit', () => {
  quitting = true;
  native.stopCapture();
  // Best effort: sends EndOfStream; the sockets close with the process either way, which ends the sessions.
  [...Object.values(segmenters ?? {}), micTest].forEach((l) => l?.close());
  for (const w of BrowserWindow.getAllWindows()) w.destroy(); // overlays are closable: false
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {});
