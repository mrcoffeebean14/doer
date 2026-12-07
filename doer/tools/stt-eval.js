// Transcription accuracy check against the real Deepgram / Speechmatics services. Uses the keys in the
// environment (DEEPGRAM_API_KEY, SPEECHMATICS_API_KEY), e.g. from the repo's .env:
//
//   node --env-file=../.env tools/stt-eval.js record [out.wav]   read the paragraph aloud; Enter to stop
//   node --env-file=../.env tools/stt-eval.js eval <file.wav> [1,3]  word error rate and speed, per variant
//                                                                (optionally only the variants listed)
//
// `record` captures exactly what a session hears (Doer's mic and echo-cancellation settings, native capture).
// `eval` plays the recording in real time through each way of transcribing it, and compares the text with the
// paragraph. It costs about 1 minute of audio per variant (6 variants), split between the two accounts.
const fs = require('fs');
const path = require('path');
const deepgram = require('../deepgram');
const speechmatics = require('../speechmatics');
const vad = require('../vad');

const PARAGRAPH = `Thanks for joining the call today. I would like to walk through the project timeline before we talk
about the budget. Last quarter we moved the database to Postgres, and our slowest queries became much faster. The next
step is to move the login service to the new cluster, which should take about three weeks. Can you explain how a hash
map handles collisions, and when you would choose a binary search tree instead? Finally, let's set up a follow up
meeting on Thursday afternoon to review the results with the whole team.`.replace(/\s+/g, ' ');

const RATE = 16000;
const MODELS_DIR = path.join(process.env.APPDATA ?? '.', 'doer', 'models');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- wav
function writeWav(file, samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}
function readWav(file) { // 16 kHz mono 16-bit, as written above (and test/speech.wav)
  const b = fs.readFileSync(file);
  const pcm = b.subarray(b.indexOf('data') + 8);
  return Float32Array.from({ length: pcm.length >> 1 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
}
const dbfs = (x) => (20 * Math.log10(Math.max(x, 1e-9))).toFixed(1);

// ---------------------------------------------------------------- record
async function record(out = 'me.wav') {
  const native = require('../native/doer-native.node');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'doer', 'state.json'), 'utf8')); } catch {}
  const mic = settings.micDeviceId && settings.micDeviceId !== 'default' ? settings.micDeviceId : null;
  console.log(`\nRead this aloud at your normal meeting pace, then press Enter:\n\n${PARAGRAPH}\n`);
  native.startCapture({ micId: mic, echoCancel: settings.micProcessing ?? true });
  const chunks = [];
  const timer = setInterval(() => { const { me, error } = native.read(); if (error) console.error(error); if (me.length) chunks.push(me); }, 100);
  await new Promise((r) => { process.stdin.once('data', r); setTimeout(r, 120000); });
  clearInterval(timer);
  chunks.push(native.read().me);
  native.stopCapture();
  const audio = Float32Array.from(chunks.flatMap((c) => [...c]));
  writeWav(out, audio);
  console.log(`saved ${out}: ${(audio.length / RATE).toFixed(1)} s`);
  levels(audio);
  process.exit(0);
}

// Speech level: a quiet mic (speech under about -30 dBFS) is a likely cause of missed words.
function levels(audio) {
  const frame = 512, rms = [];
  for (let i = 0; i + frame <= audio.length; i += frame) {
    let s = 0;
    for (let j = i; j < i + frame; j++) s += audio[j] ** 2;
    rms.push(Math.sqrt(s / frame));
  }
  rms.sort((a, b) => a - b);
  const peak = audio.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  console.log(`levels: speech (loudest 30% of frames) ~${dbfs(rms[Math.floor(rms.length * 0.85)])} dBFS, background ~${dbfs(rms[Math.floor(rms.length * 0.1)])} dBFS, peak ${dbfs(peak)} dBFS`);
}

// ---------------------------------------------------------------- scoring
const words = (t) => t.toLowerCase().replace(/hash\s+map/g, 'hashmap').replace(/follow-up/g, 'follow up')
  .replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean);
function wer(ref, hyp) {
  const r = words(ref), h = words(hyp);
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[h.length] / r.length;
}

// ---------------------------------------------------------------- variants
const keys = { deepgram: process.env.DEEPGRAM_API_KEY, speechmatics: process.env.SPEECHMATICS_API_KEY };
const streams = {
  deepgram: (o) => deepgram.createStream({ ...o, apiKey: keys.deepgram, model: 'nova-3', language: 'en-US' }),
  speechmatics: (o, maxDelay) => speechmatics.createStream({ ...o, apiKey: keys.speechmatics, language: 'en-US', operatingPoint: 'enhanced', maxDelay }),
};

// Plays the audio in real time (100 ms chunks, as the app reads it) through `run`, timing what comes back.
async function measure(audio, run) {
  const t0 = Date.now(), lines = [];
  let firstPartial = null, firstLine = null;
  const out = {
    line: (t) => { firstLine ??= Date.now() - t0; lines.push(t); },
    partial: (t) => { if (t) firstPartial ??= Date.now() - t0; },
  };
  const { push, end } = await run(out);
  for (let i = 0; i < audio.length; i += 1600) { await push(audio.subarray(i, i + 1600)); await sleep(100); }
  const audioEnd = Date.now();
  await end();
  return { lines, firstPartial, firstLine, tail: Date.now() - audioEnd };
}

// The app's way: only speech is sent (VAD), and each utterance is closed when the speaker stops.
const gated = (provider, maxDelay) => async (out) => {
  const s = streams[provider]({ onTranscript: out.line, onPartial: out.partial, onError: (e) => out.line(`[ERROR ${e.message}]`) }, maxDelay);
  const seg = vad.createSegmenter(MODELS_DIR, { onAudio: (a) => s.push(a), onSpeaking: (on) => { if (!on) s.flush(); } });
  return { push: (c) => seg.push(c), end: async () => { await seg.flush(); await s.flush(); await s.close(); } };
};
// Everything is sent, silence included; the service decides where sentences end.
const continuous = (provider, maxDelay) => async (out) => {
  const s = streams[provider]({ onTranscript: out.line, onPartial: out.partial, onError: (e) => out.line(`[ERROR ${e.message}]`) }, maxDelay);
  return { push: (c) => s.push(c), end: async () => { await s.flush(); await s.close(); } };
};
// Cluely's way: each finished utterance sent whole to a non-streaming transcriber (Deepgram pre-recorded).
const batch = () => async (out) => {
  const jobs = [];
  const transcribe = async (audio) => {
    const tmp = path.join(require('os').tmpdir(), `doer-eval-${process.pid}-${jobs.length}.wav`);
    writeWav(tmp, audio);
    const res = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&language=en-US&smart_format=true&punctuate=true', {
      method: 'POST', headers: { Authorization: `Token ${keys.deepgram}`, 'Content-Type': 'audio/wav' }, body: fs.readFileSync(tmp),
    });
    fs.rmSync(tmp, { force: true });
    const j = await res.json();
    const t = j.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    out.line(t ?? `[ERROR HTTP ${res.status} ${j.err_msg ?? ''}]`);
  };
  const seg = vad.createSegmenter(MODELS_DIR, { onSegment: (a) => jobs.push(transcribe(a)) });
  return { push: (c) => seg.push(c), end: async () => { await seg.flush(); await Promise.all(jobs); } };
};

const VARIANTS = [
  ['1. Deepgram, speech only (current)', gated('deepgram')],
  ['2. Speechmatics, speech only (current)', gated('speechmatics', 1.5)],
  ['3. Deepgram, continuous', continuous('deepgram')],
  ['4. Speechmatics, continuous, max_delay 1.5', continuous('speechmatics', 1.5)],
  ['5. Speechmatics, continuous, max_delay 3', continuous('speechmatics', 3)],
  ['6. Deepgram, whole utterances (Cluely-style)', batch()],
];

async function evaluate(file, only) {
  const audio = readWav(file);
  console.log(`${file}: ${(audio.length / RATE).toFixed(1)} s`);
  levels(audio);
  await vad.loadVad(MODELS_DIR);
  const rows = [];
  for (const [name, run] of VARIANTS.filter((_, i) => !only || only.split(',').includes(String(i + 1)))) {
    const r = await measure(audio, run);
    const text = r.lines.join(' ');
    rows.push({ name, wer: wer(PARAGRAPH, text), ...r, text });
    console.log(`\n${name}\n  WER ${(wer(PARAGRAPH, text) * 100).toFixed(1)}%  first words ${r.firstPartial ?? '-'} ms (partial) / ${r.firstLine ?? '-'} ms (line)  last words ${r.tail} ms after the audio ended  lines ${r.lines.length}\n  ${text}`);
  }
  console.log('\nSummary (lower WER is better):');
  for (const r of rows) console.log(`  ${(r.wer * 100).toFixed(1).padStart(5)}%  ${r.name}`);
  process.exit(0);
}

const [cmd, arg, only] = process.argv.slice(2);
if (cmd === 'record') record(arg);
else if (cmd === 'eval' && arg) evaluate(arg, only);
else { console.log('usage: stt-eval.js record [out.wav] | eval <file.wav>'); process.exit(1); }
