// Deepgram client against a local mock server (no API key or network needed). Run: node test/deepgram.js
const assert = require('assert');
const { createStream, languageCode, toLinear16 } = require('../deepgram');
const { mockDeepgram } = require('./mocks');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 3000) => {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

(async () => {
  assert.deepStrictEqual(['en-US', 'en-IN', 'en', 'yue-HK', 'zh-CN', 'bn-BD', 'pt-PT', 'ar'].map(languageCode), ['en-US', 'en-IN', 'en', 'zh-HK', 'zh-CN', 'bn', 'pt', 'ar']);
  assert.deepStrictEqual([...new Int16Array(toLinear16(new Float32Array([0, 1, -1, 0.5, 2, -3])).buffer.slice(0))].slice(0, 6), [0, 32767, -32767, 16384, 32767, -32767]);

  // 1. Handshake, buffering until open, linear16 frames, lines, KeepAlive in silence, Finalize, CloseStream.
  {
    const mock = mockDeepgram();
    await mock.ready;
    const lines = [], errors = [];
    const partials = [];
    const s = createStream({ apiKey: 'dg123', url: mock.url(), language: 'yue-HK', keyterms: ['Postgres', 'HashMap'], keepAliveMs: 200, onTranscript: (t) => lines.push(t), onPartial: (t) => partials.push(t), onError: (e) => errors.push(e) });
    s.push(new Float32Array([0.5, -0.5]));
    s.push(new Float32Array([1]));
    await until(() => mock.conns[0]?.frames.length === 2, 'buffered audio');
    const c = mock.conns[0];
    assert.strictEqual(c.auth, 'Token dg123');
    assert.deepStrictEqual(c.url.searchParams.getAll('keyterm'), ['Postgres', 'HashMap'], 'word hints sent as keyterm');
    c.url.searchParams.delete('keyterm');
    const q = Object.fromEntries(c.url.searchParams);
    assert.deepStrictEqual(q, { model: 'nova-3', language: 'zh-HK', encoding: 'linear16', sample_rate: '16000', channels: '1', smart_format: 'true', punctuate: 'true', interim_results: 'true' });
    assert.deepStrictEqual([...new Int16Array(c.frames[0].buffer.slice(c.frames[0].byteOffset, c.frames[0].byteOffset + 4))], [16384, -16383], 'audio sent as linear16');

    // Finals are joined into a line at end punctuation; a mid-sentence speech_final (tiny pause) doesn't split it.
    // Until then the words in progress (finished + interim) are shown, and cleared once the line is out.
    const say = (o) => c.ws.send(JSON.stringify(o));
    say({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Hel' }] } }); // interim: shown, not a line
    say({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Can you explain how a hashmap' }] } });
    say({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: '' }] } });
    say({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'works?' }] } });
    await until(() => lines.length === 1, 'first line');
    assert.deepStrictEqual(lines, ['Can you explain how a hashmap works?']);
    assert.deepStrictEqual(partials.slice(0, 4), ['Hel', 'Can you explain how a hashmap', 'Can you explain how a hashmap', '']);

    // Silence: KeepAlive keeps the socket open without sending audio.
    await sleep(700);
    assert.ok(c.json.filter((m) => m.type === 'KeepAlive').length >= 2, 'KeepAlive while silent');

    // flush(): Finalize, resolves on the from_finalize result with its words in.
    s.push(new Float32Array(160));
    await until(() => c.frames.length === 3, 'more audio');
    const t0 = Date.now();
    await s.flush();
    assert.ok(Date.now() - t0 < 1000, 'flush resolved on from_finalize, not the timeout');
    assert.ok(c.json.some((m) => m.type === 'Finalize'));
    assert.strictEqual(lines.at(-1), mock.line);
    await s.flush(); // nothing new sent: no second Finalize
    assert.strictEqual(c.json.filter((m) => m.type === 'Finalize').length, 1);

    // close(): CloseStream, waits for Metadata / the socket to close.
    await s.close();
    assert.deepStrictEqual(c.json.at(-1), { type: 'CloseStream' });
    await until(() => c.ws.readyState === c.ws.CLOSED, 'socket closed');
    s.push(new Float32Array(160)); // ignored after close
    await sleep(100);
    assert.strictEqual(c.frames.length, 3);
    assert.deepStrictEqual(errors, []);
    mock.stop();
  }

  // 2. Refusals that should move Doer to the other provider.
  for (const [status, reason] of [[401, /API key was rejected/], [402, /out of credits/], [429, /rate or concurrency limit/]]) {
    const mock = mockDeepgram();
    await mock.ready;
    mock.reject = status;
    const errors = [];
    const s = createStream({ apiKey: 'k', url: mock.url(), onTranscript: () => {}, onError: (e) => errors.push(e) });
    s.push(new Float32Array(10));
    await until(() => errors.length, `HTTP ${status}`);
    assert.strictEqual(errors[0].provider, 'deepgram');
    assert.strictEqual(errors[0].code, status);
    assert.match(errors[0].message, reason);
    console.log(`HTTP ${status}: "${errors[0].message}"`);
    mock.stop();
  }

  // 3. A recoverable drop (idle timeout, 1011) reconnects on the next audio; undecodable audio (1008) is fatal.
  {
    const mock = mockDeepgram();
    await mock.ready;
    const errors = [];
    const s = createStream({ apiKey: 'k', url: mock.url(), onTranscript: () => {}, onError: (e) => errors.push(e) });
    s.push(new Float32Array(10));
    await until(() => mock.conns[0]?.frames.length === 1, 'audio');
    mock.conns[0].ws.close(1011, 'NET-0001');
    await sleep(200);
    s.push(new Float32Array(10));
    await until(() => mock.conns.length === 2 && mock.conns[1].frames.length === 1, 'reconnect');
    assert.deepStrictEqual(errors, []);
    mock.conns[1].ws.close(1008, 'DATA-0000');
    await until(() => errors.length, '1008');
    assert.match(errors[0].message, /audio was rejected/);
    mock.stop();
  }

  console.log('PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
