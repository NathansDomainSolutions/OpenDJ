// Frame-time benchmark: two full-length tracks playing, then measure how smoothly the page draws.
// Run: npx electron test/perf-frame.cjs   (add --profile to print the hottest functions)
const { app, ipcMain } = require('electron');
require('./ws9.cjs'); // windows open on workspace 9, never the desktop in use
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { TRACKS, clickWav } = require('./sync-harness/wav.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oscardj-perf-'));
app.setPath('userData', tmp);
app.commandLine.appendSwitch('disable-audio-output');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Runs off-screen and never takes focus (it still draws there, so the numbers are real).
for (const flag of ['disable-renderer-backgrounding', 'disable-background-timer-throttling', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(flag);
if (!process.argv.includes('--background')) process.argv.push('--background');
const SECONDS = Number(process.env.PERF_SECONDS || 12);
// PERF_FILES=a.m4a;b.m4a uses real music (dense waveforms); otherwise a 5-minute click track.
let files = (process.env.PERF_FILES || '').split(';').filter(Boolean);
if (!files.length) {
  files = [path.join(tmp, 'long.wav')];
  fs.writeFileSync(files[0], clickWav(TRACKS[0], 300));
}
const ids = ['one', 'two'];
fs.writeFileSync(path.join(tmp, 'library.json'), JSON.stringify({ version: 1, tracks: ids.map((id, i) => ({
  id, file: files[i % files.length], title: id, artist: 'Perf', duration: 300, bpm: 128, beatOffset: 0.123, downbeat: 0.123, beatsPerBar: 4,
  gridSource: 'user', key: 0, keyVersion: 5, source: { kind: 'local' },
})) }));
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => handle(channel, (...args) => {
  if (channel === 'ytdlp:status') return { installed: false };
  if (channel === 'stems:status') return { available: false, ready: false };
  return fn(...args);
});
const watchdog = setTimeout(() => { console.error('perf run timed out'); app.exit(1); }, 120000);
app.on('browser-window-created', (_e, win) => {
  win.setPosition(-20000, -20000);
  win.setSkipTaskbar(true);
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      await wait(800);
      await js(`window.__load = { last: performance.now(), maxGap: 0 }; window.__loadTimer = setInterval(() => { const n = performance.now(); __load.maxGap = Math.max(__load.maxGap, n - __load.last); __load.last = n; }, 10);`);
      const loadStart = Date.now();
      for (const [deck, id] of [['A', 'one'], ['B', 'two']]) {
        await js(`{ const d = new DataTransfer(); d.setData('text/x-cdj-track', '${id}');
          document.querySelector('#deck${deck}').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d })); }`);
      }
      for (let i = 0; i < 300; i++) {
        await wait(50);
        if (await js(`window.cdjDebug.mixer.decks.A.buffer && window.cdjDebug.mixer.decks.B.buffer && !document.querySelector('.deck.loading')`)) break;
      }
      const loadMs = Date.now() - loadStart;
      const loadGap = await js('clearInterval(__loadTimer), __load.maxGap');
      await js(`window.cdjDebug.mixer.resume(); window.cdjDebug.mixer.decks.A.play(); window.cdjDebug.mixer.decks.B.play();`);
      await wait(1500);
      const profiling = process.argv.includes('--profile');
      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      await dbg.sendCommand('Performance.enable');
      const metrics = async () => Object.fromEntries((await dbg.sendCommand('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
      const before = await metrics();
      if (profiling) {
        await win.webContents.debugger.sendCommand('Profiler.enable');
        await win.webContents.debugger.sendCommand('Profiler.start');
      }
      await js(`window.__perf = { gaps: [], long: 0, longMs: 0, last: 0 };
        new PerformanceObserver((l) => { for (const e of l.getEntries()) { __perf.long++; __perf.longMs += e.duration; } }).observe({ entryTypes: ['longtask'] });
        (function tick(t) { if (__perf.last) __perf.gaps.push(t - __perf.last); __perf.last = t; if (!__perf.stop) requestAnimationFrame(tick); })(0);`);
      await wait(SECONDS * 1000);
      const r = await js(`(() => { __perf.stop = true; const g = __perf.gaps.slice().sort((a, b) => a - b);
        const med = g[g.length >> 1]; const q = (p) => g[Math.min(g.length - 1, Math.floor(p * g.length))];
        return { frames: g.length, fps: g.length / ${SECONDS}, median: med, p99: q(0.99), max: g[g.length - 1],
          dropped: __perf.gaps.filter((x) => x > med * 1.5).length, longTasks: __perf.long, longMs: __perf.longMs }; })()`);
      const after = await metrics();
      Object.assign(r, { loadMs, loadStallMs: loadGap });
      for (const k of ['ScriptDuration', 'RecalcStyleDuration', 'LayoutDuration', 'TaskDuration']) r[k.replace('Duration', 'Ms')] = ((after[k] - before[k]) * 1000) / SECONDS; // ms per second
      r.layouts = (after.LayoutCount - before.LayoutCount) / SECONDS;
      r.styleRecalcs = (after.RecalcStyleCount - before.RecalcStyleCount) / SECONDS;
      console.log(JSON.stringify(r, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
      const shot = process.argv.indexOf('--shot'); // --shot out.png: what the decks look like at the end
      if (shot > 0) fs.writeFileSync(process.argv[shot + 1], (await win.webContents.capturePage()).toPNG());
      if (process.argv.includes('--gpu')) console.log(JSON.stringify(app.getGPUFeatureStatus()), JSON.stringify((await app.getGPUInfo('basic')).gpuDevice));
      if (profiling) {
        const { profile } = await win.webContents.debugger.sendCommand('Profiler.stop');
        const total = profile.nodes.reduce((s, n) => s + n.hitCount, 0);
        const self = new Map();
        for (const n of profile.nodes) {
          const k = `${n.callFrame.functionName || '(anon)'} ${path.basename(n.callFrame.url)}:${n.callFrame.lineNumber + 1}`;
          self.set(k, (self.get(k) || 0) + n.hitCount);
        }
        [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).forEach(([k, h]) => console.log(`${((h / total) * 100).toFixed(1).padStart(5)}%  ${k}`));
      }
      clearTimeout(watchdog);
      app.exit(0);
    } catch (err) { console.error(err); clearTimeout(watchdog); app.exit(1); }
  });
});
require(path.join(__dirname, '../src/main.js'));
