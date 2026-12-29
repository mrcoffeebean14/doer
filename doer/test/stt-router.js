// Provider failover (stt-router.js) with the real Deepgram and Speechmatics clients against local mock servers.
// Run: node test/stt-router.js
const assert = require('assert');
const deepgram = require('../deepgram');
const speechmatics = require('../speechmatics');
const { createRouter } = require('../stt-router');
const { mockDeepgram, mockSpeechmatics } = require('./mocks');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 4000) => {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const speech = (n = 1600) => new Float32Array(n).fill(0.1);
const smFrames = (c) => c.frames.length;

(async () => {
  const dg = mockDeepgram(), sm = mockSpeechmatics();
  await Promise.all([dg.ready, sm.ready]);
  dg.line = 'deepgram heard this';
  sm.line = 'speechmatics heard this';
  const reset = () => { for (const m of [dg, sm]) { m.conns.length = 0; m.reject = 0; } };

  const setup = (order, keys = { deepgram: 'dg-key', speechmatics: 'sm-key' }, retryMs) => {
    const lines = [], changes = [];
    const create = {
      deepgram: (o) => deepgram.createStream({ ...o, url: dg.url() }),
      speechmatics: (o) => speechmatics.createStream({ ...o, url: sm.url() }),
    };
    const router = createRouter({
      providers: order.map((name) => ({ name, apiKey: keys[name], create: create[name] })),
      roles: ['me', 'them'],
      retryMs,
      onLine: (role, text, provider) => lines.push({ role, text, provider }),
      onChange: (c) => changes.push(c),
    });
    return { router, lines, changes };
  };

  // 1. Deepgram (primary) is out of credit (402): both roles move to Speechmatics, and the speech already
  //    sent is replayed there, so nothing is lost.
  {
    reset();
    dg.reject = 402;
    const { router, lines, changes } = setup(['deepgram', 'speechmatics']);
    assert.strictEqual(router.provider, 'deepgram');
    router.push('me', speech());
    router.push('them', speech());
    await until(() => router.provider === 'speechmatics', 'failover to Speechmatics');
    assert.strictEqual(changes.length, 2, 'one switch, though both roles failed');
    assert.match(changes[1].error.message, /Deepgram: out of credits/);
    assert.deepStrictEqual([changes[1].from, changes[1].provider], ['deepgram', 'speechmatics']);
    await until(() => sm.conns.length === 2 && sm.conns.every((c) => smFrames(c) === 1), 'replayed audio on both roles');
    assert.deepStrictEqual(sm.conns.map((c) => c.auth).sort(), ['Bearer sm-key', 'Bearer sm-key']);
    await router.flush(); // ForceEndOfUtterance on both → their words
    assert.deepStrictEqual(lines.map((l) => `${l.role}:${l.provider}`).sort(), ['me:speechmatics', 'them:speechmatics']);
    await router.close();
    for (const c of sm.conns) assert.deepStrictEqual(c.json.at(-1), { message: 'EndOfStream', last_seq_no: smFrames(c) });
    console.log(`1. ${changes[1].error.message} → ${changes[1].provider}; lines: ${lines.length}`);
  }

  // 2. Speechmatics (primary) hits its concurrency quota mid-session: switch to Deepgram, replaying the
  //    utterance in progress.
  {
    reset();
    const { router, lines, changes } = setup(['speechmatics', 'deepgram']);
    router.push('me', speech());
    await until(() => sm.conns[0] && smFrames(sm.conns[0]) === 1, 'audio on Speechmatics');
    router.push('me', speech());
    await until(() => smFrames(sm.conns[0]) === 2, 'more audio');
    sm.conns[0].ws.send(JSON.stringify({ message: 'Error', type: 'quota_exceeded', reason: 'Concurrent quota exceeded' }));
    sm.conns[0].ws.close(4005);
    await until(() => router.provider === 'deepgram', 'failover to Deepgram');
    assert.match(changes.at(-1).error.message, /Speechmatics: too many sessions at once/);
    await until(() => dg.conns[0]?.frames.length === 2, 'both chunks of the utterance replayed to Deepgram');
    await router.flush('me');
    assert.deepStrictEqual(lines, [{ role: 'me', text: 'deepgram heard this', provider: 'deepgram' }]);
    // flush() forgets the finished utterance: a later failure doesn't replay it again.
    await router.close();
    assert.ok(dg.conns[0].json.some((m) => m.type === 'Finalize'), 'Finalize on flush');
    assert.deepStrictEqual(dg.conns[0].json.at(-1), { type: 'CloseStream' }, 'CloseStream on close');
    console.log(`2. ${changes.at(-1).error.message} → ${changes.at(-1).provider}`);
  }

  // 3. Both fail: the router reports that none is left.
  {
    reset();
    dg.reject = 401;
    sm.reject = 401;
    const { router, changes } = setup(['deepgram', 'speechmatics']);
    router.push('me', speech());
    await until(() => changes.at(-1).provider === null, 'no provider left');
    assert.match(changes.at(-1).error.message, /Speechmatics: the API key was rejected/);
    assert.strictEqual(router.provider, null);
    router.push('me', speech()); // no-op, no crash
    await router.flush();
    await router.close();
    console.log('3. both rejected → no provider');
  }

  // 4. A provider without a key is skipped up front; no keys at all → none.
  {
    reset();
    const { router, changes } = setup(['deepgram', 'speechmatics'], { deepgram: '', speechmatics: 'sm-key' });
    assert.strictEqual(router.provider, 'speechmatics');
    assert.deepStrictEqual(changes[0].skipped, ['deepgram']);
    assert.strictEqual(changes[0].error, null);
    await router.close();
    const none = setup(['deepgram', 'speechmatics'], { deepgram: '', speechmatics: '' });
    assert.strictEqual(none.router.provider, null);
    assert.deepStrictEqual(none.changes[0].skipped, ['deepgram', 'speechmatics']);
  }

  // 5. reset() (a key was fixed) starts again from the primary.
  {
    reset();
    dg.reject = 401;
    const { router } = setup(['deepgram', 'speechmatics']);
    router.push('me', speech());
    await until(() => router.provider === 'speechmatics', 'failover');
    dg.reject = 0;
    router.reset();
    assert.strictEqual(router.provider, 'deepgram');
    router.push('me', speech());
    await until(() => dg.conns.length === 1 && dg.conns[0].frames.length >= 1, 'Deepgram used again');
    await router.close();
  }

  // 6. The connection drops for a while: both fail, then the transcript comes back by itself, with the words
  //    spoken in between.
  {
    reset();
    dg.reject = sm.reject = 503;
    const { router, lines, changes } = setup(['deepgram', 'speechmatics'], undefined, [300]);
    router.push('me', speech());
    await until(() => router.provider === null, 'both down');
    router.push('me', speech());
    await router.flush('me'); // the speaker paused while there was no connection
    dg.reject = sm.reject = 0;
    await until(() => router.provider === 'deepgram', 'back by itself');
    assert.strictEqual(changes.at(-1).error, null, 'the error is cleared');
    await until(() => dg.conns[0]?.frames.length === 2, 'the speech in between is sent');
    await router.flush('me');
    assert.strictEqual(lines.length, 1);
    dg.reject = sm.reject = 503;
    await router.close();
    const n = changes.length;
    await sleep(400);
    assert.strictEqual(changes.length, n, 'no more tries after close');
    console.log('6. both down → back by itself');
  }

  // 7. A line that has arrived isn't replayed into the next provider, however long the speaker goes on.
  {
    reset();
    const { router, lines } = setup(['deepgram', 'speechmatics']);
    for (let i = 0; i < 20; i++) router.push('me', speech(16000));
    await until(() => dg.conns[0]?.frames.length === 20, 'audio on Deepgram');
    dg.conns[0].ws.send(JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'First part.' }] } }));
    await until(() => lines.length === 1, 'the first line');
    dg.conns[0].ws.close(1008);
    await until(() => sm.conns[0]?.frames.length === 5, 'only the last 5 s replayed');
    await router.close();
    console.log('7. finished lines are not replayed');
  }

  dg.stop();
  sm.stop();
  console.log('PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
