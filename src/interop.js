// Moving a collection between DJ programs.
//  • Rekordbox XML: import (tracks, grids, hot cues, loops, playlists) and export — the way
//    onto a USB stick for club CDJs is through Rekordbox, and it reads this file.
//  • Traktor NML: import.
//  • Serato crates (.crate files in _Serato_/Subcrates): import as playlists. Serato's cues
//    and grids live in the audio files' own tags (see tags.js).
//  • M3U8: export a playlist or a night's history.
// Everything here works on text and plain objects; main.js does the files and the library.
'use strict';
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { parseKey, keyText } = require('./tags.js');

// ---------------------------------------------------------------- a small XML reader

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENT[e.toLowerCase()] ?? m;
});
const escapeXml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/**
 * Parse XML into { name, attrs, children } nodes (text is ignored: these formats keep
 * everything in attributes). Tolerant: stops quietly at anything it can't follow.
 */
function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attrRe = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) {
    if (m[1]) {
      // Close the nearest open element of that name.
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === m[1]) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const node = { name: m[2], attrs: {}, children: [] };
      let a;
      attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[3]))) node.attrs[a[1]] = unescapeXml(a[2] ?? a[3] ?? '');
      stack[stack.length - 1].children.push(node);
      if (!m[4]) stack.push(node);
    }
  }
  return root;
}

const kids = (node, name) => (node ? node.children.filter((c) => c.name === name) : []);
const kid = (node, name) => node?.children.find((c) => c.name === name);
function findAll(node, name, out = []) {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n) || 0)).toString(16).padStart(2, '0');

// ---------------------------------------------------------------- the shape both importers produce
//
// { tracks: [{ file, title, artist, album, genre, year, comment, rating (0–5), bpm, key (0–23),
//              duration, plays, grid: { bpm, firstBeat, beatsPerBar, downbeat } | null,
//              cues: [{ index (0–7, or -1 for a memory cue), pos, name, color, loopEnd? }] }],
//   playlists: [{ name, files: [absolute paths] }] }

// ---------------------------------------------------------------- Rekordbox XML

/** "file://localhost/C:/Music/a%20b.mp3" → a path on this computer. */
function rekordboxPath(location) {
  let s = String(location || '');
  if (!s) return '';
  try {
    s = s.replace(/^file:\/\/localhost\//i, 'file:///');
    return fileURLToPath(s);
  } catch {
    try {
      const p = decodeURIComponent(s.replace(/^file:\/\/(localhost)?/i, ''));
      return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
    } catch {
      return '';
    }
  }
}

function parseRekordboxXml(text) {
  const root = parseXml(text);
  const dj = kid(root, 'DJ_PLAYLISTS');
  if (!dj) throw new Error('This isn’t a Rekordbox XML file (no DJ_PLAYLISTS in it).');
  const byId = new Map();
  const tracks = [];
  for (const t of kids(kid(dj, 'COLLECTION'), 'TRACK')) {
    const a = t.attrs;
    const file = rekordboxPath(a.Location);
    if (!file) continue;
    const tempos = kids(t, 'TEMPO').map((x) => ({ at: num(x.attrs.Inizio) ?? 0, bpm: num(x.attrs.Bpm), metro: x.attrs.Metro || '4/4', beat: parseInt(x.attrs.Battito, 10) || 1 })).filter((x) => x.bpm > 0);
    let grid = null;
    // A steady grid (one tempo, or several markers at the same tempo) is taken as it is.
    if (tempos.length && tempos.every((x) => Math.abs(x.bpm - tempos[0].bpm) < 0.05)) {
      const g = tempos[0];
      const period = 60 / g.bpm;
      const perBar = parseInt(g.metro, 10) || 4;
      let downbeat = g.at - (g.beat - 1) * period;
      while (downbeat < 0) downbeat += perBar * period;
      grid = { bpm: g.bpm, firstBeat: ((g.at % period) + period) % period, beatsPerBar: perBar === 3 ? 3 : 4, downbeat };
    }
    const cues = kids(t, 'POSITION_MARK').map((c) => {
      const ca = c.attrs;
      const pos = num(ca.Start);
      if (pos == null) return null;
      const type = parseInt(ca.Type, 10) || 0;
      const end = type === 4 ? num(ca.End) : null;
      const rgb = ca.Red != null ? `#${hex2(ca.Red)}${hex2(ca.Green)}${hex2(ca.Blue)}` : null;
      return { index: parseInt(ca.Num, 10), pos, name: ca.Name || '', color: rgb, loopEnd: end != null && end > pos ? end : null };
    }).filter(Boolean);
    const rating = num(a.Rating);
    const track = {
      file,
      title: a.Name || '',
      artist: a.Artist || '',
      album: a.Album || '',
      genre: a.Genre || '',
      year: parseInt(a.Year, 10) || null,
      comment: a.Comments || '',
      rating: rating == null ? null : Math.round(rating / 51),
      bpm: num(a.AverageBpm),
      key: parseKey(a.Tonality),
      duration: num(a.TotalTime),
      plays: parseInt(a.PlayCount, 10) || 0,
      grid,
      cues,
    };
    tracks.push(track);
    if (a.TrackID != null) byId.set(a.TrackID, track);
  }
  // Playlists: NODE Type="0" is a folder, Type="1" a playlist; its TRACK children carry Key = TrackID (KeyType 0) or the Location (KeyType 1).
  const playlists = [];
  const walk = (node, trail) => {
    for (const n of kids(node, 'NODE')) {
      const name = n.attrs.Name || 'Playlist';
      if (n.attrs.Type === '1') {
        const files = kids(n, 'TRACK').map((x) => (n.attrs.KeyType === '1' ? rekordboxPath(x.attrs.Key) : byId.get(x.attrs.Key)?.file)).filter(Boolean);
        playlists.push({ name: [...trail, name].join(' / '), files });
      } else walk(n, name === 'ROOT' ? trail : [...trail, name]);
    }
  };
  walk(kid(dj, 'PLAYLISTS') || { children: [] }, []);
  return { tracks, playlists };
}

const RB_KIND = { '.mp3': 'MP3 File', '.m4a': 'M4A File', '.aac': 'M4A File', '.wav': 'WAV File', '.flac': 'FLAC File', '.aif': 'AIFF File', '.aiff': 'AIFF File', '.ogg': 'OGG File', '.opus': 'OGG File' };

function rekordboxLocation(file) {
  const url = pathToFileURL(file).href; // file:///C:/… or file:///home/…
  return url.replace(/^file:\/\/\//, 'file://localhost/');
}

function hexToRgb(color) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color || '');
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [40, 226, 20];
}

/**
 * Build a Rekordbox XML collection. `tracks`: library tracks (our own shape);
 * `playlists`: [{ name, trackIds }]. `beatAt(track, beats)`: seconds of a beat count from a
 * cue, for loop cues' ends.
 */
function buildRekordboxXml(tracks, playlists, { version = '0.5.0' } = {}) {
  const ids = new Map();
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<DJ_PLAYLISTS Version="1.0.0">');
  out.push(`  <PRODUCT Name="OscarDJ" Version="${escapeXml(version)}" Company="OscarDJ"/>`);
  out.push(`  <COLLECTION Entries="${tracks.length}">`);
  tracks.forEach((t, i) => {
    const id = i + 1;
    ids.set(t.id, id);
    const ext = path.extname(t.file).toLowerCase();
    const attrs = {
      TrackID: id,
      Name: t.title || path.basename(t.file, ext),
      Artist: t.artist || '',
      Album: t.album || '',
      Genre: t.genre || '',
      Kind: RB_KIND[ext] || 'MP3 File',
      TotalTime: Math.round(t.duration || 0),
      Year: t.year || '',
      AverageBpm: t.bpm ? Number(t.bpm).toFixed(2) : '0.00',
      DateAdded: (t.addedAt || '').slice(0, 10),
      Comments: t.comment || '',
      PlayCount: t.plays || 0,
      Rating: Math.max(0, Math.min(5, Math.round(t.rating || 0))) * 51,
      Location: rekordboxLocation(t.file),
      Tonality: keyText(t.key),
    };
    out.push(`    <TRACK ${Object.entries(attrs).map(([k, v]) => `${k}="${escapeXml(v)}"`).join(' ')}>`);
    if (t.bpm > 0 && t.beatOffset != null) {
      const period = 60 / t.bpm;
      const perBar = t.beatsPerBar === 3 ? 3 : 4;
      const first = ((t.beatOffset % period) + period) % period;
      const down = t.downbeat ?? first;
      const battito = ((((Math.round((first - down) / period)) % perBar) + perBar) % perBar) + 1;
      out.push(`      <TEMPO Inizio="${first.toFixed(3)}" Bpm="${Number(t.bpm).toFixed(2)}" Metro="${perBar}/4" Battito="${battito}"/>`);
    }
    (t.cues || []).forEach((pos, n) => {
      if (pos == null || n > 7) return;
      const info = t.cueInfo?.[n] || {};
      const [r, g, b] = hexToRgb(info.color || DEFAULT_CUE_COLORS[n]);
      const loop = info.loop && t.bpm ? ` End="${(pos + (info.loop * 60) / t.bpm).toFixed(3)}"` : '';
      out.push(`      <POSITION_MARK Name="${escapeXml(info.name || '')}" Type="${loop ? 4 : 0}" Start="${Number(pos).toFixed(3)}"${loop} Num="${n}" Red="${r}" Green="${g}" Blue="${b}"/>`);
    });
    out.push('    </TRACK>');
  });
  out.push('  </COLLECTION>');
  out.push('  <PLAYLISTS>');
  out.push(`    <NODE Type="0" Name="ROOT" Count="${playlists.length}">`);
  for (const p of playlists) {
    const keys = p.trackIds.map((id) => ids.get(id)).filter(Boolean);
    out.push(`      <NODE Name="${escapeXml(p.name)}" Type="1" KeyType="0" Entries="${keys.length}">`);
    for (const k of keys) out.push(`        <TRACK Key="${k}"/>`);
    out.push('      </NODE>');
  }
  out.push('    </NODE>');
  out.push('  </PLAYLISTS>');
  out.push('</DJ_PLAYLISTS>');
  return out.join('\n') + '\n';
}

const DEFAULT_CUE_COLORS = ['#ff5c6c', '#42d392', '#8b7bff', '#ffd24d', '#ff9f43', '#2ec5ff', '#ff6bd6', '#a3e635'];

// ---------------------------------------------------------------- Traktor NML

/** LOCATION DIR="/:Users/:me/:" FILE="a.mp3" VOLUME="C:" → a path. */
function traktorPath(volume, dir, file) {
  const d = String(dir || '').split('/:').filter(Boolean).join('/');
  const p = `/${d ? `${d}/` : ''}${file || ''}`;
  return /^[A-Za-z]:$/.test(volume || '') ? `${volume}${p}` : p;
}

function parseTraktorNml(text) {
  const root = parseXml(text);
  const nml = kid(root, 'NML');
  if (!nml) throw new Error('This isn’t a Traktor collection (no NML in it).');
  const tracks = [];
  const byKey = new Map();
  for (const e of kids(kid(nml, 'COLLECTION'), 'ENTRY')) {
    const loc = kid(e, 'LOCATION');
    if (!loc) continue;
    const file = traktorPath(loc.attrs.VOLUME, loc.attrs.DIR, loc.attrs.FILE);
    const info = kid(e, 'INFO')?.attrs || {};
    const bpm = num(kid(e, 'TEMPO')?.attrs.BPM);
    const mk = kid(e, 'MUSICAL_KEY')?.attrs.VALUE;
    let key = mk != null && +mk >= 0 && +mk < 24 ? +mk : parseKey(info.KEY);
    if (key == null) key = null;
    const cueNodes = kids(e, 'CUE_V2');
    const gridMark = cueNodes.find((c) => c.attrs.TYPE === '4');
    let grid = null;
    if (bpm > 0 && gridMark) {
      const period = 60 / bpm;
      const at = (num(gridMark.attrs.START) || 0) / 1000;
      grid = { bpm, firstBeat: ((at % period) + period) % period, beatsPerBar: 4, downbeat: at };
    }
    const cues = cueNodes.filter((c) => c.attrs.TYPE !== '4').map((c) => {
      const pos = (num(c.attrs.START) || 0) / 1000;
      const len = (num(c.attrs.LEN) || 0) / 1000;
      return { index: parseInt(c.attrs.HOTCUE, 10), pos, name: c.attrs.NAME === 'n.n.' ? '' : c.attrs.NAME || '', color: null, loopEnd: c.attrs.TYPE === '5' && len > 0 ? pos + len : null };
    });
    const track = {
      file,
      title: e.attrs.TITLE || '',
      artist: e.attrs.ARTIST || '',
      album: kid(e, 'ALBUM')?.attrs.TITLE || '',
      genre: info.GENRE || '',
      year: parseInt(String(info.RELEASE_DATE || '').slice(0, 4), 10) || null,
      comment: info.COMMENT || '',
      rating: info.RANKING != null ? Math.round((num(info.RANKING) || 0) / 51) : null,
      bpm,
      key,
      duration: num(info.PLAYTIME_FLOAT) ?? num(info.PLAYTIME),
      plays: parseInt(info.PLAYCOUNT, 10) || 0,
      grid,
      cues,
    };
    tracks.push(track);
    byKey.set(`${loc.attrs.VOLUME || ''}${loc.attrs.DIR || ''}${loc.attrs.FILE || ''}`, track);
  }
  const playlists = [];
  const walk = (node, trail) => {
    for (const n of kids(node, 'NODE')) {
      const name = n.attrs.NAME || 'Playlist';
      if (n.attrs.TYPE === 'PLAYLIST') {
        const files = findAll(n, 'PRIMARYKEY').map((k) => byKey.get(k.attrs.KEY)?.file).filter(Boolean);
        if (!name.startsWith('_')) playlists.push({ name: [...trail, name].join(' / '), files }); // _LOOPS, _RECORDINGS are Traktor's own
      } else {
        const sub = kid(n, 'SUBNODES');
        if (sub) walk(sub, name === '$ROOT' ? trail : [...trail, name]);
      }
    }
  };
  walk(kid(nml, 'PLAYLISTS') || { children: [] }, []);
  return { tracks, playlists };
}

// ---------------------------------------------------------------- Serato crates

/**
 * A .crate file: tagged chunks (4-char name, 32-bit length). Each 'otrk' holds a 'ptrk' with
 * the track's path in UTF-16BE, relative to the drive the crate is on.
 * Returns the paths as written (no leading slash or drive).
 */
function parseSeratoCrate(buf) {
  const files = [];
  let o = 0;
  while (o + 8 <= buf.length) {
    const tag = buf.toString('latin1', o, o + 4);
    const len = buf.readUInt32BE(o + 4);
    const body = buf.subarray(o + 8, o + 8 + len);
    if (tag === 'otrk') {
      let p = 0;
      while (p + 8 <= body.length) {
        const t = body.toString('latin1', p, p + 4);
        const l = body.readUInt32BE(p + 4);
        if (t === 'ptrk') {
          const raw = Buffer.from(body.subarray(p + 8, p + 8 + (l & ~1)));
          raw.swap16();
          files.push(raw.toString('utf16le'));
        }
        p += 8 + l;
      }
    }
    o += 8 + len;
  }
  return files;
}

/** A crate's display name from its file name: "House%%Deep.crate" → "House / Deep". */
const seratoCrateName = (file) => path.basename(file, '.crate').split('%%').join(' / ');

/** Where a crate's relative path points: the same drive as the _Serato_ folder it came from. */
function seratoTrackPath(rel, seratoDir) {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const root = path.parse(path.resolve(seratoDir)).root; // "/" or "C:\\"
  return path.join(root, clean);
}

// ---------------------------------------------------------------- M3U

function buildM3u(tracks) {
  const lines = ['#EXTM3U'];
  for (const t of tracks) {
    lines.push(`#EXTINF:${Math.round(t.duration || 0)},${t.artist ? `${t.artist} - ` : ''}${t.title || ''}`);
    lines.push(t.file);
  }
  return lines.join('\n') + '\n';
}

module.exports = { parseXml, parseRekordboxXml, buildRekordboxXml, rekordboxPath, parseTraktorNml, traktorPath, parseSeratoCrate, seratoCrateName, seratoTrackPath, buildM3u };
