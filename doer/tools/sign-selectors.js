// Signs a selectors.json for chat-bridge.js's selector updates (fixed page selectors without an app release).
//
//   node tools/sign-selectors.js <selectors.json>     writes <selectors.json>.sig next to it, as selectors.sig
//
// The Ed25519 private key comes from SELECTORS_SIGNING_KEY (PEM) or ~/.doer/selectors.key, never from the repo.
// Publish both files on the GitHub prerelease tagged "selectors":
//   gh release upload selectors selectors.json selectors.sig --clobber
// (first time: gh release create selectors --prerelease --title "Selector updates" --notes "")
// Format: { "providers": { "chatgpt": { "input", "send", "reply", "busy" }, "claude": { ... } } }; fields left out
// keep the built-in value.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const file = process.argv[2];
if (!file) { console.log('usage: node tools/sign-selectors.js <selectors.json>'); process.exit(1); }
const data = fs.readFileSync(file);
const json = JSON.parse(data); // fail early on broken JSON
for (const [name, sel] of Object.entries(json.providers ?? {})) {
  for (const [k, v] of Object.entries(sel)) if (!['input', 'send', 'reply', 'busy'].includes(k) || typeof v !== 'string') throw new Error(`${name}.${k}: unknown field or not a string`);
}
const pem = process.env.SELECTORS_SIGNING_KEY ?? fs.readFileSync(path.join(os.homedir(), '.doer', 'selectors.key'), 'utf8');
const sig = crypto.sign(null, data, crypto.createPrivateKey(pem)).toString('base64');
const out = path.join(path.dirname(file), 'selectors.sig');
fs.writeFileSync(out, sig);
console.log(`signed ${file} -> ${out}`);
