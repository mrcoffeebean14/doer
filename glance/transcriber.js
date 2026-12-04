// Local speech-to-text with Whisper (transformers.js + onnxruntime-node). No audio leaves the machine.
const path = require('path');

// base.en: ~80 MB download on first use, decent English accuracy. Swap for 'Xenova/whisper-small.en'
// (better, ~3x slower) or a non-.en model for other languages.
const MODEL = 'Xenova/whisper-base.en';

let asr = null;
function load(cacheDir) {
  asr ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = cacheDir;
    return pipeline('automatic-speech-recognition', MODEL, { dtype: 'q8' });
  })().catch((e) => { asr = null; throw e; });
  return asr;
}

// Whisper "hears" these in silence or noise.
const JUNK = /^\s*$|^[\s[(].*[\])]\s*$|^(thank you|thanks for watching|you)[.!]?$/i;

// ponytail: one transcription at a time; if Whisper falls behind real time the queue grows. Use a smaller model if so.
let queue = Promise.resolve();
function transcribe(cacheDir, audio16k) {
  const job = queue.then(async () => {
    const { text } = await (await load(cacheDir))(audio16k);
    const t = text.trim();
    return JUNK.test(t) ? '' : t;
  });
  queue = job.catch(() => {});
  return job;
}

module.exports = { load, transcribe, defaultCacheDir: (userData) => path.join(userData, 'models') };
