// Speech pipeline: Silero VAD cuts sentences, Whisper transcribes them. Uses test/speech.wav (Windows TTS, 16 kHz).
const { app } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { transcribe, defaultCacheDir } = require('../transcriber');
const { createSegmenter } = require('../vad');

app.whenReady().then(async () => {
  try {
    const dir = defaultCacheDir(app.getPath('userData'));
    const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
    const pcm = wav.subarray(wav.indexOf('data') + 8);
    const speech = new Float32Array(pcm.length / 2);
    for (let i = 0; i < speech.length; i++) speech[i] = pcm.readInt16LE(i * 2) / 32768;

    const t0 = Date.now();
    const text = await transcribe(dir, speech);
    console.log(`whisper: "${text}" (${Date.now() - t0} ms incl. model load)`);
    assert.match(text.toLowerCase(), /hash ?map/);
    assert.strictEqual(await transcribe(dir, new Float32Array(16000)), '', 'silence -> empty');

    // Feed audio the way the app does (4096-sample chunks) and collect the sentences the VAD cuts.
    const run = async (audio, { flushAt } = {}) => {
      const segments = [];
      const seg = createSegmenter(dir, { onSegment: (a) => segments.push(a) });
      for (let i = 0; i < audio.length; i += 4096) {
        if (flushAt !== undefined && i >= flushAt) { await seg.flush(); break; }
        await seg.push(audio.subarray(i, i + 4096));
      }
      return segments;
    };
    const pad = (a, before, after) => { const o = new Float32Array(before + a.length + after); o.set(a, before); return o; };

    const full = await run(pad(speech, 16000, 32000));
    assert.strictEqual(full.length, 1, `one sentence expected, got ${full.length}`);
    assert.match((await transcribe(dir, full[0])).toLowerCase(), /hash ?map/);

    // Asking mid-sentence: flush hands over what was said so far instead of waiting for the pause.
    const partial = await run(pad(speech, 16000, 32000), { flushAt: 16000 + speech.length * 0.6 });
    assert.strictEqual(partial.length, 1, 'flush mid-sentence delivers the partial sentence');
    console.log(`partial on flush: "${await transcribe(dir, partial[0])}"`);

    assert.strictEqual((await run(new Float32Array(16000 * 3))).length, 0, 'silence -> no sentences');

    // Streaming (Speechmatics): onAudio gets exactly the sentence's audio, silence left out, all of it
    // before onSpeaking(false) (which is when the app closes the utterance).
    const events = [];
    const streamer = createSegmenter(dir, {
      onAudio: (a) => events.push(['audio', a.length]),
      onSpeaking: (on) => events.push(['speaking', on]),
      onSegment: (a) => events.push(['segment', a.length]),
    });
    const padded = pad(speech, 16000 * 3, 16000 * 3);
    for (let i = 0; i < padded.length; i += 1600) await streamer.push(padded.subarray(i, i + 1600)); // 100 ms, as the app reads
    const streamedLen = events.filter(([k]) => k === 'audio').reduce((n, [, len]) => n + len, 0);
    const segLen = events.find(([k]) => k === 'segment')[1];
    const lastAudio = events.findLastIndex(([k]) => k === 'audio');
    const stopped = events.findIndex(([k, v]) => k === 'speaking' && v === false);
    console.log(`streamed ${(streamedLen / 16000).toFixed(2)} s of ${(padded.length / 16000).toFixed(2)} s`);
    assert.strictEqual(streamedLen, segLen, 'the streamed audio is the sentence, lead-in and tail included');
    assert.ok(streamedLen < padded.length - 16000 * 4, 'the silence around it is not streamed');
    assert.ok(lastAudio < stopped, 'all audio is handed over before speaking ends');
    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
