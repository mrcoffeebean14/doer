// Boots the real app with Speechmatics selected, against a local mock server (no key or network), and checks:
// speech is streamed and its words reach the transcript; the mic test stays on Whisper during a session (the
// free plan's 2 connections are taken); ending the session sends EndOfStream with the right last_seq_no; the
// key is stored encrypted; and a rejected key makes the session fall back to local Whisper.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

require('./fake-native'); // the "mic" plays speech.wav, the speakers are silent
app.setPath('userData', path.join(app.getPath('temp'), `glance-test-sm-${process.pid}`));
const speechmatics = require('../speechmatics');

let reject = false;
const conns = [];
const wss = new WebSocketServer({ port: 0, verifyClient: (_i, cb) => (reject ? cb(false, 401) : cb(true)) });
wss.on('connection', (ws, req) => {
  const c = { auth: req.headers.authorization, json: [], frames: 0, ws };
  conns.push(c);
  ws.on('message', (data, isBinary) => {
    if (isBinary) return c.frames++;
    const m = JSON.parse(data);
    c.json.push(m);
    const say = (o) => ws.send(JSON.stringify(o));
    if (m.message === 'StartRecognition') say({ message: 'RecognitionStarted' });
    if (m.message === 'ForceEndOfUtterance') {
      say({ message: 'AddTranscript', forced: true, metadata: { transcript: 'hello from speechmatics' }, results: [] });
      say({ message: 'EndOfUtterance' });
    }
    if (m.message === 'EndOfStream') say({ message: 'EndOfTranscript' });
  });
});
wss.on('listening', () => { speechmatics.REGIONS.global = `ws://127.0.0.1:${wss.address().port}/v2/`; });

require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('timed out after 150 s'), 150000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));

app.whenReady().then(async () => {
  while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
  const dash = byPage('dashboard.html');
  const js = (code) => dash.webContents.executeJavaScript(code);
  const state = () => js('glance.getState()');
  await js(`glance.patch({ transcriptionProvider: 'speechmatics', speechmaticsApiKey: 'test-key-123' })`);

  // The key is on disk encrypted, never in plain text.
  const saved = fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8');
  if (saved.includes('test-key-123') || !JSON.parse(saved).speechmaticsApiKey.startsWith('enc:')) return fail('API key stored in plain text');

  // 1. Speechmatics session.
  await js(`glance.send('start-session')`);
  let s;
  while (!(s = await state()).session?.transcript.some((l) => l.text === 'hello from speechmatics')) {
    if (s.transcriberStatus?.includes('Whisper')) return fail(`fell back unexpectedly: ${s.transcriberStatus}`);
    await sleep(200);
  }
  const me = conns[0];
  if (me.auth !== 'Bearer test-key-123') return fail(`auth header was ${me.auth}`);
  if (s.session.provider !== 'speechmatics') return fail('session should record the provider');
  console.log(`speechmatics line: "${s.session.transcript[0].text}" after ${me.frames} audio frames, ${conns.length} connection(s)`);
  if (conns.length !== 1) return fail('the silent speakers should not open a connection (silence is not streamed)');

  // Mic test during a session: local Whisper, no extra Speechmatics connection.
  dash.webContents.send('dashboard-navigate', 'audio');
  await sleep(800);
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Test Microphone').click()`);
  let heard = '';
  for (let i = 0; i < 60 && !/hash ?map/i.test(heard); i++) { await sleep(500); heard = await js(`document.getElementById('micHeard').innerText`); }
  if (!/session is using Speechmatics/.test(heard) || !/hash ?map/i.test(heard)) return fail(`mic test during a session should use Whisper: ${heard}`);
  if (conns.length !== 1) return fail('the mic test opened a Speechmatics connection during a session');
  await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Stop Testing').click()`);

  await js(`glance.send('end-session')`);
  while ((await state()).session) await sleep(100);
  const eos = me.json.find((m) => m.message === 'EndOfStream');
  if (!eos || eos.last_seq_no !== me.frames) return fail(`EndOfStream ${JSON.stringify(eos)} after ${me.frames} frames`);
  await sleep(300);
  if (me.ws.readyState !== me.ws.CLOSED) return fail('connection left open after the session');
  console.log(`closed: EndOfStream last_seq_no=${eos.last_seq_no}`);

  // 2. Rejected key: the session carries on with local Whisper.
  reject = true;
  await js(`glance.send('start-session')`);
  let status = '';
  while (!(s = await state()).session?.transcript.some((l) => /hash ?map/i.test(l.text))) {
    status = s.transcriberStatus || status;
    await sleep(300);
  }
  console.log(`fallback status: "${status}"; whisper line: "${s.session.transcript.at(-1).text}"`);
  if (!/API key was rejected.*local Whisper/.test(status)) return fail(`expected a fallback message, got "${status}"`);
  await js(`glance.send('end-session')`);
  while ((await state()).session) await sleep(100);

  console.log('PASS');
  app.exit(0);
});
