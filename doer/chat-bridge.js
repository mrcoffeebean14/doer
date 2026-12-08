// Drives a logged-in ChatGPT / Claude web chat (by chat ID) inside a hidden window.
const { BrowserWindow, session } = require('electron');

// ponytail: selectors checked against both live sites on 2026-12-04 (stop buttons unverified);
// when a site redesigns, fix them here. Old + new ChatGPT markup are both listed.
const PROVIDERS = {
  chatgpt: {
    home: 'https://chatgpt.com/',
    url: (id) => `https://chatgpt.com/c/${id}`,
    input: 'div.ProseMirror[contenteditable="true"], #prompt-textarea',
    send: 'form button[aria-label^="Send"], #composer-submit-button, [data-testid="send-button"]',
    reply: '[data-chatgpt-assistant-response], [data-message-author-role="assistant"]',
    busy: 'form button[aria-label^="Stop"], [data-testid="stop-button"]',
  },
  claude: {
    home: 'https://claude.ai/',
    url: (id) => `https://claude.ai/chat/${id}`,
    input: 'div.ProseMirror[contenteditable="true"]',
    send: 'button[aria-label="Send message"]',
    reply: '[data-is-streaming]',
    busy: '[data-is-streaming="true"]',
  },
};

// An answer is finished SETTLE ms after the stop button went away with the text unchanged; or, if no stop button
// was ever seen (its selector drifted), after QUIET ms with no change.
const TIMING = { SETTLE: 400, QUIET: 2500 };

function chatSession() {
  const s = session.fromPartition('persist:chat');
  // Present as plain Chrome; some sites refuse to log in inside "Electron".
  s.setUserAgent(s.getUserAgent().replace(/ (Electron|doer)\/\S+/g, ''));
  return s;
}

// In the page: calls __doerPush (a DevTools binding, see createWorker) at most every 50 ms while the page changes,
// so Doer's waits wake as soon as something happens. Injected JS is lost on a page load: open() reinstalls it.
const WATCH = `(() => {
  if (window.__doerWatching) return;
  window.__doerWatching = true;
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; window.__doerPush?.(''); }, 50);
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
})()`;

// A hidden chat window. Shown off-screen rather than hidden so the page keeps rendering while it streams.
function createWorker() {
  const w = new BrowserWindow({
    x: -4000, y: -4000, width: 1100, height: 900, show: false, frame: false,
    skipTaskbar: true, focusable: false,
    webPreferences: { session: chatSession(), backgroundThrottling: false },
  });
  w.setContentProtection(true);
  w.showInactive();
  const dbg = w.webContents.debugger;
  dbg.attach();
  let wake = null;
  dbg.on('message', (_e, method, params) => {
    if (method === 'Runtime.bindingCalled' && params.name === '__doerPush') wake?.();
  });
  // The binding survives page loads. Focus emulation lets focus()/execCommand work without OS focus.
  w.ready = Promise.all([
    dbg.sendCommand('Runtime.addBinding', { name: '__doerPush' }),
    dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }),
  ]);
  // Resolves on the page's next change, or after ms at the latest (in case a change isn't reported).
  w.nextChange = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(t); wake = null; resolve(); };
    const t = setTimeout(done, ms);
    wake = done;
  });
  return w;
}

let worker = null;
function getWorker() {
  if (!worker || worker.isDestroyed()) worker = createWorker();
  return worker;
}

// Closes a temporary worker. close(), not destroy(): a page loaded right after a destroyed one on the same
// session fails (ERR_FAILED).
function closeWorker(w) {
  if (w.isDestroyed()) return Promise.resolve();
  const closed = new Promise((r) => w.once('closed', r));
  w.close();
  return closed;
}

async function waitFor(w, check, ms, msg) {
  const end = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    if (Date.now() > end) throw new Error(msg);
    await w.nextChange(250);
  }
}

// Loads the chat (a new one, at the provider's home page, when chatId is empty).
async function open(w, p, chatId) {
  const wc = w.webContents;
  const url = chatId ? p.url(encodeURIComponent(chatId)) : p.home;
  if (wc.getURL() !== url) await wc.loadURL(url);
  await w.ready;
  await wc.executeJavaScript(WATCH, true);
}

async function sendNow(w, { provider: p, chatId, text, image, onUpdate = () => {}, onSent = () => {}, isCancelled = () => false }) {
  const wc = w.webContents;
  const js = (code) => wc.executeJavaScript(code, true);
  const $ = JSON.stringify;

  await open(w, p, chatId);
  await waitFor(w, () => js(`!!document.querySelector(${$(p.input)})`), 30000,
    'Chat box not found. Log in first and check the chat ID.');
  if (chatId && !wc.getURL().includes(chatId)) throw new Error('Chat not found: wrong chat ID, or not logged in.');

  // Old turns get virtualized (unmounted), so mark existing replies instead of counting them.
  await js(`document.querySelectorAll(${$(p.reply)}).forEach((e) => { e.dataset.doerSeen = '1'; })`);
  const newest = `[...document.querySelectorAll(${$(p.reply)})].filter((e) => !e.dataset.doerSeen).pop()`;
  await js(`document.querySelector(${$(p.input)}).focus()`);

  if (image) {
    await js(`(() => {
      const bin = atob(${$(image.toPNG().toString('base64'))});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
      document.querySelector(${$(p.input)}).dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
  }
  await js(`document.execCommand('insertText', false, ${$(text)})`);

  await waitFor(w, () => js(`(b => !!b && !b.disabled)(document.querySelector(${$(p.send)}))`), 60000,
    'Send button stayed disabled (did the screenshot upload fail?)');
  await js(`document.querySelector(${$(p.send)}).click()`);
  onSent();

  await waitFor(w, () => js(`!!${newest}`), 60000, 'No reply appeared.');

  const read = `(() => { const r = ${newest}; return [r?.innerText ?? null, r?.innerHTML ?? '', !!document.querySelector(${$(p.busy)})]; })()`;
  const start = Date.now();
  let last = '', lastHtml = '', changed = Date.now(), sawBusy = false;
  for (;;) {
    if (isCancelled()) {
      await js(`document.querySelector(${$(p.busy)})?.click()`).catch(() => {});
      throw Object.assign(new Error('Cancelled'), { cancelled: true });
    }
    const [t, html, busy] = await js(read);
    const now = Date.now();
    sawBusy ||= busy;
    if (t !== null && t !== last) { last = t; lastHtml = html; changed = now; onUpdate({ text: t, html }); }
    if (!busy && last && now - changed >= (sawBusy ? TIMING.SETTLE : TIMING.QUIET)) {
      // The chat's ID now: for a new chat, the one the site just gave it.
      const id = wc.getURL().split(/[?#]/)[0].split('/').filter(Boolean).pop();
      return { text: last, html: lastHtml, how: sawBusy ? 'stop-button' : 'quiet', chatId: chatId || id };
    }
    if (now - start > 5 * 60000) throw new Error('Reply timed out.');
    await w.nextChange(busy || !last ? 250 : 100);
  }
}

// Live questions: one worker window, so they run one at a time.
let chain = Promise.resolve();
let cancelled = false;
function send(opts) {
  const job = chain.then(() => { cancelled = false; return sendNow(getWorker(), { ...opts, isCancelled: () => cancelled }); });
  chain = job.catch(() => {});
  return job;
}
// Stops the reply currently streaming (clicks the site's stop button).
function cancel() { cancelled = true; }

// Opens the chat ahead of the first question, so that question doesn't wait for the page to load. Best effort.
function warmup({ provider, chatId }) {
  if (!provider) return;
  chain = chain.then(() => open(getWorker(), provider, chatId)).catch(() => {});
}

// Meeting notes: in a new chat, in a window of their own that's closed afterwards. Never in the live chat: the
// site refuses a second message while one is streaming, and the live window could read the notes as its answer.
let notesChain = Promise.resolve();
function sendFresh(opts) {
  const job = notesChain.then(async () => {
    const w = createWorker();
    try { return await sendNow(w, { ...opts, chatId: '' }); } finally { await closeWorker(w); }
  });
  notesChain = job.catch(() => {});
  return job;
}

function login(p) {
  const w = new BrowserWindow({
    width: 1100, height: 850, title: 'Log in, then close this window',
    webPreferences: { session: chatSession() },
  });
  w.loadURL(p.home);
  // Start the worker fresh so it picks up the new login cookies.
  w.on('closed', () => { worker?.destroy(); worker = null; });
}

module.exports = { PROVIDERS, TIMING, chatSession, send, sendFresh, cancel, warmup, login };
