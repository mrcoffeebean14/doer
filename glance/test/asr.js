// npm run test:asr: transcribes test/speech.wav (Windows TTS, 16 kHz mono 16-bit) inside Electron.
const { app } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { transcribe, defaultCacheDir } = require('../transcriber');

app.whenReady().then(async () => {
  try {
    const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
    const pcm = wav.subarray(wav.indexOf('data') + 8);
    const audio = new Float32Array(pcm.length / 2);
    for (let i = 0; i < audio.length; i++) audio[i] = pcm.readInt16LE(i * 2) / 32768;

    const t0 = Date.now();
    const text = await transcribe(defaultCacheDir(app.getPath('userData')), audio);
    console.log(`"${text}" (${Date.now() - t0} ms incl. model load)`);
    assert.match(text.toLowerCase(), /hash ?map/);

    assert.strictEqual(await transcribe(defaultCacheDir(app.getPath('userData')), new Float32Array(16000)), '', 'silence -> empty');
    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
