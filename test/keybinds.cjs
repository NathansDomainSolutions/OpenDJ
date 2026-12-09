// Bindable keys: nothing bound out of the box, the editor binds / cancels / moves / clears, bound keys
// act (hold actions release on keyup), text boxes are left alone, and bindings survive a reload.
//   npm run test:keys
const { app } = require('electron');
require('./ws9.cjs'); // windows open on workspace 9, never the desktop in use
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert');
const root = path.resolve(__dirname, '..');
const { TRACKS, clickWav } = require(path.join(root, 'test/sync-harness/wav.cjs'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oscardj-keys-'));
app.setPath('userData', tmp);
app.commandLine.appendSwitch('disable-audio-output');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
for (const f of ['disable-renderer-backgrounding', 'disable-background-timer-throttling', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(f);
const wav = path.join(tmp, 'a.wav'); fs.writeFileSync(wav, clickWav(TRACKS[0], 60));
fs.writeFileSync(path.join(tmp, 'library.json'), JSON.stringify({ version: 1, tracks: [{ id: 't1', file: wav, title: 'One', artist: 'X', duration: 60, bpm: 128, beatOffset: 0, downbeat: 0, beatsPerBar: 4, gridSource: 'user', gridVersion: 99, key: 0, keyVersion: 99, source: { kind: 'local' } }] }));
let reloaded = false;
app.on('browser-window-created', (_e, win) => {
  win.webContents.setBackgroundThrottling(false);
  win.webContents.on('did-finish-load', async () => {
    const js = (c) => win.webContents.executeJavaScript(c);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const key = (type, code, extra = '', target = 'document.body') => js(`${target}.dispatchEvent(new KeyboardEvent('${type}', { code: '${code}', key: 'x', bubbles: true, cancelable: true ${extra} })); void 0`);
    try {
      for (let i = 0; i < 100 && !(await js(`!!document.querySelector('tr[data-id="t1"]') && !!window.cdjDebug?.keys`)); i++) await sleep(100);
      if (reloaded) {
        assert.deepEqual(await js('window.cdjDebug.keys.get()'), { pauseAll: 'Space', 'A.play': 'Shift+KeyX', 'A.nudgeBack': 'KeyQ' }, 'bindings survive a restart');
        console.log('PASS bindings survive a reload');
        // Space: pauses whatever plays at once, and the next press starts it again.
        await js(`document.querySelector('tr[data-id="t1"] [data-load="A"]').click()`);
        for (let i = 0; i < 100 && !(await js(`!!window.cdjDebug.mixer.decks.A.buffer && !document.querySelector('#deckA.loading')`)); i++) await sleep(50);
        await js(`document.querySelector('#deckA .play').focus(); document.querySelector('#deckA .play').click()`);
        await sleep(200);
        assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), true);
        await key('keydown', 'Space', '', 'document.activeElement'); await key('keyup', 'Space', '', 'document.activeElement');
        await sleep(100);
        assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), false, 'Space pauses (and the focused Play button is not pressed as well)');
        await key('keydown', 'Space'); await key('keyup', 'Space');
        await sleep(200);
        assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), true, 'Space again resumes');
        console.log('PASS Space pauses and resumes');
        app.exit(0); return;
      }
      assert.deepEqual(await js('window.cdjDebug.keys.get()'), { pauseAll: 'Space' }, 'only Space is bound out of the box');
      await js(`document.querySelector('tr[data-id="t1"] [data-load="A"]').click()`);
      for (let i = 0; i < 100 && !(await js(`!!window.cdjDebug.mixer.decks.A.buffer && !document.querySelector('#deckA.loading')`)); i++) await sleep(50);
      for (const c of ['KeyX', 'KeyZ', 'Comma']) { await key('keydown', c); await key('keyup', c); }
      await sleep(200);
      assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), false, 'old default keys do nothing');
      console.log('PASS nothing bound; old keys do nothing');
      // Bind through the editor: open it, Deck A tab, click Play's box, press Shift+X.
      await js(`document.querySelector('#helpBtn').click()`);
      assert.equal(await js(`document.querySelector('#helpDialog').open`), true);
      await js(`document.querySelector('#kbTabs [data-group="A"]').click()`);
      await js(`document.querySelector('.kb-key[data-id="A.play"]').click()`);
      assert.equal(await js(`document.querySelector('.kb-key[data-id="A.play"]').textContent`), 'Press a key…');
      await key('keydown', 'ShiftLeft', ', shiftKey: true', "document.querySelector('#helpDialog')");
      await key('keydown', 'KeyX', ', shiftKey: true', "document.querySelector('#helpDialog')");
      assert.equal(await js(`document.querySelector('.kb-key[data-id="A.play"]').textContent`), 'Shift + X');
      // Esc while listening cancels and keeps the dialog open.
      await js(`document.querySelector('.kb-key[data-id="A.cue"]').click()`);
      await key('keydown', 'Escape', '', "document.querySelector('#helpDialog')");
      assert.equal(await js(`document.querySelector('#helpDialog').open`), true, 'Esc cancels listening, not the dialog');
      assert.equal(await js(`document.querySelector('.kb-key[data-id="A.cue"]').textContent`), 'Not set');
      // Moving a key: bind Shift+X to Sync too; Play loses it.
      await js(`document.querySelector('.kb-key[data-id="A.sync"]').click()`);
      await key('keydown', 'KeyX', ', shiftKey: true', "document.querySelector('#helpDialog')");
      assert.equal(await js(`document.querySelector('.kb-key[data-id="A.play"]').textContent`), 'Not set', 'a key does one thing');
      await js(`document.querySelector('.kb-clear[data-clear="A.sync"]').click()`);
      await js(`document.querySelector('.kb-key[data-id="A.play"]').click()`);
      await key('keydown', 'KeyX', ', shiftKey: true', "document.querySelector('#helpDialog')");
      console.log('PASS editor binds, cancels, moves and clears');
      // While the dialog is open, keys don't play.
      await key('keydown', 'KeyX', ', shiftKey: true'); await key('keyup', 'KeyX');
      assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), false, 'no shortcuts while the editor is open');
      await js(`document.querySelector('#helpDialog').close()`);
      await key('keydown', 'KeyX'); await key('keyup', 'KeyX');
      assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), false, 'X alone is not Shift+X');
      await key('keydown', 'KeyX', ', shiftKey: true'); await key('keyup', 'KeyX', ', shiftKey: true');
      await sleep(400);
      assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), true, 'Shift+X plays deck A');
      console.log('PASS a bound key plays the deck');
      // A hold action: nudge while held, released on keyup.
      await js(`window.cdjDebug.keys.set('A.nudgeBack', 'KeyQ')`);
      await key('keydown', 'KeyQ');
      assert.equal(await js('window.cdjDebug.mixer.decks.A.bendFactor'), 0.96);
      await key('keyup', 'KeyQ');
      assert.equal(await js('window.cdjDebug.mixer.decks.A.bendFactor'), 1, 'keyup releases the nudge');
      console.log('PASS hold actions release on keyup');
      // Typing in the library search doesn't trigger keys.
      await js(`document.querySelector('#libFilter').focus()`);
      await key('keydown', 'KeyX', ', shiftKey: true', "document.querySelector('#libFilter')");
      assert.equal(await js('window.cdjDebug.mixer.decks.A.playing'), true, 'typing is not a shortcut');
      console.log('PASS typing in a text box is ignored');
      reloaded = true;
      win.webContents.reload();
    } catch (err) { console.error('FAIL', err.message); app.exit(1); }
  });
});
setTimeout(() => { console.error('FAIL timeout'); app.exit(1); }, 90000);
require(path.join(root, 'src/main.js'));
