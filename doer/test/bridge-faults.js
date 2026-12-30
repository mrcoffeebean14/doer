// chat-bridge.js against pages that misbehave the way the real sites do (test/fake-chat.html): lost pictures, failed
// uploads, reloads, crashes, limits, cancelled questions. Every one must end in the right answer or a named problem.
const { app, nativeImage } = require('electron');
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const bridge = require('../chat-bridge');

const fakeUrl = pathToFileURL(path.join(__dirname, 'fake-chat.html'));
app.setPath('userData', path.join(app.getPath('temp'), `doer-test-${process.pid}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error('FAIL timeout'); app.exit(1); }, 100000);
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  try {
    // The chat bridge on its own, against pages that misbehave. An old answer on the page must never come back as
    // the answer to a question that didn't go out.
    const page = (flags) => ({ ...bridge.PROVIDERS.chatgpt, home: fakeUrl.href, url: (id) => `${fakeUrl.href}?${flags}#${id}` });
    const sendTo = (flags, text) => bridge.send({ provider: page(flags), chatId: 't1', text });
    const fails = async (flags, code) => {
      const e = await sendTo(flags, 'lost question').then((r) => assert.fail(`${flags}: answered ${JSON.stringify(r.text)}`), (x) => x);
      assert.strictEqual(e.code, code, `${flags}: ${e.message}`);
    };
    await fails('history&nosend', 'selector');
    await fails('history&outofusage', 'limit');
    await fails('history&outoffree', 'limit');
    const enter = await sendTo('history&ignoreclick', 'by enter');
    assert.match(enter.text, /you said: by enter$/, 'a site that ignores the click gets Enter');
    const draft = await sendTo('draft', 'clean');
    assert.match(draft.text, /you said: clean$/, `the box is emptied first: ${draft.text}`);
    // Two answers to choose from: the left one is taken (it's second in the markup), and the next question goes out.
    const chosen = await sendTo('choice', 'pick');
    assert.strictEqual(chosen.text, 'LEFT ANSWER to pick');
    assert.match((await sendTo('choice', 'after')).text, /you said: after$/);

    // Screenshots: sent only once really uploaded, whatever the page does.
    const status = { code: 200, delay: 1200, hits: 0 };
    const server = require('http').createServer((q, r) => { q.resume(); status.hits++; setTimeout(() => { r.statusCode = status.code; r.end(); }, status.delay); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const up = `upload=${server.address().port}`;
    const image = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
    const shot = (flags, text, more) => bridge.send({ provider: page(flags), chatId: 't1', text, image, ...more });
    let t0 = Date.now(), sentAfter;
    const slow = await shot(up, 'slow upload', { onSent: () => { sentAfter = Date.now() - t0; } });
    assert.match(slow.text, /^files=1 you said: slow upload$/);
    assert(sentAfter >= 1200, `waits for the upload: sent after ${sentAfter} ms`);
    status.delay = 0;
    assert.match((await shot(`${up}&ignorepaste`, 'again')).text, /^files=1 /, 'an ignored paste is pasted again');
    assert.match((await shot(`${up}&leftover`, 'only mine')).text, /^files=1 /, 'a leftover picture does not go along');
    assert.match((await sendTo('leftover', 'no picture')).text, /^files=0 /, 'nor with a question without one');
    status.code = 500; status.hits = 0;
    const lostShot = await shot(up, 'never sent').then((r) => assert.fail(r.text), (e) => e);
    assert.deepStrictEqual([lostShot.code, status.hits], ['upload', 3], lostShot.message);
    server.close();

    // The page reloads or dies mid-question: an error, never an old answer, and the next question works.
    await fails('reload', 'reloaded');
    assert.match((await sendTo('', 'after reload')).text, /you said: after reload$/);
    await fails('crash', 'crashed');
    assert.match((await sendTo('', 'after crash')).text, /you said: after crash$/);
    assert.match((await sendTo('nearlimit&slowstart', 'fine')).text, /you said: fine$/, 'a warning about a limit is not a limit');
    // Cancelled before its answer began: it can't come back as the answer to the next question.
    const gone = sendTo('slowstart', 'first').then(() => assert.fail('answered'), (e) => e);
    await sleep(700);
    bridge.cancel();
    const nextOne = sendTo('slowstart', 'second');
    assert((await gone).cancelled);
    assert.match((await nextOne).text, /you said: second$/);

    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
