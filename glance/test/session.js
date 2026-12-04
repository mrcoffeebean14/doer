// npm run test:session: boots the real app with test/speech.wav as a fake microphone, starts listening,
// and waits for the line to show up in the overlay's transcript.
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', path.join(__dirname, 'speech.wav'));
require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('no transcript within 120 s'), 120000);

app.whenReady().then(async () => {
  const win = await new Promise((r) => {
    const check = () => { const w = BrowserWindow.getAllWindows()[0]; w ? w.webContents.once('did-finish-load', () => r(w)) : setTimeout(check, 100); };
    check();
  });
  await win.webContents.executeJavaScript('toggleSession()', true);
  for (;;) {
    const text = await win.webContents.executeJavaScript(`document.getElementById('transcript').innerText`);
    if (/Me:.*hash ?map/i.test(text)) {
      const sources = await win.webContents.executeJavaScript('stops.length');
      console.log(text.split('\n').slice(-2).join(' | '), `| audio sources: ${sources} (2 = mic + system)`);
      console.log('PASS');
      app.exit(0);
    }
    if (/failed|unavailable: (?!.*only your mic)/i.test(text)) fail(text);
    await new Promise((r) => setTimeout(r, 500));
  }
});
