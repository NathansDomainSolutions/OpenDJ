// The pro features in the real app, with a disposable library (never the user's), headless:
// headphone routing and CUE, beat jump, loops by hand, slip, reverse, brake, 8 hot cues, effects
// and colour FX, recording to a real WAV, playlists, smart playlists, search, preview, history
// and the set review, and putting the decks back after the page crashes.
// Run: electron --ozone-platform=headless --background test/pro-ui.cjs
const { app, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TRACKS, clickWav } = require('./sync-harness/wav.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oscardj-pro-ui-'));
const recDir = path.join(tmp, 'recordings');
app.setPath('userData', tmp);
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless');
app.commandLine.appendSwitch('disable-audio-output');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
fs.writeFileSync(path.join(tmp, 'prefs.json'), JSON.stringify({ recFolder: recDir })); // recordings stay in the throwaway folder

const tracks = [['a', TRACKS[0], 'House'], ['b', TRACKS[5], 'House'], ['c', TRACKS[4], 'Drum & Bass']].map(([id, t, genre]) => {
  const file = path.join(tmp, `${id}.wav`);
  fs.writeFileSync(file, clickWav(t, 60));
  return { id, file, title: `Track ${id}`, artist: 'Test', genre, duration: 60, bpm: t.bpm, beatOffset: t.beatOffset, beatsPerBar: 4, downbeat: t.beatOffset,
    gridSource: 'user', key: 21, keyVersion: 4, chroma: [1, 0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0], tuning: 0, source: { kind: 'local' } };
});
fs.writeFileSync(path.join(tmp, 'library.json'), JSON.stringify({ version: 1, tracks }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => handle(channel, async (...args) => {
  if (channel === 'ytdlp:status') return { installed: false };
  if (channel === 'stems:status') return { available: false, ready: false };
  if (channel === 'stems:setup') return { runtime: false, model: false };
  return fn(...args);
});
const watchdog = setTimeout(() => { console.error('pro UI test timed out'); app.exit(1); }, 120000);
const report = [];
const ok = (what) => (report.push(what), console.log(`PASS ${what}`));

let loads = 0;
app.on('browser-window-created', (_e, win) => {
  win.webContents.setBackgroundThrottling(false);
  const errors = [];
  win.webContents.on('console-message', (e) => e.level === 'error' && errors.push(e.message));
  win.webContents.on('did-finish-load', async () => {
    loads++;
    const js = (code) => win.webContents.executeJavaScript(code);
    const wait = async (code, ms = 8000) => {
      for (let i = 0; i < ms / 50; i++) { if (await js(code)) return; await sleep(50); }
      throw new Error(`Timed out: ${code}`);
    };
    const D = (n) => `window.cdjDebug.mixer.decks.${n}`;
    const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
    const press = (sel, type) => js(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: true, button: 0, pointerId: 1 }))`);
    try {
      if (loads === 2) {
        // ---------------------------------------------------------------- after the crash
        await wait(`${D('A')}.track?.id === 'a' && ${D('A')}.playing`, 15000);
        ok('after a page crash the page reloads and deck A is back, playing');
        const pos = await js(`${D('A')}.position`);
        const rec = await js(`({ age: window.cdjDebug.recovered?.age, pos: window.cdjDebug.recovered?.snapshot?.decks?.A?.pos, reason: window.cdjDebug.recovered?.reason })`);
        console.log('recovered', JSON.stringify(rec), 'now at', pos.toFixed(2));
        const carried = rec.age <= 10 ? rec.age : 0; // a long outage resumes where it stopped
        assert.ok(pos >= rec.pos + carried - 0.5 && pos < rec.pos + carried + 8, `resumed at ${pos.toFixed(1)} s, expected about ${(rec.pos + carried).toFixed(1)} s`);
        assert.ok(pos > 10, `and near where it was (${pos.toFixed(1)} s)`);
        ok(`at ${pos.toFixed(1)} s, where it had got to`);
        assert.deepEqual(errors.filter((e) => !/AudioContext was not allowed/.test(e)), []);
        console.log(`all ${report.length} pro UI checks passed`);
        clearTimeout(watchdog);
        app.exit(0);
        return;
      }
      await wait(`!!document.querySelector('tr[data-id="c"]') && !!window.cdjDebug`);
      await click('tr[data-id="a"] [data-load="A"]');
      await wait(`${D('A')}.track?.id === 'a' && !document.querySelector('#deckA').classList.contains('loading')`);
      await click('tr[data-id="b"] [data-load="B"]');
      await wait(`${D('B')}.track?.id === 'b' && !document.querySelector('#deckB').classList.contains('loading')`);
      ok('tracks migrated from library.json into the database load onto decks');
      assert.ok(fs.existsSync(path.join(tmp, 'library.db')) && fs.existsSync(path.join(tmp, 'library.json.pre-0.5')));
      ok('library.db made, the old library.json kept as a backup');
      const lufs = await js(`${D('A')}.track.lufs`);
      assert.ok(Number.isFinite(lufs), 'loudness measured on load');
      ok(`loudness measured on load (${lufs} LUFS), auto gain ${(await js(`${D('A')}.autoDb`)).toFixed(1)} dB`);
      assert.ok(Array.isArray(await js(`${D('A')}.track.phrases`)));
      ok('phrases found on load');

      // ---------------------------------------------------------------- headphones
      await js(`document.querySelector('#settingsBtn').click()`);
      await sleep(200);
      await click('#phonesModeSeg button[data-mode="split"]');
      await wait(`window.cdjDebug.mixer.phonesRoute.mode === 'split'`);
      ok('headphones on a split cable');
      assert.equal(await js(`document.querySelector('#phonesModeSeg button[data-mode="multi"]').disabled`), await js(`window.cdjDebug.mixer.maxChannels < 4`));
      ok('the controller / interface option is offered only when the output has 4+ channels');
      await js(`document.querySelector('#settingsDialog').close()`);
      await click('.strip[data-deck="B"] .cue-btn');
      assert.equal(await js(`${D('B')}.cueOn`), true);
      ok('CUE puts deck B in the headphones');

      // ---------------------------------------------------------------- transport
      await click('#deckA .play');
      await sleep(600);
      let before = await js(`${D('A')}.position`);
      await click('#deckA .jump-fwd');
      await sleep(50);
      let after = await js(`${D('A')}.position`);
      const jump = 8 * 60 / 128;
      assert.ok(Math.abs(after - before - jump) < 0.15, `beat jump moved ${(after - before).toFixed(3)} s, expected ${jump.toFixed(3)}`);
      ok('beat jump: 8 beats forward');
      await click('#deckA .loop-in');
      await sleep(1000);
      await click('#deckA .loop-out');
      const loop = await js(`${D('A')}.loop`);
      assert.ok(loop && loop.beats >= 1, `loop by hand: ${JSON.stringify(loop)}`);
      ok(`Loop In / Out made a ${loop.beats}-beat loop`);
      await click('#deckA .loop-half');
      assert.equal(await js(`${D('A')}.loop.beats`), loop.beats / 2);
      ok('½ halves it');
      await click('#deckA .reloop');
      assert.equal(await js(`${D('A')}.loop`), null);
      ok('reloop leaves it');

      await click('#deckA .slip');
      assert.equal(await js(`${D('A')}.slip`), true);
      before = await js(`${D('A')}.position`);
      await click('#deckA .lp[data-beats="1"]');
      await sleep(1500);
      await click('#deckA .lp[data-beats="1"]');
      await sleep(50);
      after = await js(`${D('A')}.position`);
      assert.ok(after - before > 1.3, `slip: the track carried on underneath (${(after - before).toFixed(2)} s on)`);
      ok('Slip: after a loop the track picks up where it would have been');
      await click('#deckA .slip');

      await press('#deckA .rev', 'pointerdown');
      await sleep(400);
      assert.equal(await js(`${D('A')}.reversing`), true);
      const r1 = await js(`${D('A')}.position`);
      await sleep(400);
      const r2 = await js(`${D('A')}.position`);
      assert.ok(r2 < r1, 'reverse runs backwards');
      await press('#deckA .rev', 'pointerup');
      await sleep(300);
      assert.equal(await js(`${D('A')}.reversing`), false);
      const f1 = await js(`${D('A')}.position`);
      await sleep(300);
      assert.ok((await js(`${D('A')}.position`)) > f1, 'and forwards again');
      ok('Rev plays backwards while held');

      await press('#deckA .hc[data-i="5"]', 'pointerdown');
      await press('#deckA .hc[data-i="5"]', 'pointerup');
      await wait(`${D('A')}.track.cues?.[5] != null`);
      ok('hot cue 6 is set');
      await click('#deckA .brake');
      await wait(`!${D('A')}.playing`, 3000);
      ok('Brake runs the deck down to a stop');

      // ---------------------------------------------------------------- effects
      await press('#deckA .fx-slots .fx:nth-child(1)', 'pointerdown');
      await press('#deckA .fx-slots .fx:nth-child(1)', 'pointerup');
      assert.equal(await js(`${D('A')}.fxChain.state.echo.on`), true);
      ok('Echo switches on from its pill');
      await js(`const s = document.querySelector('#colorFx'); s.value = 'space'; s.dispatchEvent(new Event('change'))`);
      assert.equal(await js(`window.cdjDebug.mixer.colorFx`), 'space');
      assert.equal(await js(`${D('B')}.color.type`), 'space');
      ok('Colour FX: Space on every channel');

      // ---------------------------------------------------------------- recording
      await click('#deckA .play');
      await click('#recBtn');
      await wait(`document.querySelector('#recBtn').classList.contains('on')`);
      await sleep(2500);
      await click('#recBtn');
      await wait(`!document.querySelector('#recBtn').classList.contains('on')`);
      await sleep(800);
      const wavs = fs.existsSync(recDir) ? fs.readdirSync(recDir).filter((f) => f.endsWith('.wav')) : [];
      assert.equal(wavs.length, 1, 'one recording');
      const wav = fs.readFileSync(path.join(recDir, wavs[0]));
      const secs = wav.readUInt32LE(40) / (48000 * 6);
      assert.ok(secs > 1.5 && wav.length === 44 + wav.readUInt32LE(40), `recorded ${secs.toFixed(2)} s, header matches the file`);
      ok(`recording: ${secs.toFixed(1)} s of 24-bit WAV with a correct header`);

      // ---------------------------------------------------------------- library
      await js(`document.querySelector('#libFilter').value = 'bpm:170-180'; document.querySelector('#libFilter').dispatchEvent(new Event('input'))`);
      assert.deepEqual(await js(`[...document.querySelectorAll('#libBody tr')].map((tr) => tr.dataset.id)`), ['c']);
      ok('search: bpm:170-180 finds the 174 BPM track');
      await js(`document.querySelector('#libFilter').value = ''; document.querySelector('#libFilter').dispatchEvent(new Event('input'))`);
      await click('[data-add="playlist"]');
      await wait(`!!document.querySelector('.side-item[data-kind="playlist"]')`);
      const pid = await js(`document.querySelector('.side-item[data-kind="playlist"]').dataset.id`);
      await js(`window.cdj.playlists.add(${JSON.stringify(pid)}, ['c', 'a'])`);
      await click(`.side-item[data-id="${pid}"]`);
      await wait(`document.querySelectorAll('#libBody tr').length === 2`);
      assert.deepEqual(await js(`[...document.querySelectorAll('#libBody tr')].map((tr) => tr.dataset.id)`), ['c', 'a']);
      ok('a new playlist holds its tracks in order');
      await click('[data-add="smart"]');
      await wait(`!!document.querySelector('.smart-dlg')`);
      await js(`document.querySelector('.smart-dlg button[value="save"]').click()`);
      await wait(`document.querySelector('.side-item.on')?.dataset.kind === 'smart'`);
      await wait(`document.querySelectorAll('#libBody tr').length === 2`);
      ok('a smart playlist (BPM 120–128) shows the two 128 BPM tracks');
      await click('.side-item[data-kind="all"]');
      await wait(`document.querySelectorAll('#libBody tr').length === 3`);
      await js(`document.querySelector('#deckA .play').click()`); // stop deck A: preview with nothing on air
      await sleep(200);
      await click('tr[data-id="c"] [data-act="preview"]');
      await wait(`!document.querySelector('#previewBar').hidden && document.querySelector('#previewWhere').textContent.includes('headphones')`);
      ok('preview plays in the headphones');
      await click('#previewStop');

      // ---------------------------------------------------------------- history and review
      await js(`(async () => { const t = Date.now() - 600000;
        await window.cdj.history.addPlay({ trackId: 'a', deck: 'A', at: t });
        await window.cdj.history.addPlay({ trackId: 'b', deck: 'B', at: t + 240000 });
        await window.cdj.history.addTransition({ at: t + 230000, secs: 20, beatMs: 1.2, worstMs: 3, keyFit: 'same', clashSecs: 0, bpm: 128, from: { id: 'a', title: 'Track a' }, to: { id: 'b', title: 'Track b' } }); })()`);
      await js(`document.querySelector('.tab[data-tab="library"]').click()`);
      await js(`window.cdj.history.sessions().then((s) => window.__sessions = s)`);
      await wait(`window.__sessions?.length === 1 && window.__sessions[0].plays === 2`);
      ok('history keeps the set');
      assert.equal(await js(`window.cdj.library.get('a').then((t) => t.plays)`), 1);
      ok('play counts go up');

      // Open the review through the sidebar, as a DJ would.
      await js(`document.querySelector('[data-add="playlist"]').closest('.lib-side') && window.cdj.playlists.list()`);
      await js(`(async () => { const lib = await import('./ui/library.js'); await lib.refreshLibrary(); })()`);
      await wait(`!!document.querySelector('.side-item[data-kind="history"]')`);
      await click('.side-item[data-kind="history"]');
      await wait(`!!document.querySelector('#libHead [data-head="review"]')`);
      await click('#libHead [data-head="review"]');
      await wait(`!!document.querySelector('.review-dlg svg') && document.querySelectorAll('.review-dlg .rv-table tbody tr').length >= 3`);
      ok('the set review opens with its charts and the transition table');
      await win.webContents.capturePage().then((img) => fs.writeFileSync(path.resolve(__dirname, '../out/pro-review.png'), img.toPNG()));
      await js(`document.querySelector('.review-dlg').close()`);

      // ---------------------------------------------------------------- crash recovery
      await click('#deckA .play');
      await wait(`${D('A')}.playing`);
      await sleep(2500); // a couple of snapshots
      console.log('before the crash deck A is at', (await js(`${D('A')}.position`)).toFixed(2));
      assert.deepEqual(errors.filter((e) => !/AudioContext was not allowed/.test(e)), [], 'no errors on the page');
      ok('no errors on the page');
      win.webContents.forcefullyCrashRenderer();
    } catch (err) {
      console.error(err);
      await win.webContents.capturePage().then((img) => fs.writeFileSync(path.resolve(__dirname, '../out/pro-ui-fail.png'), img.toPNG())).catch(() => {});
      console.error('page errors:', errors);
      app.exit(1);
    }
  });
});

require('../src/main.js');
