// Drives a logged-in ChatGPT / Claude web chat (by chat ID) inside a hidden window.
const { BrowserWindow, session } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ponytail: selectors checked against both live sites on 2026-12-04 (stop buttons unverified);
// when a site redesigns, fix them here. Old + new ChatGPT markup are both listed.
const PROVIDERS = {
  chatgpt: {
    name: 'ChatGPT',
    home: 'https://chatgpt.com/',
    url: (id) => `https://chatgpt.com/c/${id}`,
    input: 'div.ProseMirror[contenteditable="true"], #prompt-textarea',
    send: 'form button[aria-label^="Send"], #composer-submit-button, [data-testid="send-button"]',
    reply: '[data-chatgpt-assistant-response], [data-message-author-role="assistant"]',
    busy: 'form button[aria-label^="Stop"], [data-testid="stop-button"]',
  },
  claude: {
    name: 'Claude',
    home: 'https://claude.ai/',
    url: (id) => `https://claude.ai/chat/${id}`,
    input: 'div.ProseMirror[contenteditable="true"]',
    send: 'button[aria-label="Send message"]',
    reply: '[data-is-streaming]',
    busy: '[data-is-streaming="true"]',
  },
};

// When a provider's own selectors find nothing (the site changed), these find the question box and send button by
// shape: the last visible editable box / send-looking button. Answers have no such fallback: guessing which
// element is the answer could show your own question back as the reply.
const FALLBACK = { input: '[contenteditable="true"], textarea', send: 'button[aria-label*="send" i], button[type="submit"]' };

// Inside an answer, what isn't the answer: a heading only screen readers get ("Claude responded:", "ChatGPT said:"),
// the Copy / Retry toolbar, and the time ("just now", "2:07 AM"). Checked on claude.ai on 2026-12-24.
// TurnStatus: Claude's thinking summary ("Considering how to respond…"), seen on 2026-12-28.
const NOT_ANSWER = '.sr-only, [role="toolbar"], time, [data-testid="TurnStatus"]';

// An answer is finished SETTLE ms after the stop button went away with the text unchanged; or, if no stop button
// was ever seen (its selector drifted), after QUIET ms with no change. STALL: no answer and no stop button this
// long after sending = something is wrong.
// SENT: how long the question box may stay full after Send (the site normally empties it at once).
// ATTACH: how long a pasted picture may take to show up in the question box before it's pasted again.
// UPLOAD: how long its upload may take (8 s is normal for ChatGPT). JS: a page script that hasn't answered by then
// never will (the page crashed or hangs). LOAD: a page that hasn't loaded by then won't.
const TIMING = { SETTLE: 400, QUIET: 2500, STALL: 20000, SENT: 3000, ATTACH: 2500, UPLOAD: 45000, JS: 10000, LOAD: 30000 };

// ChatGPT sometimes writes two answers side by side and asks "Which response do you prefer?", and takes no new
// question until one is chosen. Doer always takes the one on the left, without asking. True if it chose.
// ponytail: matched by the button's text and a guessed test id, not yet seen live; if the choice still blocks,
// look at the real markup (bridge-check --show) and fix it here.
const PICK_LEFT = `(() => {
  const b = [...document.querySelectorAll('button')]
    .filter((e) => e.offsetParent && (/prefer-response/i.test(e.dataset.testid ?? '') || /^\\s*I prefer this( response)?\\s*$/i.test(e.textContent)))
    .sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left)[0];
  b?.click();
  return !!b;
})()`;

// ---------------------------------------------------------------- what went wrong
// Each failure carries a code, so the caller can decide (e.g. switch to the other chat provider).
const PROBLEMS = {
  auth: (p) => `You're not logged in to ${p.name}. Open Doer settings → AI chat → Log in.`,
  captcha: (p) => `${p.name} is asking to verify you're human. Open Doer settings → AI chat → Log in, complete the check, then close the window.`,
  limit: (p) => `${p.name} says you've reached a usage or rate limit.`,
  selector: (p, what) => `${p.name} has changed its page: Doer can't find ${what}. Update Doer.`,
  network: (p, why) => `Can't reach ${p.name} (${why}).`,
  crashed: (p) => `The ${p.name} page stopped responding.`,
  reloaded: (p) => `The ${p.name} page reloaded before the answer was complete.`,
  upload: (p) => `The screenshot didn't reach ${p.name}, so your question wasn't sent. Check your connection and try again.`,
  unknown_stall: (p) => `${p.name} didn't start answering within ${TIMING.STALL / 1000} s.`,
};
const cancelledError = () => Object.assign(new Error('Cancelled'), { cancelled: true });
const problem = (code, p, detail) => Object.assign(new Error(PROBLEMS[code](p, detail)), { code });

// In the page: the problem it shows, if any. Logged out and captcha are checked on every send, so only by signs that
// can't appear on a working page. withText (failure paths only: slow on a long chat) also looks for a limit message
// in the page's own visible text, skipping the conversation and the sidebar (an interview *about* rate limits, or an
// old chat titled "Rate limiter design", mustn't look like one). Only wording that says the limit was hit: a "close to
// your usage limit" warning isn't a failure.
// English only: in another language a limit shows up as unknown_stall instead.
const DIAGNOSE = (withText, conversation) => `(() => {
  if (/^just a moment/i.test(document.title) || document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-form, [name="cf-turnstile-response"]')) return 'captcha';
  if (/\\/(auth|login|log-in|signin)(\\/|$)/i.test(location.pathname) || document.querySelector('[data-testid="login-button"]')) return 'auth';
  if (!${withText}) return null;
  const skip = ${JSON.stringify(conversation)} + ', [data-message-author-role], [data-testid="user-message"], [contenteditable="true"], textarea, script, style, nav, aside, [role="navigation"]';
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let n; (n = walk.nextNode());) if (n.data.trim() && !n.parentElement?.closest(skip) && n.parentElement?.checkVisibility()) text += n.data + ' ';
  return /(reached|hit|exceeded) (your|the|our) ([\\w-]+ ){0,3}limit|limit (reached|exceeded)|too many (messages|requests)|out of ([\\w-]+ ){0,2}(usage|messages|credits)/i.test(text) ? 'limit' : null;
})()`;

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

// A promise from a page, or an error (gone) once the page has died or hasn't answered in ms: never waits forever.
function within(w, promise, ms) {
  let t;
  const late = new Promise((_, reject) => { t = setTimeout(() => { w.dead = true; reject(Object.assign(new Error('no answer'), { gone: true })); }, ms); });
  promise.catch(() => {}); // may still fail after the race is over
  return Promise.race([promise, w.gone, late])
    // Electron's own words for a page that went away under a running script.
    .catch((e) => { if (/disposed|destroyed|target closed/i.test(e.message)) { w.dead = true; e.gone = true; } throw e; })
    .finally(() => clearTimeout(t));
}

// Uploads each window has made since its last picture was pasted: { started, active, failed, at }. The sites enable
// Send, and show the picture, long before it has arrived, so only the requests themselves tell.
// Seen on 2026-12-28: claude.ai …/upload-file; chatgpt.com/backend-api/files…, then a PUT to *.oaiusercontent.com/files/.
const UPLOAD_URL = /\/upload|\/files?(\/|$|\?)/i;
const uploads = new Map(); // webContents id → its uploads
const requests = new Map(); // request id → the uploads it belongs to
let tracking = false;
function trackUploads(w) {
  const id = w.webContents.id;
  uploads.set(id, { started: 0, active: 0, failed: 0, at: 0 });
  w.once('closed', () => uploads.delete(id));
  if (tracking) return;
  tracking = true;
  const { webRequest } = chatSession(), all = { urls: ['<all_urls>'] };
  webRequest.onBeforeRequest(all, (d, cb) => {
    const u = uploads.get(d.webContentsId);
    if (u && (d.method === 'POST' || d.method === 'PUT') && UPLOAD_URL.test(d.url)) {
      u.started++; u.active++; u.at = Date.now();
      requests.set(d.id, u);
    }
    cb({});
  });
  const end = (failed) => (d) => {
    const u = requests.get(d.id);
    if (!u) return;
    requests.delete(d.id);
    u.active--; u.at = Date.now();
    if (failed || d.statusCode >= 400) u.failed++;
  };
  webRequest.onCompleted(all, end(false));
  webRequest.onErrorOccurred(all, end(true));
}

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
  // Rejects when the page's process dies: a script running in it then never answers.
  w.gone = new Promise((_, reject) => {
    const die = () => reject(Object.assign(new Error('gone'), { gone: true }));
    w.webContents.once('render-process-gone', die);
    w.once('closed', die);
  });
  w.gone.catch(() => { w.dead = true; });
  w.js = (code) => within(w, w.webContents.executeJavaScript(code, true), TIMING.JS);
  trackUploads(w);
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
async function getWorker() {
  if (worker && !worker.isDestroyed() && worker.dead) { // crashed or hung: start over
    // Its process has to be really gone first: a new window for the same site is put in the old one's process, hung or
    // dying as it is, and goes down with it.
    const old = worker, wc = old.webContents;
    worker = null;
    if (!wc.isCrashed()) {
      const ended = new Promise((r) => wc.once('render-process-gone', r));
      wc.forcefullyCrashRenderer();
      await Promise.race([ended, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (!old.isDestroyed()) old.destroy();
  }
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

// Polls check() until true. ms: gives up with `msg`. isCancelled: gives up at once.
async function waitFor(w, check, ms, msg, isCancelled = () => false) {
  const end = Date.now() + ms;
  while (!(await check().catch((e) => { if (e.gone) throw e; return false; }))) {
    if (isCancelled()) throw cancelledError();
    if (Date.now() > end) throw new Error(msg);
    await w.nextChange(250);
  }
}

// Loads the chat (a new one, at the provider's home page, when chatId is empty).
async function open(w, p, chatId) {
  const wc = w.webContents;
  const url = chatId ? p.url(encodeURIComponent(chatId)) : p.home;
  if (wc.getURL() !== url || w.stale) {
    w.stale = false;
    // The page is usable once its document is there: waiting for every last script and image took up to 20 s.
    let t;
    const ready = new Promise((resolve) => wc.once('dom-ready', resolve));
    const late = new Promise((_, reject) => { t = setTimeout(() => reject(problem('network', p, 'the page took too long to load')), TIMING.LOAD); });
    // ERR_ABORTED = the site redirected (e.g. to its login page): carry on, the checks below say what happened.
    const load = wc.loadURL(url).catch((e) => {
      if (/ERR_ABORTED/.test(e.message)) return ready;
      throw problem('network', p, e.message.split(' loading')[0]);
    });
    load.catch(() => {});
    late.catch(() => {});
    try { await Promise.race([ready, load, late, w.gone]); }
    catch (e) { w.stale = true; throw e; }
    finally { clearTimeout(t); }
  }
  await within(w, w.ready, TIMING.JS);
  await prepare(w, p);
}

// What Doer needs in the page; gone after a page load.
async function prepare(w, p) {
  await w.js(WATCH);
  // Hidden only in this hidden window, which nobody sees.
  await w.js(`(() => {
    if (document.getElementById('doer-hide')) return;
    const s = document.createElement('style');
    s.id = 'doer-hide';
    s.textContent = ${JSON.stringify(`:is(${p.reply}) :is(${NOT_ANSWER}) { display: none !important; }`)};
    document.head.append(s);
  })()`);
}

// One question. Any failure leaves the page to be loaded afresh for the next one, so a page in a bad state (an error
// screen, a half-sent question) never breaks the questions after it.
async function sendNow(w, opts) {
  try {
    if (opts.isCancelled?.()) throw cancelledError();
    return await sendIn(w, opts);
  } catch (e) {
    if (!e.cancelled) w.stale = true;
    throw e.gone ? Object.assign(problem('crashed', opts.provider), { cause: e }) : e;
  }
}

// text: the question, or a function returning it (called once the picture is on its way, so the upload doesn't wait).
async function sendIn(w, { provider: p, chatId, text, image, onUpdate = () => {}, onSent = () => {}, isCancelled = () => false }) {
  const wc = w.webContents, js = w.js;
  const $ = JSON.stringify;
  // The element for a selector, or else the last visible one matching its shape-based fallback.
  const find = (sel, fallback) => `(document.querySelector(${$(sel)}) ?? [...document.querySelectorAll(${$(fallback)})].filter((e) => e.offsetParent).pop())`;
  const input = find(p.input, FALLBACK.input), sendBtn = find(p.send, FALLBACK.send);
  const diagnose = (withText = false) => js(DIAGNOSE(withText, p.reply)).catch((e) => { if (e.gone) throw e; return null; });
  const until = (check, ms) => waitFor(w, check, ms, 'late', isCancelled).then(() => true, (e) => { if (e.gone || e.cancelled) throw e; return false; });
  const isBusy = () => js(`!!document.querySelector(${$(p.busy)})`);
  const stop = () => js(`document.querySelector(${$(p.busy)})?.matches('button') ? document.querySelector(${$(p.busy)}).click()
    : [...document.querySelectorAll('button[aria-label^="Stop"]')].filter((e) => e.offsetParent).pop()?.click()`);

  await open(w, p, chatId);
  await until(async () => !!(await js(`!!${input}`)) || !!(await diagnose()), 30000);
  const shown = await diagnose(); // logged out / captcha, even when a question box is shown (ChatGPT's logged-out chat)
  if (shown) throw problem(shown, p);
  // Nothing is typed or pasted unless the page is on the service's own site: a redirect elsewhere (usually a login
  // page) must never get the question, transcript or screenshot, least of all through the shape-based fallback.
  const origin = (u) => { try { return new URL(u).origin; } catch { return null; } };
  if (origin(wc.getURL()) !== origin(p.home)) throw problem('auth', p);
  if (!(await js(`!!${input}`))) throw problem((await diagnose(true)) ?? 'selector', p, 'the question box');
  if (chatId && !wc.getURL().includes(chatId)) throw new Error(`Chat not found on ${p.name}: check the chat link in Doer settings → AI chat.`);
  await prepare(w, p); // the page may have loaded itself again since open()
  if (await js(PICK_LEFT)) await w.nextChange(1000); // a choice left over from the last answer blocks the box
  // An answer still being written (cancelled, or asked for in another window) would block this question, or be
  // taken for its answer.
  if (await isBusy()) { await stop(); await until(async () => !(await isBusy()), 5000); }

  // Old turns get virtualized (unmounted), so mark existing replies instead of counting them.
  await js(`document.querySelectorAll(${$(p.reply)}).forEach((e) => { e.dataset.doerSeen = '1'; })`);
  const newest = `[...document.querySelectorAll(${$(p.reply)})].filter((e) => !e.dataset.doerSeen).pop()`;

  // An empty box: a question that never went out (or a draft the site kept, pictures included) must not go along.
  const composer = `(${input}?.closest('form, fieldset') ?? ${input}?.parentElement?.parentElement ?? document.body)`;
  const pictures = `[...${composer}.querySelectorAll('button[aria-label^="Remove"]')]`;
  const count = () => js(`${pictures}.length`);
  const attached = async () => (await count()) > 0;
  const empty = async () => {
    for (let i = 0; i < 10 && await attached(); i++) { await js(`${pictures}[0]?.click()`); await w.nextChange(200); }
    await js(`${input}.focus(); document.execCommand('selectAll'); document.execCommand('delete')`);
  };
  await empty();

  // The picture: pasted until it shows in the box (a page still starting up, or just done answering, ignores a paste),
  // then waited for until it has really been uploaded. Never sent without: the answer would be about nothing.
  if (image) {
    const data = image.toJPEG(85).toString('base64'); // a third of the PNG, so it's there sooner; text stays sharp
    const paste = () => js(`(() => {
      const bin = atob(${$(data)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'screen.jpg', { type: 'image/jpeg' }));
      ${input}.focus();
      ${input}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    const up = uploads.get(wc.id);
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      if (i) { await empty(); await until(async () => false, 1500 * i); } // a short drop in the connection may be over by then
      Object.assign(up, { started: 0, active: 0, failed: 0, at: Date.now() });
      await paste();
      if (!(await until(async () => up.started > 0 || await attached(), TIMING.ATTACH))) continue;
      // Uploaded: every request done (ChatGPT makes three, one after another). None seen in 8 s: the site uploads
      // some other way, so go by the picture being shown.
      await until(async () => up.failed > 0 || (up.started ? !up.active && Date.now() - up.at > 400 : Date.now() - up.at > 8000), TIMING.UPLOAD);
      // Exactly one: claude.ai puts back the picture of a question that never went out a while after loading.
      ok = !up.failed && !up.active && await until(async () => (await count()) === 1, 2000);
    }
    if (!ok) { await empty(); throw problem('upload', p); }
  }

  const question = typeof text === 'function' ? await text() : text;
  if (isCancelled()) throw cancelledError();
  const boxText = () => js(`((e) => (e ? e.value ?? e.innerText : '').trim())(${input})`);
  const boxEmpty = async () => !(await boxText());
  // Typed again if the page dropped it (same reason as the picture), or put an old draft back next to it.
  const size = (s) => s.replace(/\s/g, '').length;
  const typed = async () => { const n = size(await boxText()); return n > 0 && n <= size(question) + 5; };
  if (!image && await attached()) await empty();
  for (let i = 0; i < 3 && !(await typed()); i++) {
    await js(`${input}.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, ${$(question)})`);
    await until(typed, 1000);
  }

  const stuck = image ? 'upload' : 'selector'; // with a picture, that's what usually holds a question back
  const canSend = () => js(`(b => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true')(${sendBtn})`);
  if (!(await until(canSend, 10000))) {
    const why = await diagnose(true); // a limit often disables the send button
    throw problem(why ?? stuck, p, (await js(`!!${sendBtn}`)) ? 'a send button that works' : 'the send button');
  }
  if (isCancelled()) throw cancelledError();
  await js(`${sendBtn}.click()`);
  // Sent = the box emptied. Else press Enter (a real key press, for a site that ignores a scripted click). Still
  // full: say why, and read no answer: the newest one on the page would be an old one.
  // From here on a cancel no longer means "not sent", so it's only looked at once an answer can be stopped.
  const sent = () => waitFor(w, boxEmpty, TIMING.SENT, 'late').then(() => true, (e) => { if (e.gone) throw e; return false; });
  if (!(await sent())) {
    await js(`${input}.focus()`);
    for (const type of ['rawKeyDown', 'char', 'keyUp']) {
      await within(w, wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'char' && { text: '\r' }) }), TIMING.JS);
    }
    if (!(await sent())) throw problem((await diagnose(true)) ?? stuck, p, 'a send button that works');
  }
  onSent();

  // The answer's text (NOT_ANSWER is hidden in this page, see prepare(), so innerText leaves it out) and markup.
  // null: the page loaded itself again. Its old answers are no longer marked, so none of them may be read.
  const read = `(() => {
    if (!window.__doerWatching) return null;
    const r = ${newest}, busy = !!document.querySelector(${$(p.busy)});
    if (!r) return [null, '', busy];
    const c = r.cloneNode(true);
    c.querySelectorAll(${$(NOT_ANSWER)}).forEach((e) => e.remove());
    return [r.innerText.trim(), c.innerHTML, busy];
  })()`;
  const start = Date.now();
  let last = '', lastHtml = '', changed = start, sawBusy = false, checked = start, alive = start, cancelledAt = 0;
  for (;;) {
    if (await js(PICK_LEFT)) changed = Date.now(); // two answers: the left one stays; wait for it to settle
    const now = Date.now(), seen = await js(read);
    if (!seen) throw problem('reloaded', p);
    const [t, html, busy] = seen;
    sawBusy ||= busy;
    if (busy || t !== null) alive = now;
    if (isCancelled()) {
      // Stopped once there is something to stop, so it can't turn up later as the answer to the next question.
      cancelledAt ||= now;
      if (busy) await stop().catch(() => {});
      if (!busy && (sawBusy || t !== null)) throw cancelledError();
      if (now - cancelledAt > 4000) { w.stale = true; throw cancelledError(); }
    } else {
      if (t && t !== last) { last = t; changed = now; onUpdate({ text: t, html }); }
      if (t !== null) lastHtml = html; // the newest markup, even when only it changed
      if (!busy && last && now - changed >= (sawBusy ? TIMING.SETTLE : TIMING.QUIET)) {
        // The chat's ID now: for a new chat, the one the site just gave it.
        const id = wc.getURL().split(/[?#]/)[0].split('/').filter(Boolean).pop();
        return { text: last, html: lastHtml, how: sawBusy ? 'stop-button' : 'quiet', chatId: chatId || id };
      }
      // Nothing yet, and the page isn't working on it: a problem. Say which, if the page shows it.
      if (!busy && !last && now - start > 1500 && now - checked >= 1000) {
        checked = now;
        const why = await diagnose(true);
        if (why) throw problem(why, p);
      }
      if (!busy && !last && now - alive > TIMING.STALL) throw problem('unknown_stall', p);
      if (now - Math.max(changed, start) > 2 * 60000) throw problem('unknown_stall', p); // "working" but nothing new
    }
    await w.nextChange(busy || !last ? 250 : 100);
  }
}

// Live questions: one worker window, so they run one at a time.
let chain = Promise.resolve();
const live = new Set(); // questions asked and not finished, each with its own cancelled flag
function send(opts) {
  const job = { cancelled: false };
  live.add(job);
  const result = chain.then(async () => sendNow(await getWorker(), { ...opts, isCancelled: () => job.cancelled })).finally(() => live.delete(job));
  chain = result.catch(() => {});
  return result;
}
// Stops every question not finished yet: one still waiting is never sent, one streaming has its stop button clicked.
function cancel() { for (const job of live) job.cancelled = true; }

// Opens the chat ahead of the first question, so that question doesn't wait for the page to load. Best effort.
function warmup({ provider, chatId }) {
  if (!provider) return;
  chain = chain.then(async () => open(await getWorker(), provider, chatId)).catch(() => {});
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

// ---------------------------------------------------------------- selector updates
// When a site changes its page, fixed selectors can reach users without an app release: a selectors.json signed with
// Doer's Ed25519 key (tools/sign-selectors.js; the private key never enters the repo) is published on the GitHub
// release tagged "selectors" (a prerelease, so the auto-updater ignores it). Only data, never code, and only these
// fields; anything unsigned or malformed is ignored and the built-in selectors stay.
const SELECTORS_KEY = 'MCowBQYDK2VwAyEAjQOmBpUpTd3qfpYmKA2fCsMF5w/iHhmCHoduVb2t6Ck='; // public key (SPKI, base64)
const SELECTORS_URL = 'https://github.com/mrcoffeebean14/doer/releases/download/selectors/';
const SELECTOR_FIELDS = ['input', 'send', 'reply', 'busy'];

// Applies a signed selectors.json ({ providers: { chatgpt: { input, send, reply, busy }, claude: {...} } }).
// True when the signature is valid and it was applied.
function applySignedSelectors(data, sig, publicKey = SELECTORS_KEY) {
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    ok = crypto.verify(null, data, key, Buffer.from(String(sig).trim(), 'base64'));
  } catch { return false; }
  if (!ok) return false;
  let json;
  try { json = JSON.parse(data); } catch { return false; }
  for (const [name, sel] of Object.entries(json?.providers ?? {})) {
    if (!PROVIDERS[name] || typeof sel !== 'object') continue;
    for (const f of SELECTOR_FIELDS) if (typeof sel[f] === 'string' && sel[f] && sel[f].length < 500) PROVIDERS[name][f] = sel[f];
  }
  return true;
}

// Uses the cached update, then fetches a newer one (at most hourly). Best effort: offline just keeps what's there.
let lastFetch = 0;
async function updateSelectors(dir) {
  const file = (n) => path.join(dir, `selectors.${n}`);
  try { applySignedSelectors(fs.readFileSync(file('json')), fs.readFileSync(file('sig'), 'utf8')); } catch {}
  if (Date.now() - lastFetch < 3600e3) return;
  lastFetch = Date.now();
  try {
    const get = async (n) => {
      const r = await fetch(SELECTORS_URL + `selectors.${n}`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    };
    const [data, sig] = await Promise.all([get('json'), get('sig')]);
    if (applySignedSelectors(data, sig.toString())) {
      fs.writeFileSync(file('json'), data);
      fs.writeFileSync(file('sig'), sig);
    }
  } catch {} // not published yet, or offline
}

// Google refuses to sign anyone in inside an app's embedded browser (it could read the password) and shows this page.
// That can't be got around, only explained: the login window goes back to the service and says to use email instead.
// Only on Google's own sign-in site, by its exact path or its title there.
function isGoogleRefusal(url, title = '') {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.origin === 'https://accounts.google.com'
    && (/^\/(v\d+\/)?signin\/rejected/.test(u.pathname) || /couldn.t sign you in/i.test(title));
}
const GOOGLE_HELP = 'Google doesn’t allow signing in inside apps. Choose “Continue with email” with the same address instead '
  + '(if your account only ever used Google, use “Forgot password” to set a password first).';

function login(p) {
  const w = new BrowserWindow({
    width: 1100, height: 850, title: 'Log in, then close this window', autoHideMenuBar: true,
    webPreferences: { session: chatSession() },
  });
  const wc = w.webContents;
  let refused = false;
  const origin = (u) => { try { return new URL(u).origin; } catch { return null; } };
  // Once per refusal: back to the service's page, then nothing more until the banner is shown there.
  const check = () => {
    if (refused || w.isDestroyed() || !isGoogleRefusal(wc.getURL(), wc.getTitle())) return;
    refused = true;
    wc.loadURL(p.home).catch(() => {});
  };
  for (const e of ['did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(e, check);
  // Back on the service's own site: a banner saying why, and what to do (plain text, with a close button).
  wc.on('did-finish-load', () => {
    if (!refused || origin(wc.getURL()) !== origin(p.home)) return;
    refused = false;
    wc.executeJavaScript(`(() => {
      const d = document.createElement('div');
      d.id = 'doer-google-help';
      d.textContent = ${JSON.stringify(GOOGLE_HELP)};
      d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:12px 44px 12px 16px;background:#1a56db;color:#fff;font:14px system-ui,sans-serif';
      const x = document.createElement('button');
      x.textContent = '×';
      x.setAttribute('aria-label', 'Close');
      x.style.cssText = 'position:absolute;right:10px;top:6px;border:0;background:none;color:#fff;font-size:20px';
      x.onclick = () => d.remove();
      d.append(x);
      document.documentElement.append(d);
    })()`).catch(() => {});
  });
  w.loadURL(p.home);
  // The chat page is loaded again before the next question, to pick up the new login. Not now: it may be answering.
  w.on('closed', () => { if (worker) worker.stale = true; });
  return w;
}

module.exports = { PROVIDERS, TIMING, chatSession, send, sendFresh, cancel, warmup, login, isGoogleRefusal, applySignedSelectors, updateSelectors };
