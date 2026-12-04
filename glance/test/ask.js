// Drives the real app's ask path against test/fake-chat.html (which echoes what it was sent).
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const fakeUrl = pathToFileURL(path.join(__dirname, 'fake-chat.html'));
bridge.PROVIDERS.chatgpt = { ...bridge.PROVIDERS.chatgpt, url: (id) => `${fakeUrl}#${id}` };
app.setPath('userData', path.join(app.getPath('temp'), `glance-test-${process.pid}`));
require('../main');

const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error('FAIL timeout'); app.exit(1); }, 120000);

app.whenReady().then(async () => {
  try {
    while (!['chat.html', 'dashboard.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
    const chat = byPage('chat.html');
    const js = (code) => chat.webContents.executeJavaScript(code);
    const askAndWait = async (text, withScreen = false) => {
      await js(`glance.send('ask', { display: ${JSON.stringify(text)}, text: ${JSON.stringify(text)}, withScreen: ${withScreen} })`);
      for (;;) {
        const last = (await js(`glance.invoke('get-messages')`)).at(-1);
        if (last?.role === 'assistant' && last.status !== 'running') return last;
        await sleep(200);
      }
    };

    await js(`glance.patch({ chatId: 'https://chatgpt.com/c/abc?x=1', isAmbientEnabled: true, activeModeId: 'm1',
      modes: [{ id: 'm1', name: 'Interview', prompt: 'BE BRIEF', files: [{ name: 'cv.txt', text: 'CV TEXT' }], sections: [], updatedAt: 1 }] })`);
    assert.strictEqual((await js('glance.getState()')).chatId, 'abc', 'chat URL is reduced to its ID');

    // Default: text only (question + transcript), no screenshot.
    const a = await askAndWait('first question');
    assert.strictEqual(a.status, 'complete', a.error);
    for (const part of ['files=0', 'BE BRIEF', 'CV TEXT', 'first question']) assert(a.text.includes(part), `missing ${part}: ${a.text}`);
    assert(!a.text.includes('screenshot'), 'no screenshot note when none is attached');
    let users = (await js(`glance.invoke('get-messages')`)).filter((m) => m.role === 'user');
    assert.strictEqual(users[0].screenshot, undefined, 'no screenshot unless asked');

    // 📷 / Ctrl+Shift+Enter: screenshot attached.
    const b = await askAndWait('second question', true);
    assert(b.text.includes('files=1') && b.text.includes('second question') && b.text.includes('A screenshot of my screen is attached'), b.text);
    assert(!b.text.includes('BE BRIEF') && !b.text.includes('CV TEXT'), 'mode context is sent once, not every time');
    users = (await js(`glance.invoke('get-messages')`)).filter((m) => m.role === 'user');
    assert.match(users[1].screenshot, /^data:image\/png;base64,/, 'screenshot thumbnail kept for the "Viewed screen" pill');

    await js(`glance.patch({ chatId: '' })`);
    const c = await askAndWait('third');
    assert.strictEqual(c.status, 'error');
    assert.match(c.error, /No chat connected/);

    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
