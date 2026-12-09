// The pill and the chat panel under it, at 150% display scaling (run with --force-device-scale-factor=1.5): moving
// the pill must never change its size (at fractional scaling, setPosition used to grow it ~1 px per move); only the
// logo drags it, the background does nothing; it can go to the bottom of the screen, where the chat opens above it;
// double-clicking the logo puts it back at the top.
const { app, BrowserWindow, screen } = require('electron');
const assert = require('assert');
const path = require('path');

require('./fake-native');
app.setPath('userData', path.join(app.getPath('temp'), `doer-test-${process.pid}`)); // don't touch real settings
require('../main');

const byPage = (name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error('FAIL timeout'); app.exit(1); }, 60000);

app.whenReady().then(async () => {
  try {
    while (!['chat.html', 'dashboard.html', 'control.html'].every((n) => byPage(n) && !byPage(n).webContents.isLoading())) await sleep(100);
    const dash = byPage('dashboard.html'), chat = byPage('chat.html'), control = byPage('control.html');
    const state = () => dash.webContents.executeJavaScript('doer.getState()');
    const inControl = (code) => control.webContents.executeJavaScript(code);
    await dash.webContents.executeJavaScript('doer.patch({ isAmbientEnabled: true })'); // the pill and chat show outside sessions
    while (!control.isVisible() || !chat.isVisible()) await sleep(50);
    console.log(`scale ${screen.getPrimaryDisplay().scaleFactor}`);
    // x, y: where the mouse is, relative to where the pill was when the gesture started (as a real mouse: the screen
    // position is what the drag code uses, and the pill moves under it).
    let origin = null;
    const mouse = async (type, x, y, clickCount = 1) => {
      if (type === 'mouseDown') origin = control.getBounds();
      const b = control.getBounds(), gx = origin.x + x, gy = origin.y + y;
      control.webContents.sendInputEvent({ type, x: gx - b.x, y: gy - b.y, globalX: gx, globalY: gy, button: 'left', clickCount });
      await sleep(60);
    };

    // 1. Many small moves (what a drag sends) don't change the size of the pill or the chat.
    const start = control.getBounds();
    await inControl(`for (let i = 1; i <= 60; i++) doer.send('control-window-drag', { x: ${start.x} + i, y: ${start.y} + i }); 0`);
    await sleep(500);
    const moved = control.getBounds();
    console.log(`after 60 moves: pill ${start.width}x${start.height} -> ${moved.width}x${moved.height}, chat width ${chat.getBounds().width}`);
    // Never bigger than it started (the size Windows gave it can differ by a few px per scaling; the old bug added ~60).
    assert(moved.width <= start.width + 1 && moved.height <= start.height + 1, `the pill grew to ${moved.width}x${moved.height}`);
    assert(chat.getBounds().width <= 543, `the chat grew to ${chat.getBounds().width} wide`);

    // 2. Dragging the logo moves the pill, and the chat follows, centred under it.
    const before = control.getBounds();
    await mouse('mouseDown', 24, 25);
    await mouse('mouseMove', 224, 125);
    await mouse('mouseUp', 224, 125);
    await sleep(200);
    const after = control.getBounds(), c = chat.getBounds();
    console.log(`logo drag: pill moved by ${after.x - before.x},${after.y - before.y}`);
    assert(Math.abs(after.x - before.x - 200) <= 3 && Math.abs(after.y - before.y - 100) <= 3, 'dragging the logo moves the pill');
    assert(Math.abs(c.x + c.width / 2 - (after.x + after.width / 2)) <= 3 && Math.abs(c.y - (after.y + after.height + 6)) <= 3, 'the chat hangs under the pill');

    // 3. The background does nothing: no drag, no dashboard.
    const focusCount = (await state()).dashboardFocusCount;
    await mouse('mouseDown', 100, 5);
    await mouse('mouseMove', 300, 105);
    await mouse('mouseUp', 300, 105);
    await mouse('mouseDown', 100, 5);
    await mouse('mouseUp', 100, 5);
    await sleep(200);
    assert.deepStrictEqual([control.getBounds().x, control.getBounds().y], [after.x, after.y], 'the background must not drag the pill');
    assert.strictEqual((await state()).dashboardFocusCount, focusCount, 'clicking the background must not open the dashboard');

    // 4. The bottom of the screen: the pill fits on screen, and the chat opens above it.
    await inControl(`doer.send('control-window-drag', { x: ${after.x}, y: 99999 }); 0`);
    await sleep(300);
    const wa = screen.getDisplayMatching(control.getBounds()).workArea, low = control.getBounds(), above = chat.getBounds();
    console.log(`bottom: pill y ${low.y}..${low.y + low.height} (work area ends ${wa.y + wa.height}), chat y ${above.y}..${above.y + above.height}`);
    assert(low.y + low.height <= wa.y + wa.height && low.y + low.height >= wa.y + wa.height - 3, 'the pill reaches the bottom of the screen');
    assert(Math.abs(above.y + above.height + 6 - low.y) <= 3, 'near the bottom, the chat opens above the pill');

    // 5. Double-clicking the logo puts the pill back at the top centre.
    await mouse('mouseDown', 24, 25, 1);
    await mouse('mouseUp', 24, 25, 1);
    await mouse('mouseDown', 24, 25, 2);
    await mouse('mouseUp', 24, 25, 2);
    await sleep(300);
    const top = control.getBounds(), d = screen.getDisplayMatching(top);
    assert(top.y <= d.workArea.y + 30 && Math.abs(top.x + top.width / 2 - (d.bounds.x + d.bounds.width / 2)) <= 3, `double-click should reset to the top centre, got ${top.x},${top.y}`);
    assert(Math.abs(chat.getBounds().y - (top.y + top.height + 6)) <= 3, 'back at the top, the chat hangs under the pill again');

    console.log('PASS');
    app.exit(0);
  } catch (e) {
    console.error('FAIL', e);
    app.exit(1);
  }
});
