// Stand-in for the native module in app tests: the "mic" loops speech.wav in real time, the speakers are
// silent. Requiring this file installs it in place of native/doer-native.node.
const fs = require('fs');
const path = require('path');

const wav = fs.readFileSync(path.join(__dirname, 'speech.wav'));
const pcm = wav.subarray(wav.indexOf('data') + 8);
const loop = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768);
let pos = null, last = 0;
const fakeNative = {
  listInputDevices: () => [{ id: 'fake', name: 'speech.wav', isDefault: true }],
  listOutputDevices: () => [{ id: 'fake-out', name: 'Fake speakers', isDefault: true }],
  startOptions: null,
  startCapture: (o) => { fakeNative.startOptions = o; pos = 0; last = Date.now(); },
  stopCapture: () => { pos = null; },
  read: () => {
    if (pos === null) return { me: new Float32Array(0), them: new Float32Array(0) };
    const n = Math.round((Date.now() - last) * 16); last = Date.now();
    const me = Float32Array.from({ length: n }, (_, i) => loop[(pos + i) % loop.length]); pos += n;
    return { me, them: new Float32Array(n) };
  },
  activeMeetingApps: () => [],
  isHiddenFromCapture: () => true,
};
const nativePath = require.resolve('../native/doer-native.node');
require.cache[nativePath] = { id: nativePath, filename: nativePath, loaded: true, exports: fakeNative };
module.exports = fakeNative;
