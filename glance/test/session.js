// Boots the real app with test/speech.wav as a fake microphone (5 s loop: a sentence, then a pause) and checks:
// the sentence reaches the shared transcript; asking mid-sentence still includes that sentence (catch-up);
// the overlay sits under the pill; ending the session saves it.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

// Stand-in for the native module: the "mic" loops speech.wav in real time, the speakers are silent.
const fs = require('fs');
const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
const pcm = wav.subarray(wav.indexOf('data') + 8);
const loop = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
let pos = null, last = 0;
const fakeNative = {
  listInputDevices: () => [{ id: 'fake', name: 'speech.wav', isDefault: true }],
  startCapture: () => { pos = 0; last = Date.now(); },
  stopCapture: () => { pos = null; },
  read: () => {
    if (pos === null) return { me: new Float32Array(0), them: new Float32Array(0) };
    const n = Math.round((Date.now() - last) * 16); last = Date.now();
    const me = Float32Array.from({ length: n }, (_, i) => loop[(pos + i) % loop.length]); pos += n;
    return { me, them: new Float32Array(n) };
  },
  activeMeetingApps: () => [],
  isHiddenFromCapture: () => true,
};
const nativePath = require.resolve('../native/glance-native.node');
require.cache[nativePath] = { id: nativePath, filename: nativePath, loaded: true, exports: fakeNative };
app.setPath('userData', path.join(app.getPath('temp'), `glance-test-${process.pid}`)); // don't touch real settings
bridge.PROVIDERS.chatgpt = { ...bridge.PROVIDERS.chatgpt, url: (id) => `${pathToFileURL(path.join(__dirname, 'fake-chat.html'))}#${id}` };
require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('timed out after 150 s'), 150000);

const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
  const dash = byPage('dashboard.html'), chat = byPage('chat.html'), control = byPage('control.html');
  const state = () => dash.webContents.executeJavaScript('glance.getState()');
  const inChat = (code) => chat.webContents.executeJavaScript(code);

  await dash.webContents.executeJavaScript(`glance.patch({ chatId: 'abc' })`);
  await dash.webContents.executeJavaScript(`glance.send('start-session')`);

  // 1. A sentence lands in the transcript.
  let s;
  while (!(s = await state()).session?.transcript.some((l) => /hash ?map/i.test(l.text))) {
    if (s.transcriberStatus?.includes('failed')) return fail(s.transcriberStatus);
    await sleep(300);
  }
  console.log(`transcript: ${s.session.transcript.map((l) => `${l.role}: ${l.text}`).join(' | ')}`);

  // 2. Ask while the next sentence is being spoken: catch-up must cut it and include it before sending.
  while (!(await inChat('vad.me'))) await sleep(50);
  await sleep(700); // well inside the sentence, long before its 1.4 s pause
  const askedAt = Date.now();
  await inChat(`glance.send('ask', { display: 'Q', text: 'what now' })`);
  let msgs;
  while ((msgs = await inChat(`glance.invoke('get-messages')`)).at(-1)?.status !== 'complete') {
    if (msgs.at(-1)?.status === 'error') return fail(msgs.at(-1).error);
    await sleep(200);
  }
  const user = msgs.find((m) => m.role === 'user');
  console.log(`caught-up line was ${user.transcriptUpTo - askedAt} ms after asking; reply: ${msgs.at(-1).text.slice(0, 120)}…`);
  if (!(user.transcriptUpTo > askedAt)) return fail('the sentence being spoken when asking was not included');

  // 3. Layout + saving.
  const c = control.getBounds(), b = chat.getBounds();
  if (!control.isVisible() || !chat.isVisible()) return fail('overlay windows should show during a session');
  if (Math.abs(b.y - (c.y + c.height + 6)) > 2 || Math.abs(b.x + b.width / 2 - (c.x + c.width / 2)) > 2) return fail('chat should hang under the pill');
  await dash.webContents.executeJavaScript(`glance.send('end-session')`);
  await sleep(500);
  const list = await dash.webContents.executeJavaScript(`glance.invoke('list-sessions')`);
  if (list.length !== 1) return fail(`expected 1 saved session, got ${list.length}`);

  // 4. Audio settings → Test Microphone shows "Speech detected" and what it heard.
  dash.webContents.send('dashboard-navigate', 'audio');
  await sleep(800);
  await dash.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Test Microphone').click()`);
  let heard = '', sawSpeech = false;
  for (let i = 0; i < 60 && !/hash ?map/i.test(heard); i++) {
    await sleep(500);
    sawSpeech ||= await dash.webContents.executeJavaScript(`document.getElementById('micSpeech').textContent.includes('Speech detected')`);
    heard = await dash.webContents.executeJavaScript(`document.getElementById('micHeard').innerText`);
  }
  console.log(`mic test: speechDetected=${sawSpeech} ${heard.split('\n')[0]}`);
  if (!sawSpeech || !/hash ?map/i.test(heard)) return fail('mic test should show speech and the words it heard');
  console.log('PASS');
  app.exit(0);
});
