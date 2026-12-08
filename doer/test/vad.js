// Speech detection (Silero VAD): finds the sentence in test/speech.wav (Windows TTS, 16 kHz), cuts it at the
// pause, hands over a partial sentence on flush, ignores silence, and streams only speech through onAudio.
const { app } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createSegmenter, FRAME } = require('../vad');

app.whenReady().then(async () => {
  try {
    const dir = path.join(app.getPath('userData'), 'models');
    const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
    const pcm = wav.subarray(wav.indexOf('data') + 8);
    const speech = new Float32Array(pcm.length / 2);
    for (let i = 0; i < speech.length; i++) speech[i] = pcm.readInt16LE(i * 2) / 32768;
    const pad = (a, before, after) => { const o = new Float32Array(before + a.length + after); o.set(a, before); return o; };

    // Feed audio in 100 ms chunks, as the app does, and record everything the segmenter reports.
    const run = async (audio, { flushAt } = {}) => {
      const events = [];
      const seg = createSegmenter(dir, {
        onAudio: (a) => events.push(['audio', a.length]),
        onSpeaking: (on) => events.push(['speaking', on]),
        onSegment: (a) => events.push(['segment', a.length]),
      });
      for (let i = 0; i < audio.length; i += 1600) {
        if (flushAt !== undefined && i >= flushAt) { await seg.flush(); break; }
        await seg.push(audio.subarray(i, i + 1600));
      }
      const of = (k) => events.filter(([kind]) => kind === k).map(([, v]) => v);
      return { events, segments: of('segment'), streamed: of('audio').reduce((n, len) => n + len, 0) };
    };

    const padded = pad(speech, 16000 * 3, 16000 * 3);
    const full = await run(padded);
    assert.strictEqual(full.segments.length, 1, `one sentence expected, got ${full.segments.length}`);
    // The sentence is the speech plus its lead-in and tail, not the 6 s of silence around it.
    assert.ok(full.segments[0] < padded.length - 16000 * 4, 'silence around the sentence is left out');
    console.log(`sentence: ${(full.segments[0] / 16000).toFixed(2)} s of ${(padded.length / 16000).toFixed(2)} s`);

    // Streaming (Speechmatics): onAudio gets exactly the sentence's audio, all of it before onSpeaking(false)
    // (which is when the app asks Speechmatics to finish the utterance).
    assert.strictEqual(full.streamed, full.segments[0], 'the streamed audio is the sentence, lead-in and tail included');
    const lastAudio = full.events.findLastIndex(([k]) => k === 'audio');
    const stopped = full.events.findIndex(([k, v]) => k === 'speaking' && v === false);
    assert.ok(lastAudio < stopped, 'all audio is handed over before speaking ends');

    // Asking mid-sentence: flush ends the sentence now instead of waiting for the pause.
    const partial = await run(padded, { flushAt: 16000 * 3 + speech.length * 0.6 });
    assert.strictEqual(partial.segments.length, 1, 'flush mid-sentence delivers the partial sentence');
    assert.ok(partial.segments[0] < full.segments[0], 'the partial sentence is shorter');
    assert.ok(partial.events.some(([k, v]) => k === 'speaking' && v === false), 'flush ends speaking');

    // Over 28 s of nonstop speech while streaming: no forced sentence end in the middle (it would split a word
    // and the recogniser would garble it); all of it is streamed.
    const from = speech.findIndex((v) => Math.abs(v) > 0.01), to = speech.findLastIndex((v) => Math.abs(v) > 0.01);
    const voiced = speech.subarray(from, to);
    const reps = Math.ceil((16000 * 31) / voiced.length);
    const nonstop = new Float32Array(voiced.length * reps);
    for (let i = 0; i < reps; i++) nonstop.set(voiced, i * voiced.length);
    const long = await run(pad(nonstop, 16000, 32000));
    const ends = long.events.filter(([k, v]) => k === 'speaking' && v === false).length;
    console.log(`nonstop: ${(nonstop.length / 16000).toFixed(1)} s, sentence ends ${ends}, streamed ${(long.streamed / 16000).toFixed(1)} s`);
    assert.strictEqual(ends, 1, 'nonstop speech over 28 s must not be cut mid-way when streaming');
    assert.ok(long.streamed >= nonstop.length, 'all of it is streamed');

    // Short blips (a 64 ms slice of real speech, like a click or a cough) must not open a stream, and
    // several of them before a sentence must not pile up in its lead-in.
    const blip = voiced.subarray(Math.floor(voiced.length / 2), Math.floor(voiced.length / 2) + 1024);
    const blips = new Float32Array(16000 * 6);
    for (let i = 0; i < 5; i++) blips.set(blip, 16000 * (0.5 + i));
    const noise = await run(blips);
    assert.strictEqual(noise.streamed, 0, `blips alone must stream nothing, streamed ${noise.streamed} samples`);
    assert.strictEqual(noise.segments.length, 0, 'blips alone are no sentence');
    const both = new Float32Array(blips.length + padded.length);
    both.set(blips);
    both.set(padded, blips.length);
    const after = await run(both);
    console.log(`blips: alone streamed ${noise.streamed}; before the sentence streamed ${after.streamed} vs ${full.streamed} without`);
    assert.ok(Math.abs(after.streamed - full.streamed) <= 2 * FRAME, 'blips must not add to the next sentence\'s lead-in');

    const silence = await run(new Float32Array(16000 * 3));
    assert.strictEqual(silence.segments.length, 0, 'silence -> no sentences');
    assert.strictEqual(silence.streamed, 0, 'silence -> nothing streamed');
    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
