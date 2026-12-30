// Speech detection with Silero VAD: decides which audio is speech (only that is sent to Speechmatics) and where
// a sentence ends. Same model family and the same
// settings as the original app (speech ≥ 0.3, silence < 0.25, 800 ms lead-in, 1.4 s pause ends a sentence,
// sentences shorter than 400 ms are ignored). Runs in the main process on 32 ms frames at 16 kHz.
const path = require('path');

const FRAME = 512;
const FRAME_MS = FRAME / 16;
const POSITIVE = 0.3, NEGATIVE = 0.25;
const PRE_PAD = Math.round(800 / FRAME_MS);
const REDEMPTION = Math.round(1400 / FRAME_MS);
const MIN_SPEECH = Math.round(400 / FRAME_MS);
// Speech starts only after this many speech frames (~128 ms): a click or cough scoring one frame used to
// stream the 800 ms lead-in + 1.4 s tail (~2.2 s of noise) to the cloud and close an "utterance".
const CONFIRM_FRAMES = 4;
// Without onAudio, a sentence is cut after 28 s of nonstop speech, to keep onSegment's audio bounded. When
// streaming (onAudio) it isn't: a forced cut there splits a word in half and the recogniser garbles it.
const MAX_FRAMES = Math.round(28000 / FRAME_MS);

// The model comes with Doer (2 MB, assets/models, MIT licence): it used to be downloaded at the first session, so
// without a connection to huggingface.co there was no transcript at all. cacheDir: where a download would go.
const BUNDLED = path.join(__dirname, 'assets', 'models').replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
let model = null;
function loadVad(cacheDir) {
  model ??= (async () => {
    const { AutoModel, Tensor, env, LogLevel } = await import('@huggingface/transformers');
    env.cacheDir = cacheDir;
    env.localModelPath = BUNDLED;
    env.logLevel = LogLevel.ERROR; // Silero isn't a built-in model type; skip the "Unknown model class" warning
    const m = await AutoModel.from_pretrained('onnx-community/silero-vad', { config: { model_type: 'custom' }, dtype: 'fp32' });
    return { m, Tensor };
  })().catch((e) => { model = null; throw e; });
  return model;
}

// One per audio source (each keeps its own model state). onSegment(Float32Array) gets each finished sentence.
// onAudio(Float32Array), optional, gets the speech as it happens (lead-in included, silence left out), for
// streaming recognisers; a sentence's audio has all been handed over before its onSpeaking(false).
function createSegmenter(cacheDir, { onSegment = () => {}, onSpeaking = () => {}, onAudio = null }) {
  let carry = new Float32Array(0), frames = [], speaking = false, speech = 0, redemption = 0, state = null;
  let chain = Promise.resolve();
  let streamed = 0, outgoing = []; // frames of the current sentence already given to onAudio / waiting to be

  const sendAudio = () => {
    if (!outgoing.length) return;
    const out = new Float32Array(outgoing.length * FRAME);
    outgoing.forEach((f, i) => out.set(f, i * FRAME));
    outgoing = [];
    onAudio(out);
  };

  const end = () => {
    if (onAudio && speaking) {
      while (streamed < frames.length) outgoing.push(frames[streamed++]); // the sentence's last frames
      sendAudio();
    }
    if (speaking && speech >= MIN_SPEECH) {
      const out = new Float32Array(frames.length * FRAME);
      frames.forEach((f, i) => out.set(f, i * FRAME));
      onSegment(out);
    }
    if (speaking) onSpeaking(false);
    frames = []; speaking = false; speech = 0; redemption = 0; streamed = 0;
  };

  async function step(chunk) {
    const { m, Tensor } = await loadVad(cacheDir);
    state ??= new Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
    const sr = new Tensor('int64', [16000n], []);
    const all = new Float32Array(carry.length + chunk.length);
    all.set(carry);
    all.set(chunk, carry.length);
    let i = 0;
    for (; i + FRAME <= all.length; i += FRAME) {
      const frame = all.slice(i, i + FRAME);
      const { output, stateN } = await m({ input: new Tensor('float32', frame, [1, FRAME]), sr, state });
      state = stateN;
      const p = output.data[0];
      frames.push(frame);
      if (p >= POSITIVE) {
        speech++;
        redemption = 0;
        if (!speaking && speech >= CONFIRM_FRAMES) { speaking = true; onSpeaking(true); }
      } else if (!speaking) {
        if (p < NEGATIVE) speech = 0; // a blip that ended before it was confirmed
      } else if (p < NEGATIVE && ++redemption >= REDEMPTION) end();
      if (onAudio && speaking) while (streamed < frames.length) outgoing.push(frames[streamed++]);
      // Lead-in + the candidate speech frames. `while`: after a blip resets `speech`, trim all the way back.
      while (!speaking && frames.length > PRE_PAD + speech) frames.shift();
      if (speaking && frames.length >= MAX_FRAMES) {
        if (onAudio) { frames.splice(0, streamed); streamed = 0; } // already streamed: just let go of it
        else end();
      }
    }
    carry = all.slice(i);
    if (onAudio) sendAudio();
  }

  return {
    push: (chunk) => (chain = chain.then(() => step(chunk)).catch((e) => console.error('VAD:', e))),
    // Ends the sentence in progress right now (used when a question is asked). Resolves once it is handed off.
    flush: () => (chain = chain.then(end)),
  };
}

module.exports = { loadVad, createSegmenter, FRAME, PRE_PAD, CONFIRM_FRAMES };
