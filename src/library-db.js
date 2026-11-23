// The library on disk: tracks, playlists and play history in one SQLite file (Node's own
// node:sqlite, so nothing to compile). A track is stored whole as JSON; the main process keeps
// every track in memory and writes back only the ones that changed.
'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const newId = () => crypto.randomBytes(8).toString('hex');

class LibraryDb {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS tracks (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, file TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tracks_seq ON tracks (seq);
      CREATE TABLE IF NOT EXISTS playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'playlist', rules TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS playlist_tracks (playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, pos REAL NOT NULL, PRIMARY KEY (playlist_id, track_id));
      CREATE INDEX IF NOT EXISTS playlist_tracks_pos ON playlist_tracks (playlist_id, pos);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT, name TEXT);
      CREATE TABLE IF NOT EXISTS plays (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, track_id TEXT, at TEXT NOT NULL, deck TEXT, info TEXT);
      CREATE INDEX IF NOT EXISTS plays_session ON plays (session_id, at);
      CREATE TABLE IF NOT EXISTS transitions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at TEXT NOT NULL, info TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS transitions_session ON transitions (session_id, at);
    `);
    this.nextSeq = (this.db.prepare('SELECT MAX(seq) AS m FROM tracks').get().m || 0) + 1;
    this.stmt = {
      put: this.db.prepare('INSERT INTO tracks (id, seq, file, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET file = excluded.file, json = excluded.json'),
      del: this.db.prepare('DELETE FROM tracks WHERE id = ?'),
      delFromLists: this.db.prepare('DELETE FROM playlist_tracks WHERE track_id = ?'),
    };
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------- tracks

  trackCount() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n;
  }

  /** Every track, newest first (the order they were added). Rows that can't be read are skipped. */
  loadTracks() {
    const out = [];
    for (const row of this.db.prepare('SELECT json FROM tracks ORDER BY seq DESC').iterate()) {
      try {
        const t = JSON.parse(row.json);
        if (t && typeof t.id === 'string' && typeof t.file === 'string') out.push(t);
      } catch {}
    }
    return out;
  }

  /** Insert or update tracks. New ones go on top; `oldestFirst` keeps a batch's own order (the first ends up on top). */
  putTracks(tracks, { oldestFirst = false } = {}) {
    if (!tracks.length) return;
    const list = oldestFirst ? [...tracks].reverse() : tracks;
    this.transaction(() => {
      for (const t of list) this.stmt.put.run(t.id, this.nextSeq++, t.file, JSON.stringify(t));
    });
  }

  deleteTrack(id) {
    this.transaction(() => {
      this.stmt.del.run(id);
      this.stmt.delFromLists.run(id);
    });
  }

  // ---------------------------------------------------------------- playlists
  // kind: 'playlist' (ordered, by hand), 'smart' (rules decide what's in it), 'prep' (the one preparation list).

  playlists() {
    const rows = this.db.prepare(`
      SELECT p.id, p.name, p.kind, p.rules, p.position, (SELECT COUNT(*) FROM playlist_tracks t WHERE t.playlist_id = p.id) AS count
      FROM playlists p ORDER BY p.position, p.created_at`).all();
    return rows.map((r) => ({ ...r, rules: r.rules ? safeJson(r.rules) : null }));
  }

  createPlaylist({ name, kind = 'playlist', rules = null, id = newId() }) {
    const position = (this.db.prepare('SELECT MAX(position) AS m FROM playlists').get().m || 0) + 1;
    this.db.prepare('INSERT INTO playlists (id, name, kind, rules, position, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, String(name).slice(0, 120) || 'Playlist', kind, rules ? JSON.stringify(rules) : null, position, new Date().toISOString());
    return id;
  }

  /** The preparation list: made the first time it's asked for. */
  prepId() {
    const row = this.db.prepare("SELECT id FROM playlists WHERE kind = 'prep'").get();
    return row ? row.id : this.createPlaylist({ name: 'Prep', kind: 'prep' });
  }

  renamePlaylist(id, name) {
    this.db.prepare('UPDATE playlists SET name = ? WHERE id = ?').run(String(name).slice(0, 120) || 'Playlist', id);
  }

  setPlaylistRules(id, rules) {
    this.db.prepare('UPDATE playlists SET rules = ? WHERE id = ?').run(rules ? JSON.stringify(rules) : null, id);
  }

  deletePlaylist(id) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id);
      this.db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
    });
  }

  playlistTracks(id) {
    return this.db.prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY pos').all(id).map((r) => r.track_id);
  }

  /** Add tracks at the end (ones already in the list stay where they are). Returns how many were new. */
  addToPlaylist(id, trackIds) {
    let pos = this.db.prepare('SELECT MAX(pos) AS m FROM playlist_tracks WHERE playlist_id = ?').get(id).m || 0;
    const ins = this.db.prepare('INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, pos) VALUES (?, ?, ?)');
    let added = 0;
    this.transaction(() => {
      for (const t of trackIds) added += Number(ins.run(id, t, ++pos).changes);
    });
    return added;
  }

  removeFromPlaylist(id, trackIds) {
    const del = this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?');
    this.transaction(() => trackIds.forEach((t) => del.run(id, t)));
  }

  /** Move a track to just before `beforeId` (null: to the end). */
  movePlaylistTrack(id, trackId, beforeId) {
    const order = this.playlistTracks(id).filter((t) => t !== trackId);
    const at = beforeId ? order.indexOf(beforeId) : -1;
    order.splice(at < 0 ? order.length : at, 0, trackId);
    const set = this.db.prepare('UPDATE playlist_tracks SET pos = ? WHERE playlist_id = ? AND track_id = ?');
    this.transaction(() => order.forEach((t, i) => set.run(i + 1, id, t)));
  }

  // ---------------------------------------------------------------- history

  startSession(name) {
    const id = newId();
    this.db.prepare('INSERT INTO sessions (id, started_at, name) VALUES (?, ?, ?)').run(id, new Date().toISOString(), name || null);
    return id;
  }

  touchSession(id) {
    this.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  renameSession(id, name) {
    this.db.prepare('UPDATE sessions SET name = ? WHERE id = ?').run(String(name).slice(0, 120), id);
  }

  deleteSession(id) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM plays WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM transitions WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    });
  }

  /** `info`: what was played as it was then (title, artist, bpm, key…), so history survives a deleted track. */
  addPlay(sessionId, { trackId, at, deck, info }) {
    this.db.prepare('INSERT INTO plays (session_id, track_id, at, deck, info) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, trackId || null, at || new Date().toISOString(), deck || null, JSON.stringify(info || {}));
    this.touchSession(sessionId);
  }

  addTransition(sessionId, info) {
    this.db.prepare('INSERT INTO transitions (session_id, at, info) VALUES (?, ?, ?)').run(sessionId, info.at || new Date().toISOString(), JSON.stringify(info));
  }

  /** Sessions that have plays, newest first. */
  sessions() {
    return this.db.prepare(`
      SELECT s.id, s.started_at, s.ended_at, s.name, (SELECT COUNT(*) FROM plays p WHERE p.session_id = s.id) AS plays
      FROM sessions s WHERE EXISTS (SELECT 1 FROM plays p WHERE p.session_id = s.id) ORDER BY s.started_at DESC`).all();
  }

  sessionPlays(id) {
    return this.db.prepare('SELECT track_id, at, deck, info FROM plays WHERE session_id = ? ORDER BY at, id').all(id)
      .map((r) => ({ trackId: r.track_id, at: r.at, deck: r.deck, ...safeJson(r.info) }));
  }

  sessionTransitions(id) {
    return this.db.prepare('SELECT info FROM transitions WHERE session_id = ? ORDER BY at, id').all(id).map((r) => safeJson(r.info));
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }
}

function safeJson(s) {
  try {
    return JSON.parse(s) || {};
  } catch {
    return {};
  }
}

module.exports = { LibraryDb, newId };
