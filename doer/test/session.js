// Boots the real app with test/speech.wav as a fake microphone (5 s loop: a sentence, then a pause) and mock
// Deepgram / Speechmatics servers (test/mocks.js; Deepgram is the primary), and checks:
// the sentence reaches the shared transcript; asking mid-sentence still includes that sentence (catch-up);
// the overlay sits under the pill; ending the session saves it.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const fakeNative = require('./fake-native'); // the "mic" plays speech.wav
const mocks = require('./mocks').installMocks();
app.setPath('userData', path.join(app.getPath('temp'), `doer-test-${process.pid}`)); // don't touch real settings
const page = pathToFileURL(path.join(__dirname, 'fake-chat.html')).href;
bridge.PROVIDERS.chatgpt = { ...bridge.PROVIDERS.chatgpt, home: page, url: (id) => `${page}#${id}` };
bridge.PROVIDERS.claude = { ...bridge.PROVIDERS.chatgpt, name: 'Claude' };
require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('timed out after 150 s'), 150000);

const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
  const dash = byPage('dashboard.html'), chat = byPage('chat.html'), control = byPage('control.html');
  const state = () => dash.webContents.executeJavaScript('doer.getState()');
  const inChat = (code) => chat.webContents.executeJavaScript(code);

  await mocks.ready;
  await dash.webContents.executeJavaScript(`doer.patch({ chatId: 'abc', deepgramApiKey: 'dg-key', speechmaticsApiKey: 'sm-key' })`);
  await dash.webContents.executeJavaScript(`doer.send('start-session')`);

  // 1. A sentence lands in the transcript.
  let s;
  while (!(s = await state()).session?.transcript.some((l) => /hash ?map/i.test(l.text))) {
    if (s.transcriberStatus) return fail(s.transcriberStatus);
    await sleep(300);
  }
  console.log(`transcript: ${s.session.transcript.map((l) => `${l.role}: ${l.text}`).join(' | ')}`);

  // Words in progress reach the chat window before they're final (greyed out in the live strip).
  await inChat(`window.seenPartials = []; doer.on('transcript-partial', (p) => seenPartials.push(p)); 0`);

  // 2. Ask while the next sentence is being spoken: catch-up must cut it and include it before sending.
  //    The rest of that sentence then arrives as its own piece, and must join the cut-off line.
  mocks.deepgram.lines = ['Can you', 'explain how a HashMap works?'];
  while (!(await inChat('vad.me'))) await sleep(50);
  await sleep(700); // well inside the sentence, long before its 1.4 s pause
  const askedAt = Date.now();
  await inChat(`doer.send('ask', { display: 'Q', text: 'what now' })`);
  let msgs;
  while ((msgs = await inChat(`doer.invoke('get-messages')`)).at(-1)?.status !== 'complete') {
    if (msgs.at(-1)?.status === 'error') return fail(msgs.at(-1).error);
    await sleep(200);
  }
  const user = msgs.find((m) => m.role === 'user');
  console.log(`caught-up line was ${user.transcriptUpTo - askedAt} ms after asking; reply: ${msgs.at(-1).text.slice(0, 120)}…`);
  if (!(user.transcriptUpTo > askedAt)) return fail('the sentence being spoken when asking was not included');
  while (mocks.deepgram.lines.length) await sleep(100);
  await sleep(300);
  const after = (await state()).session.transcript;
  console.log(`after the split: ${after.map((l) => `${l.role}: ${l.text}`).join(' | ')}`);
  if (after.at(-1).text !== 'Can you explain how a HashMap works?') return fail('a sentence cut by an Ask should join back into one line');
  const partialsSeen = await inChat('seenPartials');
  if (!partialsSeen.some((p) => p.role === 'me' && p.text) || !partialsSeen.some((p) => p.role === 'me' && !p.text)) {
    return fail(`words in progress should be shown, then cleared: ${JSON.stringify(partialsSeen.slice(0, 5))}`);
  }

  // The speaker device picker: listed, saved, and recording restarts on it.
  const outs = await dash.webContents.executeJavaScript(`doer.invoke('list-output-devices')`);
  if (outs[0]?.id !== 'fake-out') return fail(`output devices not listed: ${JSON.stringify(outs)}`);
  if (fakeNative.startOptions?.outputId !== 'default') return fail(`capture should start on the default output: ${JSON.stringify(fakeNative.startOptions)}`);
  await dash.webContents.executeJavaScript(`doer.patch({ outputDeviceId: 'communications' })`);
  if (fakeNative.startOptions.outputId !== 'communications' || (await state()).outputDeviceId !== 'communications') return fail('choosing an output device should restart capture on it');

  // A chat switched to mid-session gets the whole transcript so far, not just the lines since the last question.
  const realSend = bridge.send;
  bridge.send = (o) => (o.provider.name === 'ChatGPT' ? Promise.reject(Object.assign(new Error('Logged out.'), { code: 'auth' })) : realSend(o));
  await dash.webContents.executeJavaScript(`doer.patch({ autoSwitch: true, chatIds: { chatgpt: 'abc', claude: 'cl1' } })`);
  await inChat(`doer.send('ask', { display: 'Q2', text: 'and now?' })`);
  while ((msgs = await inChat(`doer.invoke('get-messages')`)).at(-1)?.status === 'running' || msgs.length < 4) await sleep(200);
  bridge.send = realSend;
  const switched = msgs.at(-1);
  if (switched.timing?.provider !== 'claude' || !/hash ?map/i.test(switched.text)) return fail(`the switched-to chat should get the earlier transcript: ${switched.text}`);

  // Humanize sends no transcript (the chat rewrites its last answer); the next question still gets the lines.
  const bodies = [];
  bridge.send = (o) => realSend({ ...o, text: async () => { const b = await o.text(); bodies.push(b); return b; } });
  for (const q of [{ display: 'Humanize', text: 'Rewrite your last answer.', rewrite: true }, { display: 'Q3', text: 'and then?' }]) {
    const count = (await inChat(`doer.invoke('get-messages')`)).length;
    await inChat(`doer.send('ask', ${JSON.stringify(q)})`);
    while ((msgs = await inChat(`doer.invoke('get-messages')`)).length < count + 2 || msgs.at(-1).status === 'running') await sleep(200);
  }
  bridge.send = realSend;
  if (bodies[0].includes('<audio_transcript>')) return fail(`Humanize must not send the transcript: ${bodies[0]}`);
  if (!bodies[1].includes('<audio_transcript>')) return fail(`the question after Humanize should get the transcript: ${bodies[1]}`);

  // 3. Layout + saving.
  const c = control.getBounds(), b = chat.getBounds();
  if (!control.isVisible() || !chat.isVisible()) return fail('overlay windows should show during a session');
  // Under the pill, or above it with no room below (Ctrl+arrows pressed during the test move it).
  const near = [c.y + c.height + 6, c.y - 6 - b.height].some((y) => Math.abs(b.y - y) <= 2);
  if (!near || Math.abs(b.x + b.width / 2 - (c.x + c.width / 2)) > 2) return fail('chat should hang under the pill');
  await dash.webContents.executeJavaScript(`doer.send('end-session')`);
  while ((await state()).session) await sleep(100);
  const list = await dash.webContents.executeJavaScript(`doer.invoke('list-sessions')`);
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
  // 5. Sessions list → Delete: the first click only arms it (doesn't delete or open the session), the second deletes.
  dash.webContents.send('dashboard-navigate', 'sessions');
  await sleep(800);
  const del = `document.querySelector('.session button.danger')`;
  await dash.webContents.executeJavaScript(`${del}.click(); 0`);
  await sleep(300);
  const armed = await dash.webContents.executeJavaScript(`[${del}?.textContent, !!document.querySelector('.session')]`);
  if (armed[0] !== 'Click again to delete' || !armed[1]) return fail(`first click should only arm the button: ${armed}`);
  if ((await dash.webContents.executeJavaScript(`doer.invoke('list-sessions')`)).length !== 1) return fail('the first click deleted the session');
  await dash.webContents.executeJavaScript(`${del}.click(); 0`);
  await sleep(500);
  if ((await dash.webContents.executeJavaScript(`doer.invoke('list-sessions')`)).length !== 0) return fail('the second click should delete the session');
  if (await dash.webContents.executeJavaScript(`!!document.querySelector('.session')`)) return fail('the deleted session is still listed');
  console.log('delete: armed on the first click, deleted on the second');

  // 6. New chat for each session: the session's first question starts a chat, later ones go to that chat.
  await dash.webContents.executeJavaScript(`doer.patch({ newChatPerSession: true })`);
  await dash.webContents.executeJavaScript(`doer.send('start-session')`);
  while (!(await state()).session) await sleep(100);
  const sent = [];
  bridge.send = (o) => { sent.push(o.chatId); return realSend(o); };
  for (const q of ['first', 'second']) {
    await inChat(`doer.send('ask', { display: '${q}', text: '${q}' })`);
    // Finished, not just showing the words: a new question would cancel this one.
    while (!((msgs = await inChat(`doer.invoke('get-messages')`)).at(-1)?.status === 'complete' && msgs.at(-1).text.endsWith(q))) {
      if (msgs.at(-1)?.status === 'error') return fail(msgs.at(-1).error);
      await sleep(200);
    }
  }
  bridge.send = realSend;
  if (sent[0] !== '' || !sent[1]) return fail(`first question should start a new chat, the second go to it: ${JSON.stringify(sent)}`);
  await dash.webContents.executeJavaScript(`doer.send('end-session')`);
  console.log('new chat per session:', JSON.stringify(sent));

  console.log('PASS');
  app.exit(0);
});
