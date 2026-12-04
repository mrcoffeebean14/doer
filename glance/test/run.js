// npm test: runs the bridge against test/fake-chat.html inside Electron.
const { app, nativeImage } = require('electron');
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const fake = { ...bridge.PROVIDERS.chatgpt, url: (id) => `${pathToFileURL(path.join(__dirname, 'fake-chat.html'))}#${id}` };
const png = nativeImage.createFromBuffer(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

app.whenReady().then(async () => {
  try {
    const updates = [];
    const a = await bridge.send({ provider: fake, chatId: 'abc123', text: 'hello world', image: png, onText: (t) => updates.push(t) });
    assert.strictEqual(a, 'files=1 you said: hello world');
    assert(updates.length > 1, 'reply should stream in pieces');

    const b = await bridge.send({ provider: fake, chatId: 'abc123', text: 'again', image: null });
    assert.strictEqual(b, 'files=1 you said: again', 'second ask reads the newest reply only');
    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
