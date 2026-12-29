// Boots the real app against mock Deepgram and Speechmatics servers (test/mocks.js) and checks the cloud
// specifics: both API keys are stored encrypted; Deepgram (primary) running out of credit moves the session to
// Speechmatics mid-way, with a status line saying so, and the words still arrive; silence is not streamed
// (the silent speakers never connect); the mic test doesn't open a third connection during a session; ending
// the session sends EndOfStream with the right last_seq_no and closes the connection; and when every provider
// fails the session says the transcript is paused.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

require('./fake-native'); // the "mic" plays speech.wav, the speakers are silent
const mocks = require('./mocks').installMocks();
app.setPath('userData', path.join(app.getPath('temp'), `doer-test-cloud-${process.pid}`));
require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('timed out after 150 s'), 150000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));

app.whenReady().then(async () => {
  await mocks.ready;
  const { deepgram: dg, speechmatics: sm } = mocks;
  sm.line = 'speechmatics heard this';
  while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
  const dash = byPage('dashboard.html');
  const js = (code) => dash.webContents.executeJavaScript(code);
  const state = () => js('doer.getState()');
  await js(`doer.patch({ deepgramApiKey: 'dg-key-123', speechmaticsApiKey: 'sm-key-456' })`);

  // Keys are on disk encrypted, never in plain text.
  const saved = fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8');
  const stored = JSON.parse(saved);
  if (/dg-key-123|sm-key-456/.test(saved) || !stored.deepgramApiKey.startsWith('enc:') || !stored.speechmaticsApiKey.startsWith('enc:')) {
    return fail('API keys stored in plain text');
  }

  // 1. Deepgram is out of credit: the session switches to Speechmatics and keeps transcribing.
  dg.reject = 402;
  await js(`doer.send('start-session')`);
  let s;
  while (!(s = await state()).session?.transcript.length) await sleep(200);
  console.log(`status: "${s.transcriberStatus}"; active: ${s.activeSttProvider}; line: "${s.session.transcript[0].text}"`);
  if (!/Deepgram: out of credits. Switched to Speechmatics/.test(s.transcriberStatus)) return fail(`expected a failover notice, got "${s.transcriberStatus}"`);
  if (s.activeSttProvider !== 'speechmatics' || s.session.transcript[0].text !== sm.line) return fail('the transcript should continue on Speechmatics');
  const me = sm.conns[0];
  if (me.auth !== 'Bearer sm-key-456') return fail(`auth header was ${me.auth}`);
  if (sm.conns.length !== 1) return fail('the silent speakers should not open a connection (silence is not streamed)');

  // Mic test during a session: explains why it can't transcribe, opens no connection.
  dash.webContents.send('dashboard-navigate', 'audio');
  await sleep(800);
  const order = await js(`document.body.innerText.match(/Primary: \\w+ • Fallback: \\w+[^\\n]*/)?.[0]`);
  console.log(`settings: ${order}`);
  if (!/Primary: Deepgram • Fallback: Speechmatics • Transcribing now with Speechmatics/.test(order)) return fail(`provider line: ${order}`);
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Test Microphone').click()`);
  await sleep(1500);
  const heard = await js(`document.getElementById('micHeard').innerText`);
  if (!/session is running/.test(heard)) return fail(`mic test during a session should explain itself: ${heard}`);
  if (sm.conns.length !== 1 || dg.conns.length !== 0) return fail('the mic test opened a connection during a session');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Stop Testing').click()`);

  await js(`doer.send('end-session')`);
  while ((await state()).session) await sleep(100);
  const eos = me.json.find((m) => m.message === 'EndOfStream');
  if (!eos || eos.last_seq_no !== me.frames.length) return fail(`EndOfStream ${JSON.stringify(eos)} after ${me.frames.length} frames`);
  await sleep(300);
  if (me.ws.readyState !== me.ws.CLOSED) return fail('connection left open after the session');
  if ((await state()).activeSttProvider !== null) return fail('activeSttProvider should clear after the session');
  console.log(`closed: EndOfStream last_seq_no=${eos.last_seq_no}`);

  // 2. Every provider fails: reported, the session carries on without a transcript.
  sm.reject = 401;
  await js(`doer.send('start-session')`);
  let status = '';
  while (!/paused/.test(status = (await state()).transcriberStatus ?? '')) await sleep(200);
  console.log(`all failed: "${status}"`);
  if (!/Speechmatics: the API key was rejected\. The transcript is paused/.test(status)) return fail(`got "${status}"`);
  await js(`doer.send('end-session')`);
  while ((await state()).session) await sleep(100);

  // 3. No connection at all: said in plain words, and the message goes once it's back.
  sm.reject = dg.reject = 0;
  const urls = [require('../deepgram').ENDPOINT.url, require('../speechmatics').REGIONS.global];
  const connect = ([d, s]) => { require('../deepgram').ENDPOINT.url = d; require('../speechmatics').REGIONS.global = s; };
  connect(['ws://127.0.0.1:1', 'ws://127.0.0.1:1']);
  await js(`doer.send('start-session')`);
  while (!(status = (await state()).transcriberStatus ?? '')) await sleep(100);
  if (status !== 'No connection for the transcript. Reconnecting…') return fail(`offline: got "${status}"`);
  connect(urls);
  while ((await state()).transcriberStatus) await sleep(100);
  console.log('offline: said so, then recovered');
  await js(`doer.send('end-session')`);
  while ((await state()).session) await sleep(100);

  console.log('PASS');
  app.exit(0);
});
