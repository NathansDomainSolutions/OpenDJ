// Renders every beat effect (fx.js) offline and checks each one changes the sound, stays
// finite, and that switching it off brings the dry signal back. Headless: no window.
//   npx electron test/beat-fx/entry.cjs
'use strict';
const { app, BrowserWindow } = require('electron');
require('../ws9.cjs'); // windows open on workspace 9, never the desktop in use
const path = require('node:path');
app.commandLine.appendSwitch('disable-audio-output');
app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  win.webContents.on('console-message', (e) => {
    const msg = e.message;
    if (!msg.startsWith('BEATFX ')) return console.log(msg);
    const results = JSON.parse(msg.slice(7));
    for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}: ${r.detail}`);
    app.exit(results.every((r) => r.ok) ? 0 : 1);
  });
  setTimeout(() => { console.error('beat-fx test timed out'); app.exit(1); }, 90000);
  win.loadFile(path.join(__dirname, 'page.html'));
});
