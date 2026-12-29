// Speechmatics client against a local mock server (no API key or network needed). Run: node test/speechmatics.js
const assert = require('assert');
const { WebSocketServer } = require('ws');
const { createStream, languageCode, appendPiece } = require('../speechmatics');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 3000) => {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

// A fake Speechmatics: records what it gets, answers like the real service when told to.
function mockServer({ delayStart = 0, rejectStatus = 0 } = {}) {
  const got = { headers: null, json: [], audio: [] };
  const wss = new WebSocketServer({
    port: 0,
    verifyClient: (info, cb) => (rejectStatus ? cb(false, rejectStatus) : cb(true)),
  });
  wss.on('connection', (ws, req) => {
    got.headers = req.headers;
    got.socket = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return got.audio.push(new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
      const m = JSON.parse(data);
      got.json.push(m);
      const say = (o) => ws.send(JSON.stringify(o));
      if (m.message === 'StartRecognition') setTimeout(() => say({ message: 'RecognitionStarted', id: 'x' }), delayStart);
      if (m.message === 'ForceEndOfUtterance') {
        say({ message: 'AddTranscript', forced: true, metadata: { transcript: 'world ' }, results: [] });
        say({ message: 'EndOfUtterance' });
      }
      if (m.message === 'EndOfStream') {
        say({ message: 'AddTranscript', metadata: { transcript: 'bye.' }, results: [{ type: 'punctuation', is_eos: true }] });
        say({ message: 'EndOfTranscript' });
      }
    });
  });
  const url = () => `ws://127.0.0.1:${wss.address().port}/v2/`;
  return { wss, got, url };
}

(async () => {
  assert.deepStrictEqual(['en-US', 'bn-BD', 'yue-HK', 'zh-CN', 'ar'].map(languageCode), ['en', 'bn', 'yue', 'cmn', 'ar']);
  // As the live service sends them: words with a trailing space, then punctuation attached to the previous word.
  assert.strictEqual(['Can you ', 'explain how ', 'works ', '? '].reduce(appendPiece, '').trim(), 'Can you explain how works?');
  assert.strictEqual(['Hi', ', ', 'there', '. '].reduce(appendPiece, '').trim(), 'Hi, there.');

  // 1. Handshake, StartRecognition, buffering until RecognitionStarted, seq_no, transcripts, flush, close.
  {
    const { wss, got, url } = mockServer({ delayStart: 300 });
    await new Promise((r) => wss.on('listening', r));
    const lines = [], errors = [];
    const partials = [];
    const s = createStream({ apiKey: 'k123', url: url(), language: 'yue-HK', operatingPoint: 'enhanced', keyterms: ['Postgres'], onTranscript: (t) => lines.push(t), onPartial: (t) => partials.push(t), onError: (e) => errors.push(e) });

    s.push(new Float32Array([0.1, 0.2]));
    s.push(new Float32Array([0.3]));
    await until(() => got.json.length, 'StartRecognition');
    assert.strictEqual(got.headers.authorization, 'Bearer k123');
    assert.deepStrictEqual(got.json[0], {
      message: 'StartRecognition',
      audio_format: { type: 'raw', encoding: 'pcm_f32le', sample_rate: 16000 },
      transcription_config: { language: 'yue', model: 'enhanced', max_delay: 1.5, enable_partials: true, additional_vocab: [{ content: 'Postgres' }] },
    });
    await sleep(100);
    assert.strictEqual(got.audio.length, 0, 'no audio before RecognitionStarted');

    await until(() => got.audio.length === 2, 'buffered audio');
    assert.deepStrictEqual(got.audio.map((a) => [...a].map((x) => +x.toFixed(2))), [[0.1, 0.2], [0.3]], 'buffered chunks sent in order, as float32');
    s.push(new Float32Array(160));
    await until(() => got.audio.length === 3, 'live audio');
    assert.strictEqual(s.seqNo, 3);

    // Words arrive in pieces and are joined into one line per sentence (is_eos) or utterance. Until then the
    // words in progress (finished + partial) are shown, and cleared once the line is out.
    got.socket.send(JSON.stringify({ message: 'AddPartialTranscript', metadata: { transcript: 'Hel' }, results: [] }));
    got.socket.send(JSON.stringify({ message: 'AddTranscript', metadata: { transcript: 'Hello ' }, results: [{ type: 'word' }] }));
    got.socket.send(JSON.stringify({ message: 'AddPartialTranscript', metadata: { transcript: 'the' }, results: [] }));
    got.socket.send(JSON.stringify({ message: 'AddTranscript', metadata: { transcript: 'there.' }, results: [{ type: 'punctuation', is_eos: true }] }));
    got.socket.send(JSON.stringify({ message: 'AddTranscript', metadata: { transcript: '   ' }, results: [] }));
    await until(() => lines.length === 1, 'first line');
    assert.deepStrictEqual(lines, ['Hello there.']);
    assert.deepStrictEqual(partials.slice(0, 4), ['Hel', 'Hello', 'Hello the', '']);

    // flush(): ForceEndOfUtterance, resolves on EndOfUtterance with the words in.
    const t0 = Date.now();
    await s.flush();
    assert.ok(got.json.some((m) => m.message === 'ForceEndOfUtterance'));
    assert.ok(Date.now() - t0 < 1000, 'flush resolved on EndOfUtterance, not the timeout');
    assert.deepStrictEqual(lines, ['Hello there.', 'world']);
    // Nothing new sent since: a second flush doesn't ask the server again.
    await s.flush();
    assert.strictEqual(got.json.filter((m) => m.message === 'ForceEndOfUtterance').length, 1);

    // close(): EndOfStream with the last seq_no, last words delivered, socket closed.
    s.push(new Float32Array(160));
    await until(() => got.audio.length === 4, 'audio before close');
    await s.close();
    assert.deepStrictEqual(got.json.at(-1), { message: 'EndOfStream', last_seq_no: 4 });
    assert.deepStrictEqual(lines.at(-1), 'bye.');
    await until(() => got.socket.readyState === got.socket.CLOSED, 'socket closed');
    s.push(new Float32Array(160)); // ignored after close
    await sleep(100);
    assert.strictEqual(got.audio.length, 4);
    assert.deepStrictEqual(errors, []);
    wss.close();
  }

  // 2. flush() never hangs: the server doesn't answer ForceEndOfUtterance.
  {
    const { wss, got, url } = mockServer();
    await new Promise((r) => wss.on('listening', r));
    const s = createStream({ apiKey: 'k', url: url(), onTranscript: () => {} });
    s.push(new Float32Array(10));
    await until(() => got.audio.length === 1, 'audio');
    got.socket.removeAllListeners('message'); // goes silent
    const t0 = Date.now();
    await s.flush();
    const waited = Date.now() - t0;
    assert.ok(waited >= 600 && waited < 1400, // no words were waiting
      `flush timed out after ${waited} ms`);
    s.close();
    wss.close();
  }

  // 3. Errors that end the stream (reported to the user).
  for (const [name, setup, type] of [
    ['bad key at the handshake (401)', { rejectStatus: 401 }, 'not_authorised'],
    ['quota error from the server', {}, 'quota_exceeded'],
  ]) {
    const { wss, got, url } = mockServer(setup);
    await new Promise((r) => wss.on('listening', r));
    const errors = [];
    const s = createStream({ apiKey: 'k', url: url(), onTranscript: () => {}, onError: (e) => errors.push(e) });
    s.push(new Float32Array(10));
    if (type === 'quota_exceeded') {
      await until(() => got.json.length, 'StartRecognition');
      got.socket.removeAllListeners('message');
      got.socket.send(JSON.stringify({ message: 'Error', type: 'quota_exceeded', reason: 'Concurrent quota exceeded' }));
      got.socket.close(4005);
    }
    await until(() => errors.length, name);
    assert.strictEqual(errors.length, 1, name);
    assert.strictEqual(errors[0].type, type, name);
    assert.match(errors[0].message, /^Speechmatics/, name);
    console.log(`${name}: "${errors[0].message}"`);
    wss.close();
  }

  // 4. A recoverable drop (idle timeout) after recognition started: no error, reconnects on the next audio.
  {
    const { wss, got, url } = mockServer();
    await new Promise((r) => wss.on('listening', r));
    let connections = 0;
    wss.on('connection', () => connections++);
    const errors = [];
    const s = createStream({ apiKey: 'k', url: url(), onTranscript: () => {}, onError: (e) => errors.push(e) });
    s.push(new Float32Array(10));
    await until(() => got.audio.length === 1, 'audio');
    got.socket.send(JSON.stringify({ message: 'Error', type: 'idle_timeout', reason: 'idle' }));
    got.socket.close(1008);
    await sleep(200);
    s.push(new Float32Array(10));
    await until(() => connections === 2 && got.audio.length === 2, 'reconnect');
    assert.deepStrictEqual(errors, []);
    await s.close();
    wss.close();
  }

  console.log('PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
