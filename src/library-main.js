// The library's IPC beyond single tracks: playlists, the play history, adding and watching
// folders, importing from Rekordbox / Traktor / Serato, exporting, writing tags into files,
// and finding files that moved.
'use strict';
const { parseRekordboxXml, buildRekordboxXml, parseTraktorNml, parseSeratoCrate, seratoCrateName, seratoTrackPath, buildM3u } = require('./interop.js');
const { writeTags } = require('./tags.js');

const MAX_IMPORT_FILE = 512 * 1024 * 1024;

function registerLibrary(c) {
  const { ipcMain, dialog, shell, fs, fsp, path, getWindow, getDb, library, findTrack, saveLibrary, importLocalFiles, scanFolder, publicTrack, prefs, savePrefs, AUDIO_EXTENSIONS } = c;
  const db = () => getDb();
  const send = (channel, payload) => getWindow()?.webContents.send(channel, payload);
  const ids = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string' && findTrack(x)) : []);

  // ---------------------------------------------------------------- playlists

  ipcMain.handle('playlists:list', () => {
    db().prepId();
    return db().playlists();
  });
  ipcMain.handle('playlists:create', (_e, { name, kind = 'playlist', rules = null, trackIds = [] } = {}) => {
    if (!['playlist', 'smart'].includes(kind)) throw new Error('Unknown playlist kind');
    const id = db().createPlaylist({ name, kind, rules });
    if (kind === 'playlist' && trackIds.length) db().addToPlaylist(id, ids(trackIds));
    return id;
  });
  ipcMain.handle('playlists:rename', (_e, id, name) => db().renamePlaylist(id, name));
  ipcMain.handle('playlists:setRules', (_e, id, rules) => db().setPlaylistRules(id, rules));
  ipcMain.handle('playlists:delete', (_e, id) => db().deletePlaylist(id));
  ipcMain.handle('playlists:tracks', (_e, id) => db().playlistTracks(id));
  ipcMain.handle('playlists:add', (_e, id, trackIds) => db().addToPlaylist(id, ids(trackIds)));
  ipcMain.handle('playlists:remove', (_e, id, trackIds) => db().removeFromPlaylist(id, Array.isArray(trackIds) ? trackIds : []));
  ipcMain.handle('playlists:move', (_e, id, trackId, beforeId) => db().movePlaylistTrack(id, trackId, beforeId || null));

  // ---------------------------------------------------------------- history
  // One session per run of the app, made when the first track counts as played.

  let session = null;
  ipcMain.handle('history:addPlay', (_e, { trackId, deck, at } = {}) => {
    const t = findTrack(trackId);
    if (!t) return null;
    session ||= db().startSession();
    const when = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    db().addPlay(session, { trackId, deck, at: when, info: { title: t.title, artist: t.artist, bpm: t.bpm, key: t.key, lufs: t.lufs, energy: t.energy, genre: t.genre } });
    t.plays = (t.plays || 0) + 1;
    t.lastPlayed = when;
    saveLibrary(t.id);
    return session;
  });
  ipcMain.handle('history:addTransition', (_e, info) => {
    if (!info || typeof info !== 'object') return;
    session ||= db().startSession();
    db().addTransition(session, { ...info, at: new Date(Number.isFinite(info.at) ? info.at : Date.now()).toISOString() });
  });
  ipcMain.handle('history:sessions', () => db().sessions());
  ipcMain.handle('history:plays', (_e, id) => db().sessionPlays(id));
  ipcMain.handle('history:transitions', (_e, id) => db().sessionTransitions(id));
  ipcMain.handle('history:rename', (_e, id, name) => db().renameSession(id, name));
  ipcMain.handle('history:delete', (_e, id) => {
    if (id === session) session = null;
    db().deleteSession(id);
  });
  ipcMain.handle('history:current', () => session);

  // ---------------------------------------------------------------- folders

  const importFolder = async (dir) => {
    const files = await scanFolder(dir);
    send('library:importProgress', { stage: 'tags', total: files.length, done: 0 });
    const added = await importLocalFiles(files, { onProgress: (done) => send('library:importProgress', { stage: 'tags', total: files.length, done }) });
    send('library:importProgress', { stage: 'done', total: files.length, done: files.length });
    return added;
  };

  ipcMain.handle('library:importFolder', async () => {
    const res = await dialog.showOpenDialog(getWindow(), { title: 'Add a music folder (and everything in it)', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    return importFolder(res.filePaths[0]);
  });

  // Watched folders: scanned at start, and watched for new files while the app runs.
  const watchers = new Map();
  let rescan = null;
  const rescanSoon = (dir) => {
    clearTimeout(rescan);
    rescan = setTimeout(async () => {
      const added = await importFolder(dir).catch(() => []);
      if (added.length) send('library:changed', { added: added.length, folder: dir });
    }, 3000);
  };
  const watch = (dir) => {
    if (watchers.has(dir)) return;
    try {
      const w = fs.watch(dir, { recursive: true }, (_type, name) => {
        if (name && AUDIO_EXTENSIONS.includes(path.extname(String(name)).slice(1).toLowerCase())) rescanSoon(dir);
      });
      w.on('error', () => watchers.delete(dir));
      watchers.set(dir, w);
    } catch (err) {
      console.error(`Can't watch ${dir}:`, err.message);
    }
  };
  const folders = () => (Array.isArray(prefs.watchFolders) ? prefs.watchFolders : []);
  ipcMain.handle('folders:list', () => folders());
  ipcMain.handle('folders:add', async () => {
    const res = await dialog.showOpenDialog(getWindow(), { title: 'Watch a music folder: new files there join the library', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return { folders: folders(), added: [] };
    const dir = res.filePaths[0];
    prefs.watchFolders = [...new Set([...folders(), dir])];
    savePrefs();
    watch(dir);
    return { folders: folders(), added: await importFolder(dir) };
  });
  ipcMain.handle('folders:remove', (_e, dir) => {
    prefs.watchFolders = folders().filter((f) => f !== dir);
    savePrefs();
    watchers.get(dir)?.close();
    watchers.delete(dir);
    return folders();
  });
  // At start: look for files added while the app was closed, then watch.
  setTimeout(async () => {
    for (const dir of folders()) {
      if (!fs.existsSync(dir)) continue;
      const added = await importFolder(dir).catch(() => []);
      if (added.length) send('library:changed', { added: added.length, folder: dir });
      watch(dir);
    }
  }, 4000);

  // ---------------------------------------------------------------- import from other DJ software

  /** Merge an imported collection into the library. Returns a summary. */
  async function merge(parsed, label) {
    const byFile = new Map(library().tracks.map((t) => [path.resolve(t.file), t]));
    const present = parsed.tracks.filter((t) => t.file && fs.existsSync(t.file));
    const missing = parsed.tracks.length - present.length;
    // New files come in first (with their own tags), then everything gets the other program's work.
    const fresh = present.filter((t) => !byFile.has(path.resolve(t.file))).map((t) => t.file);
    const added = await importLocalFiles(fresh);
    for (const t of added) byFile.set(path.resolve(t.file), findTrack(t.id));
    let updated = 0;
    for (const src of present) {
      const t = byFile.get(path.resolve(src.file));
      if (!t) continue;
      const before = JSON.stringify(t);
      for (const k of ['title', 'artist', 'album', 'genre', 'comment']) if (src[k] && !t[k + 'Edited']) t[k] = src[k];
      if (src.year) t.year = src.year;
      if (src.rating != null && !t.rating) t.rating = src.rating;
      if (src.duration && !t.duration) t.duration = src.duration;
      if (src.plays && !t.plays) t.plays = src.plays;
      // A grid set in the other program is kept as if set here by hand (our analysis leaves it be).
      if (src.grid && t.gridSource !== 'user') {
        Object.assign(t, { bpm: src.grid.bpm, beatOffset: src.grid.firstBeat, downbeat: src.grid.downbeat, beatsPerBar: src.grid.beatsPerBar, gridSource: 'user', gridFrom: label, warp: null, variable: false });
      }
      // Hot cues fill empty pads; pads already set here stay.
      const cues = Array.from({ length: 8 }, (_, i) => t.cues?.[i] ?? null);
      const info = Array.from({ length: 8 }, (_, i) => t.cueInfo?.[i] ?? null);
      for (const cue of src.cues || []) {
        if (!(cue.index >= 0 && cue.index < 8) || cues[cue.index] != null) continue;
        cues[cue.index] = cue.pos;
        const beats = cue.loopEnd && t.bpm ? Math.round(((cue.loopEnd - cue.pos) * t.bpm) / 60 * 1000) / 1000 : null;
        info[cue.index] = { name: cue.name || undefined, color: cue.color || undefined, loop: beats || undefined };
      }
      t.cues = cues;
      t.cueInfo = info;
      if (JSON.stringify(t) !== before) {
        updated++;
        saveLibrary(t.id);
      }
    }
    let lists = 0;
    for (const p of parsed.playlists) {
      const trackIds = p.files.map((f) => byFile.get(path.resolve(f))?.id).filter(Boolean);
      if (!trackIds.length) continue;
      const id = db().createPlaylist({ name: `${label} / ${p.name}` });
      db().addToPlaylist(id, trackIds);
      lists++;
    }
    return { added: added.length, updated, missing, playlists: lists, total: parsed.tracks.length };
  }

  const readText = async (file) => {
    const st = await fsp.stat(file);
    if (st.size > MAX_IMPORT_FILE) throw new Error('That file is too big to be a collection.');
    return fsp.readFile(file, 'utf8');
  };

  ipcMain.handle('interop:import', async (_e, kind) => {
    const win = getWindow();
    if (kind === 'rekordbox' || kind === 'traktor') {
      const res = await dialog.showOpenDialog(win, {
        title: kind === 'rekordbox' ? 'Import a Rekordbox collection (File → Export Collection in xml format)' : 'Import a Traktor collection (collection.nml)',
        properties: ['openFile'],
        filters: [kind === 'rekordbox' ? { name: 'Rekordbox XML', extensions: ['xml'] } : { name: 'Traktor collection', extensions: ['nml'] }],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      const text = await readText(res.filePaths[0]);
      const parsed = kind === 'rekordbox' ? parseRekordboxXml(text) : parseTraktorNml(text);
      return merge(parsed, kind === 'rekordbox' ? 'Rekordbox' : 'Traktor');
    }
    if (kind === 'serato') {
      const res = await dialog.showOpenDialog(win, { title: 'Pick the _Serato_ folder (in your Music folder)', properties: ['openDirectory'] });
      if (res.canceled || !res.filePaths[0]) return null;
      let dir = res.filePaths[0];
      if (path.basename(dir) !== '_Serato_' && fs.existsSync(path.join(dir, '_Serato_'))) dir = path.join(dir, '_Serato_');
      const sub = path.join(dir, 'Subcrates');
      if (!fs.existsSync(sub)) throw new Error('No Subcrates folder there — pick the _Serato_ folder.');
      const playlists = [];
      const files = new Set();
      for (const f of (await fsp.readdir(sub)).filter((x) => x.endsWith('.crate'))) {
        const list = parseSeratoCrate(await fsp.readFile(path.join(sub, f))).map((rel) => seratoTrackPath(rel, dir));
        list.forEach((x) => files.add(x));
        playlists.push({ name: seratoCrateName(f), files: list });
      }
      // Serato keeps cues and grids in the files' tags: importing the files brings them.
      return merge({ tracks: [...files].map((file) => ({ file })), playlists }, 'Serato');
    }
    throw new Error('Unknown collection type');
  });

  // ---------------------------------------------------------------- export

  ipcMain.handle('interop:exportRekordbox', async (_e, { playlistIds = null } = {}) => {
    const all = library().tracks.filter((t) => t.source?.kind !== 'web' || fs.existsSync(t.file));
    const lists = db().playlists().filter((p) => p.kind !== 'smart' && (!playlistIds || playlistIds.includes(p.id)));
    const res = await dialog.showSaveDialog(getWindow(), { title: 'Export for Rekordbox (File → Import → Collection in Rekordbox, or set it under Preferences → Advanced → rekordbox xml)', defaultPath: 'OscarDJ collection.xml', filters: [{ name: 'Rekordbox XML', extensions: ['xml'] }] });
    if (res.canceled || !res.filePath) return null;
    const xml = buildRekordboxXml(all, lists.map((p) => ({ name: p.name, trackIds: db().playlistTracks(p.id) })), { version: require('../package.json').version });
    await fsp.writeFile(res.filePath, xml);
    shell.showItemInFolder(res.filePath);
    return { file: res.filePath, tracks: all.length, playlists: lists.length };
  });

  ipcMain.handle('interop:exportM3u', async (_e, { name = 'Playlist', trackIds = [] } = {}) => {
    const tracks = ids(trackIds).map(findTrack);
    const res = await dialog.showSaveDialog(getWindow(), { title: 'Export a playlist', defaultPath: `${String(name).replace(/[\\/:*?"<>|]/g, '-')}.m3u8`, filters: [{ name: 'Playlist', extensions: ['m3u8', 'm3u'] }] });
    if (res.canceled || !res.filePath) return null;
    await fsp.writeFile(res.filePath, buildM3u(tracks));
    return { file: res.filePath, tracks: tracks.length };
  });

  // ---------------------------------------------------------------- tags into files

  ipcMain.handle('tags:write', async (_e, id) => {
    const t = findTrack(id);
    if (!t) throw new Error('Track not found');
    writeTags(t.file, { title: t.title, artist: t.artist, album: t.album, genre: t.genre, year: t.year, bpm: t.bpm, key: t.key, comment: t.comment, rating: t.rating });
    return true;
  });

  // ---------------------------------------------------------------- moved files

  ipcMain.handle('library:relocate', async () => {
    const lost = library().tracks.filter((t) => !fs.existsSync(t.file));
    if (!lost.length) return { found: 0, missing: 0 };
    const res = await dialog.showOpenDialog(getWindow(), { title: `Find ${lost.length} missing file${lost.length > 1 ? 's' : ''}: pick a folder to search`, properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const byName = new Map();
    for (const f of await scanFolder(res.filePaths[0])) {
      const k = path.basename(f).toLowerCase();
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(f);
    }
    const taken = new Set(library().tracks.map((t) => t.file));
    let found = 0;
    for (const t of lost) {
      const hits = (byName.get(path.basename(t.file).toLowerCase()) || []).filter((f) => !taken.has(f));
      if (hits.length !== 1) continue; // none, or more than one that could be it: leave it
      t.file = hits[0];
      taken.add(hits[0]);
      saveLibrary(t.id);
      found++;
    }
    return { found, missing: lost.length - found };
  });

  ipcMain.handle('library:reveal', (_e, id) => {
    const t = findTrack(id);
    if (t && fs.existsSync(t.file)) shell.showItemInFolder(t.file);
  });

  return { publicTrack };
}

module.exports = { registerLibrary };
