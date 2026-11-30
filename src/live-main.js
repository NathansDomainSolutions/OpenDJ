// Playing live, the main process's half: recording the mix to disk, keeping the computer awake
// while a deck plays, Live (performance) mode, and bringing the decks back after a crash.
'use strict';
const path = require('node:path');
const fs = require('node:fs');

// ---------------------------------------------------------------- WAV recording

const MAX_PART = 3.9 * 1024 ** 3; // WAV sizes are 32-bit: start a new part before 4 GB

/**
 * Writes interleaved stereo PCM to a WAV file as it arrives. The header's sizes are brought up
 * to date every few seconds, so a crash leaves a file that still plays up to that point.
 */
class WavWriter {
  constructor(file, { sampleRate = 48000, bits = 24 } = {}) {
    this.file = file;
    this.sampleRate = sampleRate;
    this.bits = bits === 16 ? 16 : 24;
    this.bytes = 0;
    this.fd = fs.openSync(file, 'w');
    fs.writeSync(this.fd, this.header(0));
    this.lastPatch = Date.now();
  }

  header(dataBytes) {
    const b = Buffer.alloc(44);
    const block = 2 * (this.bits / 8);
    b.write('RIFF', 0);
    b.writeUInt32LE(36 + dataBytes, 4);
    b.write('WAVE', 8);
    b.write('fmt ', 12);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); // PCM
    b.writeUInt16LE(2, 22);
    b.writeUInt32LE(this.sampleRate, 24);
    b.writeUInt32LE(this.sampleRate * block, 28);
    b.writeUInt16LE(block, 32);
    b.writeUInt16LE(this.bits, 34);
    b.write('data', 36);
    b.writeUInt32LE(dataBytes, 40);
    return b;
  }

  /** Append one block of left / right samples (Float32Array, −1 … 1). */
  write(l, r) {
    const n = Math.min(l.length, r.length);
    const bps = this.bits / 8;
    const buf = Buffer.alloc(n * 2 * bps);
    let o = 0;
    const put = (v) => {
      const x = Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0));
      if (bps === 2) {
        buf.writeInt16LE(Math.round(x * 32767), o);
      } else {
        const i = Math.round(x * 8388607);
        buf.writeIntLE(i, o, 3);
      }
      o += bps;
    };
    for (let i = 0; i < n; i++) {
      put(l[i]);
      put(r[i]);
    }
    fs.writeSync(this.fd, buf);
    this.bytes += buf.length;
    if (Date.now() - this.lastPatch > 5000) this.patch();
  }

  patch() {
    fs.writeSync(this.fd, this.header(this.bytes), 0, 44, 0);
    this.lastPatch = Date.now();
  }

  close() {
    if (this.fd == null) return;
    this.patch();
    fs.closeSync(this.fd);
    this.fd = null;
  }
}

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}
/** "MM:SS:FF" (75 frames a second) for a cue sheet. */
function cueTime(sec) {
  const frames = Math.max(0, Math.round(sec * 75));
  return `${pad(Math.floor(frames / 4500))}:${pad(Math.floor(frames / 75) % 60)}:${pad(frames % 75)}`;
}
function clock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ''}${h ? pad(Math.floor(s / 60) % 60) : Math.floor(s / 60)}:${pad(s % 60)}`;
}
const cueQuote = (s) => String(s ?? '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ');

/** The .cue and .txt beside a recording. `tracks`: [{ offset (s), title, artist }]. */
function writeTracklist(wavFiles, tracks, title) {
  const base = wavFiles[0].replace(/\.wav$/i, '');
  const lines = tracks.map((t, i) => `${pad(i + 1)}. [${clock(t.offset)}] ${t.artist ? `${t.artist} - ` : ''}${t.title || 'Untitled'}`);
  fs.writeFileSync(`${base}.txt`, `${title}\n\n${lines.join('\n')}\n`);
  let cue = `TITLE "${cueQuote(title)}"\nPERFORMER "OscarDJ"\nFILE "${cueQuote(path.basename(wavFiles[0]))}" WAVE\n`;
  tracks.forEach((t, i) => {
    cue += `  TRACK ${pad(i + 1)} AUDIO\n    TITLE "${cueQuote(t.title || 'Untitled')}"\n    PERFORMER "${cueQuote(t.artist || '')}"\n    INDEX 01 ${cueTime(i === 0 ? 0 : t.offset)}\n`;
  });
  fs.writeFileSync(`${base}.cue`, cue);
  return [`${base}.txt`, `${base}.cue`];
}

// ---------------------------------------------------------------- the IPC

function registerLive({ ipcMain, app, dialog, powerSaveBlocker, shell, getWindow, prefs, savePrefs, onChange }) {
  const live = { perf: false, playing: false };
  let blocker = null;
  let rec = null; // { writer, files, started, sampleRate, bits, base }

  const recFolder = () => prefs.recFolder || path.join(app.getPath('music'), 'OscarDJ Recordings');

  ipcMain.handle('live:setPerf', (_e, on) => {
    live.perf = !!on;
    onChange?.(live);
    return live.perf;
  });
  ipcMain.on('live:playing', (_e, on) => {
    live.playing = !!on;
    onChange?.(live);
    if (live.playing && blocker == null) blocker = powerSaveBlocker.start('prevent-display-sleep');
    else if (!live.playing && blocker != null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  });

  ipcMain.handle('rec:folder', () => recFolder());
  ipcMain.handle('rec:chooseFolder', async () => {
    const res = await dialog.showOpenDialog(getWindow(), { title: 'Save recordings in', defaultPath: recFolder(), properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return recFolder();
    prefs.recFolder = res.filePaths[0];
    savePrefs();
    return recFolder();
  });
  ipcMain.handle('rec:start', (_e, { sampleRate = 48000, bits = 24 } = {}) => {
    if (rec) throw new Error('Already recording.');
    const dir = recFolder();
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `OscarDJ mix ${stamp()}`);
    let file = `${base}.wav`;
    for (let i = 2; fs.existsSync(file); i++) file = `${base} (${i}).wav`;
    rec = { writer: new WavWriter(file, { sampleRate, bits }), files: [file], started: Date.now(), sampleRate, bits, base: file.replace(/\.wav$/i, '') };
    return { file };
  });
  ipcMain.on('rec:chunk', (_e, l, r) => {
    if (!rec || !(l instanceof Float32Array) || !(r instanceof Float32Array)) return;
    try {
      if (rec.writer.bytes > MAX_PART) {
        rec.writer.close();
        const next = `${rec.base} part ${rec.files.length + 1}.wav`;
        rec.files.push(next);
        rec.writer = new WavWriter(next, { sampleRate: rec.sampleRate, bits: rec.bits });
      }
      rec.writer.write(l, r);
    } catch (err) {
      console.error('Recording write failed:', err);
      getWindow()?.webContents.send('rec:error', String(err.message || err));
    }
  });
  ipcMain.handle('rec:stop', (_e, { tracks = [] } = {}) => {
    if (!rec) return null;
    const r = rec;
    rec = null;
    r.writer.close();
    const extra = Array.isArray(tracks) && tracks.length ? writeTracklist(r.files, tracks, path.basename(r.base)) : [];
    return { files: [...r.files, ...extra], seconds: (Date.now() - r.started) / 1000 };
  });
  ipcMain.handle('rec:show', (_e, file) => {
    if (typeof file === 'string' && file.startsWith(recFolder())) shell.showItemInFolder(file);
  });

  // ---------------------------------------------------------------- OSC out

  let udp = null;
  ipcMain.on('osc:send', (_e, { host, port, messages } = {}) => {
    if (typeof host !== 'string' || !/^[\w.:-]{1,253}$/.test(host) || !(port >= 1 && port <= 65535) || !Array.isArray(messages)) return;
    try {
      udp ||= require('node:dgram').createSocket('udp4').on('error', () => {});
      for (const m of messages.slice(0, 16)) {
        const packet = oscPacket(m);
        if (packet) udp.send(packet, port, host);
      }
    } catch {}
  });

  // ---------------------------------------------------------------- crash recovery
  //
  // The page sends a snapshot of the decks every second. If the page crashes, the window
  // reloads and the snapshot puts the decks back. If the whole app went down, the next start
  // offers to put them back (the snapshot on disk is at most a few seconds old).
  const snapFile = path.join(app.getPath('userData'), 'session.json');
  const lockFile = path.join(app.getPath('userData'), 'running.lock');
  let snapshot = null;
  let pending = null; // { reason } once there's something to recover
  let wroteAt = 0;
  try {
    if (fs.existsSync(lockFile) && fs.existsSync(snapFile)) {
      const saved = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
      if (saved && Date.now() - saved.at < 30 * 60 * 1000) {
        snapshot = saved;
        pending = { reason: 'restart' };
      }
    }
    fs.writeFileSync(lockFile, String(process.pid));
  } catch {}

  ipcMain.on('session:snapshot', (_e, json) => {
    if (typeof json !== 'string' || json.length > 2_000_000) return;
    try {
      snapshot = JSON.parse(json);
      snapshot.at = Date.now();
    } catch {
      return;
    }
    if (Date.now() - wroteAt > 3000) {
      wroteAt = Date.now();
      fs.promises.writeFile(snapFile, JSON.stringify(snapshot)).catch(() => {});
    }
  });
  ipcMain.handle('session:recover', () => {
    if (!pending || !snapshot) return null;
    const out = { ...pending, snapshot, age: (Date.now() - snapshot.at) / 1000 };
    pending = null;
    return out;
  });

  /** Hook the window: a crashed page reloads and gets its decks back. */
  function watch(win) {
    win.webContents.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      console.error('The page went down:', details.reason);
      if (rec) {
        // Close the recording cleanly; a new one starts if the DJ presses Rec again.
        rec.writer.close();
        rec = null;
      }
      if (snapshot) pending = { reason: 'crash' };
      setTimeout(() => !win.isDestroyed() && win.reload(), 200);
    });
  }

  function quit() {
    try {
      rec?.writer.close();
      fs.rmSync(lockFile, { force: true });
    } catch {}
  }

  return { live, watch, quit };
}

// ---------------------------------------------------------------- OSC

const oscString = (s) => {
  const b = Buffer.from(`${s}\0`, 'utf8');
  return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
};

/** [address, types ('i' int, 'f' float, 's' string), ...args] → an OSC message, or null if malformed. */
function oscPacket([address, types, ...args]) {
  if (typeof address !== 'string' || !address.startsWith('/') || typeof types !== 'string' || types.length !== args.length || !/^[ifs]*$/.test(types)) return null;
  const parts = [oscString(address), oscString(`,${types}`)];
  [...types].forEach((t, i) => {
    if (t === 's') parts.push(oscString(String(args[i]).slice(0, 512)));
    else {
      const b = Buffer.alloc(4);
      if (t === 'i') b.writeInt32BE(Math.round(Number(args[i]) || 0));
      else b.writeFloatBE(Number(args[i]) || 0);
      parts.push(b);
    }
  });
  return Buffer.concat(parts);
}

module.exports = { registerLive, WavWriter, writeTracklist, cueTime, oscPacket };
