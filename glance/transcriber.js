// Local speech-to-text with Whisper (transformers.js + onnxruntime-node). No audio leaves the machine.
const path = require('path');

// English uses the English-only models (more accurate for English); other languages the multilingual ones.
// standard ≈ 80 MB download, high ≈ 250 MB and ~3x slower but noticeably more accurate. Downloaded once.
const MODELS = {
  standard: { en: 'Xenova/whisper-base.en', multi: 'Xenova/whisper-base' },
  high: { en: 'Xenova/whisper-small.en', multi: 'Xenova/whisper-small' },
};

const pipes = {};
function load(cacheDir, lang = 'en-US', quality = 'standard') {
  const name = (MODELS[quality] ?? MODELS.standard)[lang.startsWith('en') ? 'en' : 'multi'];
  pipes[name] ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = cacheDir;
    return pipeline('automatic-speech-recognition', name, { dtype: 'q8' });
  })().catch((e) => { delete pipes[name]; throw e; });
  return pipes[name];
}

// Whisper "hears" these in silence or noise.
const JUNK = /^\s*$|^[\s[(].*[\])]\s*$|^(thank you|thanks for watching|you)[.!]?$/i;

// ponytail: one transcription at a time; if Whisper falls behind real time the queue grows. Use quality 'standard' if so.
let queue = Promise.resolve();
function transcribe(cacheDir, audio16k, lang = 'en-US', quality = 'standard') {
  const job = queue.then(async () => {
    const asr = await load(cacheDir, lang, quality);
    let code = lang.split('-')[0];
    if (code === 'yue') code = 'zh';
    const { text } = await asr(audio16k, lang.startsWith('en') ? {} : { language: code, task: 'transcribe' });
    const t = text.trim();
    return JUNK.test(t) ? '' : t;
  });
  queue = job.catch(() => {});
  return job;
}

module.exports = { load, transcribe, defaultCacheDir: (userData) => path.join(userData, 'models') };
