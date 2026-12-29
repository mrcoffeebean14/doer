// electron-builder's afterPack: puts Microsoft's C++ runtime next to onnxruntime (speech detection), which needs it.
// Many PCs don't have it, and there Doer didn't get a transcript, or didn't start. Copied from this PC's own Windows
// folder; next to the DLL that needs them is where Windows looks first. A missing file fails the build.
const fs = require('fs');
const path = require('path');

const FILES = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_atomic_wait.dll'];

module.exports = ({ appOutDir }) => {
  const to = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64');
  for (const f of FILES) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', f), path.join(to, f));
};
