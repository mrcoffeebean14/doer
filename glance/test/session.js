// Boots the real app with test/speech.wav as a fake microphone, starts a session the way the
// Ctrl+Shift+\ shortcut does, and waits for the line to land in the shared session transcript.
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', path.join(__dirname, 'speech.wav'));
app.setPath('userData', path.join(app.getPath('temp'), `glance-test-${process.pid}`)); // don't touch real settings
require('../main');

const fail = (msg) => { console.error('FAIL', msg); app.exit(1); };
setTimeout(() => fail('no transcript within 120 s'), 120000);

const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  while (!byPage('chat.html') || byPage('chat.html').webContents.isLoading()) await sleep(100);
  const dash = byPage('dashboard.html');
  while (dash.webContents.isLoading()) await sleep(100);
  const state = () => dash.webContents.executeJavaScript('glance.getState()');

  await dash.webContents.executeJavaScript(`glance.send('start-session')`);
  for (;;) {
    const s = await state();
    if (s.transcriberStatus?.includes('failed')) fail(s.transcriberStatus);
    const line = s.session?.transcript.find((l) => /hash ?map/i.test(l.text));
    if (line) {
      const chat = byPage('chat.html');
      const control = byPage('control.html');
      console.log(`${line.role}: ${line.text}`);
      console.log(`control visible=${control.isVisible()} ${JSON.stringify(control.getBounds())}`);
      console.log(`chat visible=${chat.isVisible()} ${JSON.stringify(chat.getBounds())}`);
      if (!control.isVisible() || !chat.isVisible()) return fail('overlay windows should show during a session');
      const c = control.getBounds(), b = chat.getBounds();
      if (Math.abs(b.y - (c.y + c.height + 6)) > 2 || Math.abs(b.x + b.width / 2 - (c.x + c.width / 2)) > 2) return fail('chat should hang under the pill');
      await dash.webContents.executeJavaScript(`glance.send('end-session')`);
      await sleep(500);
      const list = await dash.webContents.executeJavaScript(`glance.invoke('list-sessions')`);
      if (list.length !== 1) return fail(`expected 1 saved session, got ${list.length}`);
      console.log(`saved session preview: ${list[0].preview}`);
      console.log('PASS');
      return app.exit(0);
    }
    await sleep(500);
  }
});
