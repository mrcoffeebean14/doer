// Drives the real app's ask path against test/fake-chat.html (which echoes what it was sent).
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const fakeUrl = pathToFileURL(path.join(__dirname, 'fake-chat.html'));
bridge.PROVIDERS.chatgpt = { ...bridge.PROVIDERS.chatgpt, home: fakeUrl.href, url: (id) => `${fakeUrl}#${id}` };
app.setPath('userData', path.join(app.getPath('temp'), `doer-test-${process.pid}`));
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
      await js(`doer.send('ask', { display: ${JSON.stringify(text)}, text: ${JSON.stringify(text)}, withScreen: ${withScreen} })`);
      for (;;) {
        const last = (await js(`doer.invoke('get-messages')`)).at(-1);
        if (last?.role === 'assistant' && last.status !== 'running') return last;
        await sleep(200);
      }
    };

    await js(`doer.patch({ chatId: 'https://chatgpt.com/c/abc?x=1', isAmbientEnabled: true, activeModeId: 'm1',
      modes: [{ id: 'm1', name: 'Interview', prompt: 'BE BRIEF', files: [{ name: 'cv.txt', text: 'CV TEXT' }], sections: [], updatedAt: 1 }] })`);
    assert.strictEqual((await js('doer.getState()')).chatId, 'abc', 'chat URL is reduced to its ID');

    // Default: text only (question + transcript), no screenshot.
    const a = await askAndWait('first question');
    assert.strictEqual(a.status, 'complete', a.error);
    assert(a.timing && a.timing.askedAt > 0, 'timing.askedAt recorded');
    assert(a.timing.builtAt >= a.timing.askedAt, 'timing.builtAt >= askedAt');
    assert(a.timing.sentAt >= a.timing.builtAt, 'timing.sentAt >= builtAt');
    assert(a.timing.firstWordAt >= a.timing.sentAt, 'timing.firstWordAt >= sentAt');
    assert(a.timing.finishedAt >= a.timing.firstWordAt, 'timing.finishedAt >= firstWordAt');
    assert.strictEqual(a.timing.provider, 'chatgpt');
    assert.strictEqual(a.timing.withScreen, false);
    assert(a.timing.promptChars > 0, 'timing.promptChars > 0');
    assert.strictEqual(a.timing.failedOver, false);
    for (const part of ['files=0', 'BE BRIEF', 'CV TEXT', 'first question']) assert(a.text.includes(part), `missing ${part}: ${a.text}`);
    assert(!a.text.includes('screenshot'), 'no screenshot note when none is attached');
    let users = (await js(`doer.invoke('get-messages')`)).filter((m) => m.role === 'user');
    assert.strictEqual(users[0].screenshot, undefined, 'no screenshot unless asked');

    // While a long reply streams into the expanded chat, the window keeps one height (no jumping): the reply
    // scrolls inside, like the original.
    const chatWin = byPage('chat.html');
    const long = Array.from({ length: 60 }, (_, i) => `line${i}
`).join(' ');
    let streaming = true;
    const longReply = askAndWait(long).finally(() => { streaming = false; });
    while (chatWin.getContentSize()[1] < 300) await sleep(20); // expanded
    await sleep(100);
    let resizes = 0;
    const onResize = () => resizes++;
    chatWin.on('resize', onResize);
    const heights = new Set();
    while (streaming) { heights.add(chatWin.getBounds().height); await sleep(50); }
    chatWin.off('resize', onResize);
    assert.strictEqual((await longReply).status, 'complete');
    assert.strictEqual(heights.size, 1, `the chat window must keep one height while a reply streams, saw ${[...heights]}`);
    assert.strictEqual(resizes, 0, `the chat window was resized ${resizes} times while a reply streamed`);

    // 📷 / Ctrl+Shift+Enter: screenshot attached.
    const b = await askAndWait('second question', true);
    assert(b.text.includes('files=1') && b.text.includes('second question') && b.text.includes('A screenshot of my screen is attached'), b.text);
    assert(!b.text.includes('BE BRIEF') && !b.text.includes('CV TEXT'), 'mode context is sent once, not every time');
    users = (await js(`doer.invoke('get-messages')`)).filter((m) => m.role === 'user');
    assert.match(users.at(-1).screenshot, /^data:image\/png;base64,/, 'screenshot thumbnail kept for the "Viewed screen" pill');

    // A send that fails after the message was built must not count the mode as delivered: the next ask
    // (here, the retry) sends its instructions again. A different chat hasn't seen them either.
    await js(`doer.patch({ modes: [{ id: 'm1', name: 'Interview', prompt: 'BE BRIEF', files: [], sections: [], updatedAt: 2 }] })`);
    const realSend = bridge.send;
    bridge.send = () => Promise.reject(new Error('site down'));
    const failed = await askAndWait('fails');
    bridge.send = realSend;
    assert.strictEqual(failed.status, 'error');
    assert(failed.timing && failed.timing.finishedAt >= failed.timing.askedAt, 'failed ask still records finishedAt');
    assert.strictEqual(failed.timing.firstWordAt, null, 'failed ask has null firstWordAt');
    await js(`doer.send('chat-retry')`);
    for (let r; !(r = (await js(`doer.invoke('get-messages')`)).at(-1)) || r.id === failed.id || r.role !== 'assistant' || r.status === 'running';) await sleep(200);
    const retried = (await js(`doer.invoke('get-messages')`)).at(-1);
    assert(retried.text.includes('BE BRIEF'), `retry after a failed send must resend the mode: ${retried.text}`);
    await js(`doer.patch({ chatId: 'other' })`);
    const other = await askAndWait('new chat');
    assert(other.text.includes('BE BRIEF'), `a new chat must get the mode: ${other.text}`);
    const again = await askAndWait('same chat');
    assert(!again.text.includes('BE BRIEF'), `the mode is sent once per chat: ${again.text}`);
    await js(`doer.send('clear-chat')`);
    // Humanize: disabled with nothing to rewrite; after an answer, it asks the same chat to rewrite its last answer.
    const humanizeBtn = (action) => js(`(() => { const b = [...document.querySelectorAll('#actions button')].find((b) => b.textContent.includes('Humanize'));
      return b && (${action === 'click' ? 'b.click(), true' : 'b.disabled'}); })()`);
    await sleep(200);
    assert.strictEqual(await humanizeBtn('disabled'), true, 'Humanize is disabled with no answer to rewrite');
    const cleared = await askAndWait('after clear');
    assert(cleared.text.includes('BE BRIEF'), `Clear starts over, so the mode is sent again: ${cleared.text}`);
    assert(await js(`(() => { const a = document.getElementById('actions'); return a.scrollWidth <= a.clientWidth; })()`), 'the quick actions fit the panel');
    const humanized = async () => {
      const lastId = (await js(`doer.invoke('get-messages')`)).at(-1).id;
      assert.strictEqual(await humanizeBtn('disabled'), false, 'Humanize is enabled after an answer');
      await humanizeBtn('click');
      for (;;) {
        const last = (await js(`doer.invoke('get-messages')`)).at(-1);
        if (last.id !== lastId && last.role === 'assistant' && last.status !== 'running') return last;
        await sleep(200);
      }
    };
    const h = await humanized();
    assert.strictEqual(h.status, 'complete', h.error);
    assert(h.text.includes('Rewrite your last answer so it sounds natural'), `Humanize sends the rewrite request: ${h.text}`);
    assert(!h.text.includes('The answer to rewrite'), 'the same chat has the answer: its text is not sent again');
    // In a chat that didn't write the answer, the answer's text goes along.
    await js(`doer.patch({ chatIds: { chatgpt: 'fresh-chat', claude: '' } })`);
    const h2 = await humanized();
    assert(h2.text.includes('The answer to rewrite') && h2.text.includes('Rewrite your last answer'), `another chat gets the answer to rewrite: ${h2.text}`);
    await js(`doer.patch({ chatIds: { chatgpt: 'other', claude: '' } })`);

    // The main service fails with a recognised problem before answering: the question goes to the other service,
    // whose chat gets the mode (it never had it), and later questions go there first.
    bridge.PROVIDERS.claude = { ...bridge.PROVIDERS.chatgpt, name: 'Claude', url: (id) => `${fakeUrl}#${id}` };
    const limited = () => Promise.reject(Object.assign(new Error('ChatGPT says you’ve reached a usage or rate limit.'), { code: 'limit' }));
    bridge.send = (o) => (o.provider.name === 'ChatGPT' ? limited() : realSend(o));
    await js(`doer.patch({ chatIds: { chatgpt: 'abc', claude: 'cl1' } })`);
    const switched = await askAndWait('switch me');
    assert.strictEqual(switched.status, 'complete', switched.error);
    assert.deepStrictEqual([switched.timing.provider, switched.timing.failedOver, switched.timing.problem], ['claude', true, 'limit']);
    assert.match(switched.note, /usage or rate limit\. Asked Claude instead\./);
    assert(switched.text.includes('BE BRIEF'), `the chat switched to gets the mode: ${switched.text}`);
    const stays = await askAndWait('next one');
    assert.deepStrictEqual([stays.timing.provider, stays.timing.failedOver], ['claude', false], 'stays with Claude');
    assert(!stays.text.includes('BE BRIEF'), 'Claude already has the mode');

    // Once answer text has arrived, a failure is shown, not retried elsewhere (two half-answers would mix).
    bridge.send = (o) => (o.provider.name === 'ChatGPT'
      ? (o.onUpdate({ text: 'half an answer' }), Promise.reject(Object.assign(new Error('connection lost'), { code: 'network' })))
      : realSend(o));
    await js(`doer.patch({ chatIds: { chatgpt: 'abc2', claude: 'cl1' } })`); // a changed setup starts with the main service again
    const half = await askAndWait('cut off');
    assert.deepStrictEqual([half.status, half.timing.provider, half.note], ['error', 'chatgpt', undefined]);
    bridge.send = realSend;

    // The chat bridge on its own, against pages that misbehave. An old answer on the page must never come back as
    // the answer to a question that didn't go out.
    const page = (flags) => ({ ...bridge.PROVIDERS.chatgpt, url: (id) => `${fakeUrl.href}?${flags}#${id}` });
    const sendTo = (flags, text) => bridge.send({ provider: page(flags), chatId: 't1', text });
    const fails = async (flags, code) => {
      const e = await sendTo(flags, 'lost question').then((r) => assert.fail(`${flags}: answered ${JSON.stringify(r.text)}`), (x) => x);
      assert.strictEqual(e.code, code, `${flags}: ${e.message}`);
    };
    await fails('history&nosend', 'selector');
    await fails('history&outofusage', 'limit');
    const enter = await sendTo('history&ignoreclick', 'by enter');
    assert.match(enter.text, /you said: by enter$/, 'a site that ignores the click gets Enter');
    const draft = await sendTo('draft', 'clean');
    assert.match(draft.text, /you said: clean$/, `the box is emptied first: ${draft.text}`);
    // Two answers to choose from: the left one is taken (it's second in the markup), and the next question goes out.
    const chosen = await sendTo('choice', 'pick');
    assert.strictEqual(chosen.text, 'LEFT ANSWER to pick');
    assert.match((await sendTo('choice', 'after')).text, /you said: after$/);

    await js(`doer.patch({ chatIds: { chatgpt: '', claude: '' } })`);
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
