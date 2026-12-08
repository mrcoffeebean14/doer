// Transcription accuracy check against the real Deepgram / Speechmatics services. Uses the keys in the
// environment (DEEPGRAM_API_KEY, SPEECHMATICS_API_KEY), e.g. from the repo's .env:
//
//   node --env-file=../.env tools/stt-eval.js record [out.wav] [--raw]   read the paragraph aloud; Enter to stop
//   node --env-file=../.env tools/stt-eval.js eval <file.wav> [1,3] [options]  word error rate and speed, per
//                                                                variant (optionally only the variants listed)
//
// `record` captures exactly what a session hears (Doer's mic, speaker device and echo-cancellation settings).
// With --raw it saves the mic with no echo cancellation (out.wav) plus the speaker audio exactly as the echo
// canceller pairs it with the mic (out.them.wav), so `eval --aec` can replay the same clip with any setting.
// `eval` plays the recording in real time through each way of transcribing it, and compares the text with the
// paragraph (or --ref). It costs about 1 minute of audio per variant (6 variants), split between the accounts.
//
// eval options:
//   --aec                 run echo cancellation on a --raw clip first (as a live session does: the baseline)
//   --post-filter         ...with AEC3's residual-echo post filter        --gain-control  ...with gain control
//                         (either one implies --aec)
//   --lang <code>         en-US (default), en, en-IN…                     --quality standard|enhanced (Speechmatics)
//   --keyterms <a,b>      names / jargon hints                            --ref <file.txt>  the correct text
const fs = require('fs');
const { parseArgs } = require('util');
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
const themFile = (file) => file.replace(/\.wav$/i, '') + '.them.wav';
const join = (chunks) => { const a = new Float32Array(chunks.reduce((n, c) => n + c.length, 0)); let i = 0; for (const c of chunks) { a.set(c, i); i += c.length; } return a; };

async function record(out = 'me.wav', raw = false) {
  const native = require('../native/doer-native.node');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'doer', 'state.json'), 'utf8')); } catch {}
  console.log(`\nRead this aloud at your normal meeting pace, then press Enter (on a real call, just press Enter when done):\n\n${PARAGRAPH}\n`);
  native.startCapture({
    micId: settings.micDeviceId, outputId: settings.outputDeviceId,
    echoCancel: raw ? false : settings.micProcessing ?? true, rawAligned: raw,
  });
  const me = [], them = [];
  const take = () => { const r = native.read(); if (r.error) console.error(r.error); me.push(r.me); them.push(r.them); };
  const timer = setInterval(take, 100);
  await new Promise((r) => { process.stdin.once('data', r); setTimeout(r, raw ? 600000 : 120000); });
  clearInterval(timer);
  take();
  native.stopCapture();
  const audio = join(me);
  writeWav(out, audio);
  console.log(`saved ${out}: ${(audio.length / RATE).toFixed(1)} s${raw ? ' (raw: no echo cancellation)' : ''}`);
  levels(audio);
  if (raw) {
    const ref = join(them);
    writeWav(themFile(out), ref);
    console.log(`saved ${themFile(out)} (speaker audio, aligned to the mic)`);
    levels(ref);
  }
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
const opt = { lang: 'en-US', quality: 'standard', keyterms: [] }; // set from the command line
const streams = {
  deepgram: (o) => deepgram.createStream({ ...o, apiKey: keys.deepgram, model: 'nova-3', language: opt.lang, keyterms: opt.keyterms }),
  speechmatics: (o, maxDelay) => speechmatics.createStream({
    ...o, apiKey: keys.speechmatics, language: opt.lang, operatingPoint: opt.quality, maxDelay, keyterms: opt.keyterms,
  }),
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
    const q = new URLSearchParams({ model: 'nova-3', language: deepgram.languageCode(opt.lang), smart_format: 'true', punctuate: 'true' });
    for (const k of opt.keyterms) q.append('keyterm', k);
    const res = await fetch(`https://api.deepgram.com/v1/listen?${q}`, {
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

async function evaluate(file, only, flags) {
  let audio = readWav(file);
  const reference = flags.ref ? fs.readFileSync(flags.ref, 'utf8').replace(/\s+/g, ' ').trim() : PARAGRAPH;
  console.log(`${file}: ${(audio.length / RATE).toFixed(1)} s, language ${opt.lang}, Speechmatics ${opt.quality}${opt.keyterms.length ? `, keyterms ${opt.keyterms.join(', ')}` : ''}`);
  levels(audio);
  if (flags.aec || flags['post-filter'] || flags['gain-control']) {
    if (!fs.existsSync(themFile(file))) { console.error(`--aec needs ${themFile(file)} (record with --raw)`); process.exit(1); }
    const native = require('../native/doer-native.node');
    audio = native.processAec(audio, readWav(themFile(file)), { postFilter: !!flags['post-filter'], gainControl: !!flags['gain-control'] });
    console.log(`echo cancellation: post filter ${flags['post-filter'] ? 'on' : 'off'}, gain control ${flags['gain-control'] ? 'on' : 'off'}`);
    levels(audio);
  } else if (fs.existsSync(themFile(file))) {
    console.warn('note: a --raw clip without --aec is scored with no echo cancellation; add --aec for what a session hears');
  }
  await vad.loadVad(MODELS_DIR);
  const rows = [];
  for (const [name, run] of VARIANTS.filter((_, i) => !only || only.split(',').includes(String(i + 1)))) {
    const r = await measure(audio, run);
    const text = r.lines.join(' ');
    rows.push({ name, wer: wer(reference, text), ...r, text });
    console.log(`\n${name}\n  WER ${(wer(reference, text) * 100).toFixed(1)}%  first words ${r.firstPartial ?? '-'} ms (partial) / ${r.firstLine ?? '-'} ms (line)  last words ${r.tail} ms after the audio ended  lines ${r.lines.length}\n  ${text}`);
  }
  console.log('\nSummary (lower WER is better):');
  for (const r of rows) console.log(`  ${(r.wer * 100).toFixed(1).padStart(5)}%  ${r.name}`);
  process.exit(0);
}

const { values: flags, positionals: [cmd, arg, only] } = parseArgs({
  allowPositionals: true,
  options: {
    raw: { type: 'boolean' }, aec: { type: 'boolean' }, 'post-filter': { type: 'boolean' }, 'gain-control': { type: 'boolean' },
    lang: { type: 'string' }, quality: { type: 'string' }, keyterms: { type: 'string' }, ref: { type: 'string' },
  },
});
if (flags.lang) opt.lang = flags.lang;
if (flags.quality) opt.quality = flags.quality === 'enhanced' || flags.quality === 'high' ? 'enhanced' : 'standard';
if (flags.keyterms) opt.keyterms = flags.keyterms.split(',').map((k) => k.trim()).filter(Boolean);
if (cmd === 'record') record(arg, flags.raw);
else if (cmd === 'eval' && arg) evaluate(arg, only, flags);
else { console.log('usage: stt-eval.js record [out.wav] [--raw] | eval <file.wav> [1,3] [options] (see the top of this file)'); process.exit(1); }
