// Live check of the chat sites Doer drives, through Doer's own chat-bridge.js: are the page elements Doer looks
// for still there, and how fast does a real answer come back? Run before each release, and to measure the answer
// path before and after a change. Uses Doer's logged-in chat session (close Doer first: two apps can't share it).
// Sends one short message into the chat (the one saved in Doer's settings unless --chat).
//
//   node tools/bridge-check.js [--provider chatgpt|claude|all] [--chat <id|url>] [--prompt "..."]
//   node tools/bridge-check.js --no-send     page elements only, nothing is sent
//   node tools/bridge-check.js --typing      also time typing vs pasting a long message (nothing is sent)
//   node tools/bridge-check.js --fake        against test/fake-chat.html (no account needed)
//   node tools/bridge-check.js --show        show the chat window (e.g. to see why it fails)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { parseArgs } = require('util');

const args = process.argv.slice(process.versions.electron ? process.argv.indexOf(__filename) + 1 : 2);
const { values: o } = parseArgs({
  args,
  options: {
    provider: { type: 'string' }, chat: { type: 'string' }, prompt: { type: 'string', default: 'Reply with just the single word: OK' },
    'no-send': { type: 'boolean' }, fake: { type: 'boolean' }, show: { type: 'boolean' }, typing: { type: 'boolean' },
  },
});

// Started with plain node: run this file inside Electron instead.
if (!process.versions.electron) {
  const r = require('child_process').spawnSync(require('electron'), [__filename, ...args], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const { app, BrowserWindow } = require('electron');
const userData = o.fake ? fs.mkdtempSync(path.join(os.tmpdir(), 'doer-bridge-check-')) : path.join(app.getPath('appData'), 'doer');
app.setPath('userData', userData); // Doer's data folder, for its chat logins
const bridge = require('../chat-bridge');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chatIdOf = (v) => String(v ?? '').trim().split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
const ms = (v) => (v == null ? '-' : `${v} ms`);

// Page elements, checked in a window of their own (nothing is sent).
async function checkElements(p, url) {
  const win = new BrowserWindow({ x: -4000, y: -4000, width: 1100, height: 900, show: false, webPreferences: { session: bridge.chatSession() } });
  if (o.show) win.setBounds({ x: 40, y: 40, width: 1100, height: 900 });
  win.showInactive();
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const count = (sel) => js(`document.querySelectorAll(${JSON.stringify(sel)}).length`).catch(() => 0);
  try {
    const t0 = Date.now();
    await win.loadURL(url);
    let input = 0;
    for (const end = Date.now() + 30000; !(input = await count(p.input)) && Date.now() < end;) await sleep(100);
    const found = { loadMs: Date.now() - t0, url: win.webContents.getURL(), input, send: await count(p.send), replies: await count(p.reply) };
    if (o.typing && input) found.typing = await timeTyping(js, p);
    return found;
  } finally {
    // close(), not destroy(): a page loaded right after a destroyed one on the same session fails (ERR_FAILED).
    const closed = new Promise((r) => win.once('closed', r));
    win.close();
    await closed;
  }
}

// Typing a long message (as Doer does: execCommand insertText) vs pasting it in one go. A site may turn a long
// paste into an attachment instead of text; that's reported too. The box is cleared after each; nothing is sent.
async function timeTyping(js, p) {
  const text = 'Long transcript line for the typing test. '.repeat(500); // ~21,000 characters
  const $ = JSON.stringify;
  const box = `document.querySelector(${$(p.input)})`;
  const clear = () => js(`${box}.focus(); document.execCommand('selectAll'); document.execCommand('delete')`);
  const result = {};
  for (const [way, code] of [
    ['typed', `document.execCommand('insertText', false, ${$(text)})`],
    ['pasted', `(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${$(text)});
      ${box}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); })()`],
  ]) {
    await clear();
    const t0 = Date.now();
    await js(`${box}.focus(); ${code}`);
    let len = 0;
    for (const end = Date.now() + 10000; (len = await js(`${box}.innerText.length`)) < text.length * 0.9 && Date.now() < end;) await sleep(20);
    result[way] = { ms: Date.now() - t0, asText: len >= text.length * 0.9 };
    await clear();
  }
  return result;
}

// One real question through bridge.send, timed the way Doer times it (main.js ask()).
async function timeAnswer(p, chatId) {
  const t0 = Date.now();
  const t = { sentMs: null, firstWordMs: null, totalMs: null };
  const r = await bridge.send({
    provider: p, chatId, text: o.prompt,
    onSent: () => { t.sentMs = Date.now() - t0; },
    onUpdate: (u) => { if (u.text && t.firstWordMs == null) t.firstWordMs = Date.now() - t0; },
  });
  t.totalMs = Date.now() - t0;
  return { ...t, ...r };
}

app.whenReady().then(async () => {
  let ok = true;
  try {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(path.join(userData, 'state.json'), 'utf8')); } catch {}
    const names = o.provider === 'all' ? ['chatgpt', 'claude'] : [o.provider ?? saved.provider ?? 'chatgpt'];
    for (const name of names) {
      let p = bridge.PROVIDERS[name];
      if (!p) throw new Error(`unknown provider ${name}`);
      const chatId = chatIdOf(o.chat ?? (o.fake ? 'probe' : saved.chatIds?.[name] ?? (saved.provider === name ? saved.chatId : '')));
      if (o.fake) {
        const page = pathToFileURL(path.join(__dirname, '..', 'test', 'fake-chat.html')).href;
        p = bridge.PROVIDERS[name] = { ...p, home: page, url: (id) => `${page}#${id}` };
      }
      console.log(`\n${name}${chatId ? ` chat ${chatId}` : ' (no chat saved: pass --chat)'}`);
      if (!chatId) { ok = false; continue; }

      const el = await checkElements(p, p.url(encodeURIComponent(chatId)));
      const fine = el.input > 0 && el.url.includes(chatId);
      console.log(`  page loaded in ${ms(el.loadMs)}: question box ${el.input ? 'found' : 'MISSING'}, send button ${el.send ? 'found' : 'not shown yet (normal before typing)'}, earlier answers ${el.replies}`);
      if (el.typing) for (const [way, r] of Object.entries(el.typing)) {
        console.log(`  ${way} 21k chars: ${r.asText ? `${r.ms} ms` : 'did not land as text (the site may have made it an attachment)'}`);
      }
      if (!el.url.includes(chatId)) console.log(`  redirected to ${el.url}: logged out, or the chat doesn't exist`);
      if (!fine) { ok = false; continue; }
      if (o['no-send']) continue;

      try {
        const r = await timeAnswer(p, chatId);
        console.log(`  answer: sent after ${ms(r.sentMs)} (load + typing), first words ${ms(r.firstWordMs)}, finished ${ms(r.totalMs)}${r.how ? ` (${r.how})` : ''}`);
        console.log(`  reply: ${JSON.stringify(r.text.replace(/\s+/g, ' ').slice(0, 80))}`);
      } catch (e) {
        ok = false;
        console.log(`  FAILED${e.code ? ` [${e.code}]` : ''}: ${e.message}`);
      }
    }
  } catch (e) {
    ok = false;
    console.error(e.message);
  }
  console.log(ok ? '\nPASS' : '\nFAIL');
  if (o.fake) try { fs.rmSync(userData, { recursive: true, force: true }); } catch {} // Electron may still hold it
  app.exit(ok ? 0 : 1);
});
