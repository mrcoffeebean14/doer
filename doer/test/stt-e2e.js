// End-to-end STT & interruption test suite inside the real Electron app (main.js + Silero VAD +
// stt-router.js + deepgram.js + speechmatics.js + chat.html + dashboard.html).
// Covers: blip/silence rejection, dual-speaker transcription, addLine joining vs separation,
// simultaneous barge-in interruption, mid-sentence Ask catch-up, mid-session device/AEC restart,
// audio error surfacing, mid-utterance fatal failover with replay, and live API key reset.
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

// Load speech.wav and extract voiced speech + a 64 ms blip for realistic Silero VAD testing.
const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
const pcm = wav.subarray(wav.indexOf('data') + 8);
const speechSamples = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
const vFrom = speechSamples.findIndex((v) => Math.abs(v) > 0.01);
const vTo = speechSamples.findLastIndex((v) => Math.abs(v) > 0.01);
const voiced = speechSamples.subarray(vFrom, vTo);
const blip = voiced.subarray(Math.floor(voiced.length / 2), Math.floor(voiced.length / 2) + 1024); // 64 ms

// Programmable dual-channel fake native capture (installed before main.js loads).
const queues = { me: [], them: [] };
let capturing = false, lastRead = 0, nextError = null;
const startHistory = [];

function pushSamples(role, arr) {
  queues[role].push({ data: arr, offset: 0 });
}
function pushSilence(role, ms) {
  pushSamples(role, new Float32Array(Math.round(ms * 16)));
}
function takeSamples(role, n) {
  const out = new Float32Array(n);
  let written = 0;
  while (written < n && queues[role].length) {
    const head = queues[role][0];
    const avail = head.data.length - head.offset;
    const take = Math.min(n - written, avail);
    out.set(head.data.subarray(head.offset, head.offset + take), written);
    head.offset += take;
    written += take;
    if (head.offset >= head.data.length) queues[role].shift();
  }
  return out;
}

const fakeNative = {
  listInputDevices: () => [{ id: 'fake-mic', name: 'Fake Mic', isDefault: true }],
  listOutputDevices: () => [{ id: 'fake-spk', name: 'Fake Speakers', isDefault: true }],
  startCapture: (opts) => { startHistory.push(opts); capturing = true; lastRead = Date.now(); },
  stopCapture: () => { capturing = false; queues.me.length = 0; queues.them.length = 0; },
  read: () => {
    if (!capturing) return { me: new Float32Array(0), them: new Float32Array(0) };
    const now = Date.now();
    const n = Math.min(4800, Math.max(0, Math.round((now - lastRead) * 16)));
    lastRead = now;
    const error = nextError;
    nextError = null;
    return { me: takeSamples('me', n), them: takeSamples('them', n), ...(error ? { error } : {}) };
  },
  activeMeetingApps: () => [],
  isHiddenFromCapture: () => true,
};
const nativePath = require.resolve('../native/doer-native.node');
require.cache[nativePath] = { id: nativePath, filename: nativePath, loaded: true, exports: fakeNative };

const mocks = require('./mocks').installMocks();
app.setPath('userData', path.join(app.getPath('temp'), `doer-stt-e2e-${process.pid}`));
bridge.PROVIDERS.chatgpt = { ...bridge.PROVIDERS.chatgpt, home: pathToFileURL(path.join(__dirname, 'fake-chat.html')).href, url: (id) => `${pathToFileURL(path.join(__dirname, 'fake-chat.html'))}#${id}` };
require('../main');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 25000) => {
  for (const end = Date.now() + ms; !(await cond()); await sleep(80)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};
const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
setTimeout(() => { console.error('FAIL global timeout'); app.exit(1); }, 150000);

app.whenReady().then(async () => {
  try {
    await mocks.ready;
    while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
    const dash = byPage('dashboard.html');
    const chat = byPage('chat.html');
    const state = () => dash.webContents.executeJavaScript('doer.getState()');
    const inChat = (code) => chat.webContents.executeJavaScript(code);

    await dash.webContents.executeJavaScript(`doer.patch({ chatId: 'stt-e2e', deepgramApiKey: 'dg-key', speechmaticsApiKey: 'sm-key' })`);
    await dash.webContents.executeJavaScript(`doer.send('start-session')`);
    await until(async () => !!(await state()).session, 'session started');

    // 1. Short noise blips + silence must NOT open any cloud connection or create transcript lines.
    for (let i = 0; i < 3; i++) {
      pushSamples('me', blip);
      pushSilence('me', 700);
      pushSamples('them', blip);
      pushSilence('them', 700);
    }
    await sleep(2500);
    assert.strictEqual(mocks.deepgram.conns.length, 0, 'blips must not open Deepgram connections');
    assert.strictEqual((await state()).session.transcript.length, 0, 'blips must produce no transcript lines');
    console.log('1. Blip & silence rejection PASS');

    // 2. Dual-speaker + addLine joining (no punctuation, <4 s) vs separation (after punctuation).
    mocks.deepgram.lines = ['Can you explain', 'how a HashMap works?', 'It uses buckets.'];
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(async () => (await state()).session.transcript.length === 1, 'first me chunk');
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(async () => (await state()).session.transcript[0]?.text === 'Can you explain how a HashMap works?', 'joined unfinished sentence');
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(async () => (await state()).session.transcript.length === 2, 'new line after question mark');
    assert.strictEqual((await state()).session.transcript[1].text, 'It uses buckets.');

    mocks.deepgram.lines = ['Sure, let me walk through that.'];
    pushSamples('them', voiced); pushSilence('them', 1800);
    await until(async () => (await state()).session.transcript.length === 3, 'them transcript');
    assert.deepStrictEqual((await state()).session.transcript.at(-1).role, 'them');
    console.log('2. Dual-speaker + addLine joining/separation PASS');

    // 3. Simultaneous barge-in interruption: them starts speaking, me interrupts mid-sentence.
    mocks.deepgram.lines = ['Hold on one second.', 'They kept talking.'];
    const beforeBarge = (await state()).session.transcript.length;
    pushSamples('them', voiced); pushSamples('them', voiced); pushSilence('them', 1800);
    await until(() => inChat('vad.them'), 'them speaking');
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(() => inChat('vad.me'), 'me barging in while them active');
    await until(async () => (await state()).session.transcript.length >= beforeBarge + 2, 'both barge-in lines landed');
    const bargeLines = (await state()).session.transcript.slice(beforeBarge);
    assert(bargeLines.some((l) => l.role === 'me') && bargeLines.some((l) => l.role === 'them'), 'both me and them transcribed during barge-in');
    console.log('3. Simultaneous barge-in interruption PASS');

    // 4. Mid-sentence Ask interruption: catchUpAudio drains and flushes interrupted words into the prompt.
    mocks.deepgram.lines = ['Wait before you answer'];
    pushSamples('me', voiced); pushSamples('me', voiced); pushSilence('me', 1800);
    await until(() => inChat('vad.me'), 'me speaking before ask');
    await sleep(400);
    await inChat(`doer.send('ask', { display: 'Interrupt Ask', text: 'summarize that' })`);
    await until(async () => (await inChat(`doer.invoke('get-messages')`)).at(-1)?.status === 'complete', 'ask completed');
    const replyText = (await inChat(`doer.invoke('get-messages')`)).at(-1).text;
    assert(replyText.includes('Wait before you answer'), `Ask must receive interrupted sentence, got: ${replyText}`);
    // Drain trailing silence before next test
    await until(async () => !(await inChat('vad.me')), 'vad.me settled after ask');
    await sleep(600);
    console.log('4. Mid-sentence Ask catchUpAudio interruption PASS');

    // 5. Mid-session output device & echo-cancel switch interruption: capture restarts and STT continues.
    const startsBefore = startHistory.length;
    await dash.webContents.executeJavaScript(`doer.patch({ outputDeviceId: 'communications', micProcessing: false })`);
    await until(() => startHistory.length > startsBefore, 'capture restarted');
    assert.deepStrictEqual(startHistory.at(-1), { micId: 'default', outputId: 'communications', echoCancel: false });
    mocks.deepgram.lines = ['Still working after device change.'];
    const beforeRestartLine = (await state()).session.transcript.length;
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(async () => (await state()).session.transcript.length > beforeRestartLine, 'transcript after capture restart');
    console.log('5. Mid-session device/AEC toggle interruption PASS');

    // 6. Audio error reporting + mid-utterance fatal provider drop (1008) failover + live key reset.
    nextError = 'Simulated mic glitch';
    await until(async () => (await state()).audioError === 'Simulated mic glitch', 'audioError surfaced');

    mocks.speechmatics.lines = ['Caught on Speechmatics after drop.'];
    const beforeFailover = (await state()).session.transcript.length;
    // Start speaking on Deepgram, wait for interim audio on Deepgram, then fatally close Deepgram mid-utterance.
    const dgCount = mocks.deepgram.conns.length;
    pushSamples('me', voiced); pushSamples('me', voiced); pushSilence('me', 1800);
    await until(() => mocks.deepgram.conns.some((c) => c.frames.length > 0), 'dg receiving audio');
    const activeDg = mocks.deepgram.conns.findLast((c) => c.ws.readyState === c.ws.OPEN);
    activeDg.ws.close(1008, 'DATA-0000'); // fatal drop mid-utterance -> failover to Speechmatics with replay!

    await until(async () => (await state()).activeSttProvider === 'speechmatics', 'failover to speechmatics');
    await until(async () => (await state()).session.transcript.length > beforeFailover, 'replayed utterance finished on speechmatics');
    assert.strictEqual((await state()).session.transcript.at(-1).text, 'Caught on Speechmatics after drop.');
    assert.match((await state()).transcriberStatus, /Switched to Speechmatics/);

    // Fix Deepgram key mid-session -> resets back to primary (Deepgram) and transcribes next line.
    mocks.deepgram.lines = ['Back on Deepgram after reset.'];
    await dash.webContents.executeJavaScript(`doer.patch({ deepgramApiKey: 'dg-key-refreshed' })`);
    await until(async () => (await state()).activeSttProvider === 'deepgram', 'reset back to deepgram');
    const beforeResetLine = (await state()).session.transcript.length;
    pushSamples('me', voiced); pushSilence('me', 1800);
    await until(async () => (await state()).session.transcript.length > beforeResetLine, 'transcript after key reset');
    assert.strictEqual((await state()).session.transcript.at(-1).text, 'Back on Deepgram after reset.');
    console.log('6. Audio error, mid-utterance failover with replay, and live key reset PASS');

    await dash.webContents.executeJavaScript(`doer.send('end-session')`);
    await until(async () => !(await state()).session, 'session ended');
    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
