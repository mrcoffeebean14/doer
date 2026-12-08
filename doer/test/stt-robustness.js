// STT robustness & interruption tests (Deepgram, Speechmatics, stt-router) against local mocks.
// Covers: flush timeouts, repeated WS drops & recovery counter resets, dual-speaker barge-in isolation,
// bounded MAX_REPLAY failover, mid-utterance router.reset(), close during handshake, and malformed frames.
// Run: node test/stt-robustness.js
const assert = require('assert');
const { WebSocketServer } = require('ws');
const deepgram = require('../deepgram');
const speechmatics = require('../speechmatics');
const { createRouter } = require('../stt-router');
const { mockDeepgram, mockSpeechmatics } = require('./mocks');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 5000) => {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const audio = (samples = 1600, val = 0.15) => new Float32Array(samples).fill(val);

(async () => {
  // 1. Deepgram: flush() timeout interruption (server never sends from_finalize), followed by normal speech.
  {
    const mock = mockDeepgram();
    await mock.ready;
    const lines = [], partials = [], errors = [];
    const s = deepgram.createStream({
      apiKey: 'dg', url: mock.url(),
      onTranscript: (t) => lines.push(t), onPartial: (t) => partials.push(t), onError: (e) => errors.push(e),
    });
    s.push(audio());
    await until(() => mock.conns[0]?.frames.length === 1, 'dg audio');
    const c = mock.conns[0];
    // Send a non-terminated final (no trailing .?!) and swallow Finalize so flush() hits FLUSH_TIMEOUT.
    c.ws.send(JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'Half a sentence' }] } }));
    await until(() => partials.at(-1) === 'Half a sentence', 'partial buffered');
    c.ws.removeAllListeners('message'); // simulate stalled Finalize reply
    const t0 = Date.now();
    await s.flush();
    const dt = Date.now() - t0;
    assert.ok(dt >= 1400 && dt < 2500, `Deepgram flush timeout took ${dt} ms`);
    assert.deepStrictEqual(lines, ['Half a sentence'], 'buffered final emitted on flush timeout');
    assert.deepStrictEqual(errors, []);
    await s.close();
    mock.stop();
    console.log('1. Deepgram flush timeout emits buffered words and recovers');
  }

  // 2. Deepgram: drop counter resets after successful words, then 4 consecutive empty drops trigger fatal error.
  {
    const mock = mockDeepgram();
    await mock.ready;
    const lines = [], statuses = [], errors = [];
    const s = deepgram.createStream({
      apiKey: 'dg', url: mock.url(),
      onTranscript: (t) => lines.push(t), onStatus: (st) => statuses.push(st), onError: (e) => errors.push(e),
    });
    // 2 drops in a row -> still recoverable
    for (let i = 0; i < 2; i++) {
      s.push(audio());
      await until(() => mock.conns.length === i + 1 && mock.conns[i].frames.length === 1, `conn ${i}`);
      mock.conns[i].ws.terminate(); // abrupt network drop -> client receives close 1006
      await until(() => statuses.filter((x) => x === 'reconnecting').length === i + 1, `reconnect ${i}`);
    }
    // Reconnect and deliver a real transcript -> resets drops back to 0.
    s.push(audio());
    await until(() => mock.conns.length === 3 && mock.conns[2].frames.length === 1, 'conn 2');
    mock.conns[2].ws.send(JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'Recovered line.' }] } }));
    await until(() => lines.length === 1, 'recovered transcript');

    // Now 3 more recoverable drops without words (still <= MAX_DROPS=3), then 4th drop -> fatal!
    for (let i = 2; i < 6; i++) {
      if (i > 2) {
        s.push(audio());
        await until(() => mock.conns.length === i + 1 && mock.conns[i].frames.length === 1, `drop conn ${i}`);
      }
      mock.conns[i].ws.close(1011, 'idle');
      if (i < 5) await until(() => statuses.filter((x) => x === 'reconnecting').length === i + 1, `drop reconnect ${i}`);
    }
    await until(() => errors.length === 1, 'fatal after 4 consecutive drops');
    assert.match(errors[0].message, /connection closed \(code 1011\)/);
    mock.stop();
    console.log('2. Deepgram drop counter resets on transcript and fails after >3 empty drops');
  }

  // 3. Speechmatics: malformed frames ignored + close() before RecognitionStarted doesn't hang.
  {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise((r) => wss.on('listening', r));
    wss.on('connection', (ws) => {
      ws.on('message', (_data, isBin) => {
        if (isBin) return;
        // Send malformed JSON + binary frame, and intentionally never send RecognitionStarted.
        ws.send('{bad-json');
        ws.send(Buffer.from([1, 2, 3]), { binary: true });
      });
    });
    const errors = [];
    const s = speechmatics.createStream({
      apiKey: 'sm', url: `ws://127.0.0.1:${wss.address().port}/v2/`,
      onTranscript: () => {}, onError: (e) => errors.push(e),
    });
    s.push(audio());
    await sleep(100);
    await s.close(); // must resolve immediately when !started
    assert.deepStrictEqual(errors, []);
    wss.close();
    console.log('3. Speechmatics ignores malformed frames and closes cleanly pre-handshake');
  }

  // 4. Dual-speaker barge-in + selective flush('me') + bounded MAX_REPLAY failover.
  {
    const dg = mockDeepgram(), sm = mockSpeechmatics();
    await Promise.all([dg.ready, sm.ready]);
    dg.line = 'me finished';
    sm.line = 'them interrupted';
    const lines = [], partials = [], changes = [];
    const router = createRouter({
      providers: [
        { name: 'deepgram', apiKey: 'dg-k', create: (o) => deepgram.createStream({ ...o, url: dg.url() }) },
        { name: 'speechmatics', apiKey: 'sm-k', create: (o) => speechmatics.createStream({ ...o, url: sm.url() }) },
      ],
      roles: ['me', 'them'],
      onLine: (role, text, provider) => lines.push({ role, text, provider }),
      onPartial: (role, text, provider) => partials.push({ role, text, provider }),
      onChange: (c) => changes.push(c),
    });

    // Both speakers talk simultaneously; push >15 s (20 s = 20 chunks of 16000) to "them" to test MAX_REPLAY cap.
    router.push('me', audio(1600));
    await until(() => dg.conns.length === 1 && dg.conns[0].frames.length === 1, 'me connected');
    const meConn = dg.conns[0];
    router.push('them', audio(16000));
    await until(() => dg.conns.length === 2 && dg.conns[1].frames.length === 1, 'them connected');
    const themConn = dg.conns[1];

    // Emit concurrent partials for me and them
    meConn.ws.send(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'I think' }] } }));
    themConn.ws.send(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Wait a' }] } }));
    await until(() => partials.some((p) => p.role === 'me' && p.text === 'I think') && partials.some((p) => p.role === 'them' && p.text === 'Wait a'), 'concurrent partials');

    // Push 19 more 1 s chunks to "them" (20 s total) so pending['them'] exceeds MAX_REPLAY (15 s = 240000 samples)
    for (let i = 0; i < 19; i++) router.push('them', audio(16000));
    await until(() => themConn.frames.length === 20, 'all 20 chunks sent to dg them');

    // Selective flush('me') finishes 'me' and clears me's replay buffer, leaving 'them' intact!
    await router.flush('me');
    assert.deepStrictEqual(lines, [{ role: 'me', text: 'me finished', provider: 'deepgram' }]);

    // Now Deepgram fails fatally mid-utterance on "them" (1008 audio rejected) -> failover to Speechmatics.
    themConn.ws.close(1008, 'DATA-0000');
    await until(() => router.provider === 'speechmatics', 'failover to speechmatics');
    // Partials for both roles on deepgram should have been cleared on switch
    assert.ok(partials.some((p) => p.role === 'them' && p.text === '' && p.provider === 'deepgram'), 'old provider partials cleared');
    // Only "them" had un-flushed audio, so only "them" opens a Speechmatics connection on failover;
    // stt-router replays up to MAX_REPLAY (15 s) and speechmatics.js buffers up to MAX_BUFFER (5 s) pre-handshake.
    await until(() => sm.conns.length === 1 && sm.conns[0].frames.length === 5, 'speechmatics connection for replayed them');
    await sleep(100);
    assert.strictEqual(sm.conns.length, 1, 'flushed role must not open a connection or replay stale audio');
    assert.strictEqual(sm.conns[0].frames.length, 5, 'bounded replay fits Speechmatics 5 s pre-handshake buffer');

    await router.flush('them');
    assert.ok(lines.some((l) => l.role === 'them' && l.provider === 'speechmatics'), 'them finished on fallback');

    // 5. Mid-utterance router.reset() (e.g. API key updated while fallback is active)
    router.push('me', audio(1600));
    router.reset();
    assert.strictEqual(router.provider, 'deepgram');
    await until(() => dg.conns.length === 3, 'restored primary connection after reset');

    await router.close();
    dg.stop();
    sm.stop();
    console.log('4. Dual-speaker barge-in, selective flush, bounded MAX_REPLAY failover, and mid-session reset PASS');
  }

  console.log('PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
