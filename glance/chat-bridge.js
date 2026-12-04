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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms, msg) {
  const end = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    if (Date.now() > end) throw new Error(msg);
    await sleep(250);
  }
}

function chatSession() {
  const s = session.fromPartition('persist:chat');
  // Present as plain Chrome; some sites refuse to log in inside "Electron".
  s.setUserAgent(s.getUserAgent().replace(/ (Electron|glance)\/\S+/g, ''));
  return s;
}

let worker = null;
function getWorker() {
  if (worker && !worker.isDestroyed()) return worker;
  // Shown off-screen rather than hidden so the page keeps rendering while it streams.
  worker = new BrowserWindow({
    x: -4000, y: -4000, width: 1100, height: 900, show: false, frame: false,
    skipTaskbar: true, focusable: false,
    webPreferences: { session: chatSession(), backgroundThrottling: false },
  });
  worker.setContentProtection(true);
  worker.showInactive();
  worker.webContents.debugger.attach();
  return worker;
}

async function send({ provider: p, chatId, text, image, onText = () => {} }) {
  const wc = getWorker().webContents;
  const js = (code) => wc.executeJavaScript(code, true);
  const $ = JSON.stringify;

  const url = p.url(encodeURIComponent(chatId));
  if (wc.getURL() !== url) await wc.loadURL(url);
  // Lets focus()/execCommand work even though this window never has OS focus.
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

  await waitFor(() => js(`!!document.querySelector(${$(p.input)})`), 30000,
    'Chat box not found. Log in first and check the chat ID.');
  if (!wc.getURL().includes(chatId)) throw new Error('Chat not found: wrong chat ID, or not logged in.');

  // Old turns get virtualized (unmounted), so mark existing replies instead of counting them.
  await js(`document.querySelectorAll(${$(p.reply)}).forEach((e) => { e.dataset.glanceSeen = '1'; })`);
  const newest = `[...document.querySelectorAll(${$(p.reply)})].filter((e) => !e.dataset.glanceSeen).pop()`;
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

  await waitFor(() => js(`(b => !!b && !b.disabled)(document.querySelector(${$(p.send)}))`), 60000,
    'Send button stayed disabled (did the screenshot upload fail?)');
  await js(`document.querySelector(${$(p.send)}).click()`);

  await waitFor(() => js(`!!${newest}`), 60000, 'No reply appeared.');

  const read = `(() => [${newest}?.innerText ?? null, !!document.querySelector(${$(p.busy)})])()`;
  const start = Date.now();
  let last = '', changed = Date.now();
  for (;;) {
    const [t, busy] = await js(read);
    if (t !== null && t !== last) { last = t; changed = Date.now(); onText(t); }
    // 2.5s of silence with no stop button = done (covers a stop-button selector that drifted).
    else if (!busy && Date.now() - changed > 2500) return last;
    if (Date.now() - start > 5 * 60000) throw new Error('Reply timed out.');
    await sleep(300);
  }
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

module.exports = { PROVIDERS, send, login };
