// Renders the app's icons from assets/logo.svg: run `node tools/render-icons.js` after changing the logo.
//   assets/icon.png             512 px: installer, Doer.exe, taskbar
//   assets/tray[-rec][@Nx].png  tray icon at 100/150/200 % display scaling; -rec has a red "recording" dot
const sharp = require('sharp');
const path = require('path');

const assets = path.join(__dirname, '..', 'assets');
const logo = path.join(assets, 'logo.svg');
const render = (size) => sharp(logo, { density: 600 }).resize(size, size).png();
const recDot = (size) => {
  const r = size * 0.22;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
    <circle cx="${size - r - 0.5}" cy="${r + 0.5}" r="${r}" fill="#ff3b3b" stroke="#0a0c18" stroke-width="${Math.max(1, size / 16)}"/></svg>`);
};

(async () => {
  await render(512).toFile(path.join(assets, 'icon.png'));
  for (const [suffix, size] of [['', 16], ['@1.5x', 24], ['@2x', 32]]) {
    await render(size).toFile(path.join(assets, `tray${suffix}.png`));
    const base = await render(size).toBuffer();
    await sharp(base).composite([{ input: recDot(size) }]).png().toFile(path.join(assets, `tray-rec${suffix}.png`));
  }
  console.log('icons written to', assets);
})();
