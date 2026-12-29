// Bridge self-check: runs chat-bridge against test/fake-chat.html inside Electron.
const { app, nativeImage, BrowserWindow, net } = require('electron');
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const page = pathToFileURL(path.join(__dirname, 'fake-chat.html')).href;
const fake = { ...bridge.PROVIDERS.chatgpt, home: page, url: (id) => `${page}#${id}` };
const png = nativeImage.createFromBuffer(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

app.whenReady().then(async () => {
  try {
    const updates = [];
    let lastUpdate = 0;
    const a = await bridge.send({ provider: fake, chatId: 'abc123', text: 'hello world', image: png, onUpdate: (u) => { updates.push(u); lastUpdate = Date.now(); } });
    assert.strictEqual(a.text, 'files=1 you said: hello world');
    assert.match(a.html, /files=1/);
    assert(updates.length > 1, 'reply should stream in pieces');
    // Finished by the stop button going away: SETTLE (400 ms) after the last words, not the 2.5 s quiet fallback.
    const tail = Date.now() - lastUpdate;
    assert.strictEqual(a.how, 'stop-button');
    assert(tail < bridge.TIMING.SETTLE + 400, `answer should end ~400 ms after its last words, took ${tail} ms`);
    console.log(`finished ${tail} ms after the last words`);

    const b = await bridge.send({ provider: fake, chatId: 'abc123', text: 'again' });
    assert.strictEqual(b.text, 'files=0 you said: again', 'second ask reads the newest reply only');

    // cancel() stops everything asked before it; what's asked after it still runs.
    const c = bridge.send({ provider: fake, chatId: 'abc123', text: 'one two three four five six seven' });
    const queued = bridge.send({ provider: fake, chatId: 'abc123', text: 'never sent' });
    queued.catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    bridge.cancel();
    const d = bridge.send({ provider: fake, chatId: 'abc123', text: 'after' });
    await assert.rejects(c, (e) => e.cancelled === true);
    await assert.rejects(queued, (e) => e.cancelled === true);
    assert.strictEqual((await d).text, 'files=0 you said: after');
    // No stop button ever seen (selector drifted): the 2.5 s quiet rule still ends the answer.
    const quiet = await bridge.send({ provider: { ...fake, url: (id) => `${page}?nostop#${id}` }, chatId: 'q1', text: 'no stop' });
    assert.strictEqual(quiet.how, 'quiet');
    assert.strictEqual(quiet.text, 'files=0 you said: no stop');

    // Notes run in a new chat in their own window, at the same time as a live answer, without crossing them.
    const windows = BrowserWindow.getAllWindows().length;
    const [live, notes] = await Promise.all([
      bridge.send({ provider: fake, chatId: 'abc123', text: 'live question' }),
      bridge.sendFresh({ provider: fake, text: 'notes please' }),
    ]);
    assert.strictEqual(live.text, 'files=0 you said: live question'); // files: counted per page load (the q1 chat loaded since)
    assert.strictEqual(notes.text, 'files=0 you said: notes please', 'notes get their own new chat');
    assert.strictEqual(BrowserWindow.getAllWindows().length, windows, 'the notes window is closed afterwards');

    // Problems are named (the app shows them, and switches providers on them).
    bridge.TIMING.STALL = 1500;
    const failure = (flags) => bridge.send({ provider: { ...fake, url: (id) => `${page}?${flags}#${id}` }, chatId: 'p1', text: 'x' })
      .then(() => assert.fail(`?${flags} should fail`), (e) => e);
    assert.strictEqual((await failure('limit')).code, 'limit');
    const t0 = Date.now();
    assert.strictEqual((await failure('auth')).code, 'auth');
    assert(Date.now() - t0 < 5000, 'logged out is reported at once, not after the 30 s wait for the question box');
    assert.strictEqual((await failure('stall')).code, 'unknown_stall');
    assert.strictEqual((await failure('stall&ratelimit-topic')).code, 'unknown_stall', 'a conversation about rate limits is not a limit');

    // A page that isn't on the service's own site (e.g. a redirect elsewhere) gets nothing typed into it.
    assert.strictEqual((await bridge.send({ provider: { ...fake, home: 'https://chat.example/' }, chatId: 'abc123', text: 'secret' })
      .then(() => null, (e) => e))?.code, 'auth', 'off-site page refused');

    // Changed markup: the fallback still finds the question box and send button.
    const renamed = await bridge.send({ provider: { ...fake, url: (id) => `${page}?renamed#${id}` }, chatId: 'r1', text: 'new markup' });
    assert.strictEqual(renamed.text, 'files=0 you said: new markup');

    // Selector updates apply only with a valid signature from the right key.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const data = Buffer.from(JSON.stringify({ providers: { claude: { busy: '.new-stop' } } }));
    const sig = crypto.sign(null, data, privateKey).toString('base64');
    assert.strictEqual(bridge.applySignedSelectors(Buffer.from(data.toString().replace('.new-stop', '.evil')), sig, pub), false, 'tampered');
    assert.strictEqual(bridge.applySignedSelectors(data, sig), false, 'signed with another key');
    assert.notStrictEqual(bridge.PROVIDERS.claude.busy, '.evil');
    assert.strictEqual(bridge.applySignedSelectors(data, sig, pub), true);
    assert.strictEqual(bridge.PROVIDERS.claude.busy, '.new-stop');

    // Google refuses sign-in inside apps: recognised (on Google's own site only), and the login window goes back to the
    // service with an explanation. Google's refusal page is served locally, inside the chat session.
    assert(bridge.isGoogleRefusal('https://accounts.google.com/v3/signin/rejected?continue=x'));
    assert(bridge.isGoogleRefusal('https://accounts.google.com/v3/signin/identifier', 'Couldn’t sign you in'));
    assert(!bridge.isGoogleRefusal('https://accounts.google.com/v3/signin/identifier?continue=x', 'Sign in - Google Accounts'));
    assert(!bridge.isGoogleRefusal('https://chat.example/v3/signin/rejected', 'Couldn’t sign you in'), 'only on Google’s site');
    assert(!bridge.isGoogleRefusal('https://chatgpt.com/', 'ChatGPT'));
    bridge.chatSession().protocol.handle('https', (req) => (new URL(req.url).hostname === 'accounts.google.com'
      ? new Response('<title>Couldn’t sign you in</title>Try again', { headers: { 'content-type': 'text/html' } })
      : net.fetch(req, { bypassCustomProtocolHandlers: true })));
    const loginWin = bridge.login(fake);
    await new Promise((r) => loginWin.webContents.once('did-finish-load', r));
    const helpText = () => loginWin.webContents.executeJavaScript(`document.getElementById('doer-google-help')?.textContent ?? null`).catch(() => null);
    // A look-alike page elsewhere is left alone.
    await loginWin.webContents.loadURL('data:text/html,<title>Couldn’t sign you in</title>look-alike').catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    assert(loginWin.webContents.getURL().startsWith('data:'), 'a look-alike page elsewhere is not treated as Google’s');
    loginWin.webContents.loadURL('https://accounts.google.com/v3/signin/rejected?continue=x').catch(() => {});
    let help = null;
    for (let i = 0; i < 50 && !help; i++) { await new Promise((r) => setTimeout(r, 100)); help = await helpText(); }
    assert(loginWin.webContents.getURL().startsWith(page), `back on the service's page: ${loginWin.webContents.getURL()}`);
    assert(/Continue with email/.test(help ?? ''), `the login page explains what to do instead: ${help}`);
    loginWin.close();

    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
