// File tags, with no dependencies.
// Reads: ID3v2.2–2.4 and ID3v1 (MP3, and the ID3 chunk of WAV / AIFF), Vorbis comments (FLAC,
// Ogg, Opus) and MP4 atoms (M4A): title, artist, album, genre, year, BPM, key, comment, rating,
// length, and the cue points and beat grid Serato keeps in the file.
// Writes: MP3 (ID3v2.3 / 2.4, every other frame kept as it was) and FLAC (Vorbis comments),
// to a temporary file that then replaces the original.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MAX_TAG = 24 * 1024 * 1024; // cover art can be big; past this we stop reading

// ---------------------------------------------------------------- keys and ratings

const PITCH = { C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, FB: 4, 'E#': 5, F: 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11, CB: 11, 'B#': 0 };
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** A key as text ("Am", "8A", "F#m", "Db major", "6m", "10d") → 0–11 major / 12–23 minor, or null. */
function parseKey(text) {
  if (text == null) return null;
  const s = String(text).trim();
  if (!s) return null;
  // Camelot: 1A–12B (A = minor).
  let m = /^(\d{1,2})\s*([ABab])$/.exec(s);
  if (m && +m[1] >= 1 && +m[1] <= 12) {
    const major = [...Array(12).keys()].find((p) => ((p * 7 + 7) % 12) + 1 === +m[1]);
    return m[2].toUpperCase() === 'B' ? major : 12 + ((major + 9) % 12);
  }
  // Open Key: 1d–12d (major), 1m–12m (minor).
  m = /^(\d{1,2})\s*([dm])$/.exec(s);
  if (m && +m[1] >= 1 && +m[1] <= 12) {
    const major = ((+m[1] - 1) * 7) % 12;
    return m[2] === 'd' ? major : 12 + ((major + 9) % 12);
  }
  // Names: "A", "Am", "A minor", "F#m", "Bbmaj", "Dbm"…
  m = /^([A-Ga-g])\s*([#♯b♭]?)\s*(m(?!aj)|min(?:or)?|maj(?:or)?|M)?$/.exec(s.replace(/\s+/g, ' ').replace(/ (minor|major|min|maj)$/i, '$1'));
  if (m) {
    const acc = m[2] === '♯' ? '#' : m[2] === '♭' ? 'B' : m[2].toUpperCase();
    const p = PITCH[m[1].toUpperCase() + acc];
    if (p == null) return null;
    const minor = m[3] && /^(m|min|minor)$/i.test(m[3]) && m[3] !== 'M';
    return minor ? 12 + p : p;
  }
  return null;
}

/** 0–23 → "Am" / "F#" ('' when unknown). */
const keyText = (key) => (key != null && key >= 0 ? NAMES[key % 12] + (key >= 12 ? 'm' : '') : '');

const popmToStars = (b) => (b <= 0 ? 0 : b < 32 ? 1 : b < 96 ? 2 : b < 160 ? 3 : b < 224 ? 4 : 5);
const starsToPopm = (s) => [0, 1, 64, 128, 196, 255][Math.max(0, Math.min(5, Math.round(s || 0)))];

// ---------------------------------------------------------------- small helpers

const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
function toSyncsafe(n) {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}
function removeUnsync(b) {
  const out = Buffer.alloc(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    out[n++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return out.subarray(0, n);
}

/** Decode ID3 text in encoding `enc`, up to its terminator. Returns [text, bytes used]. */
function id3Text(b, enc, terminated = false) {
  const wide = enc === 1 || enc === 2;
  let end = b.length;
  if (terminated) {
    end = -1;
    for (let i = 0; i + (wide ? 1 : 0) < b.length; i += wide ? 2 : 1) {
      if (b[i] === 0 && (!wide || b[i + 1] === 0)) {
        end = i;
        break;
      }
    }
    if (end < 0) end = b.length;
  }
  const raw = b.subarray(0, end);
  let text;
  if (enc === 0) text = raw.toString('latin1');
  else if (enc === 3) text = raw.toString('utf8');
  else {
    let body = raw;
    let be = enc === 2;
    if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) body = body.subarray(2);
    else if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
      body = body.subarray(2);
      be = true;
    }
    if (be) {
      const sw = Buffer.from(body.subarray(0, body.length & ~1));
      sw.swap16();
      text = sw.toString('utf16le');
    } else text = body.subarray(0, body.length & ~1).toString('utf16le');
  }
  return [text.replace(/\0+$/, ''), Math.min(b.length, end + (wide ? 2 : 1))];
}

const ID3V1_GENRES = ['Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise', 'AlternRock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychedelic', 'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock'];
const cleanGenre = (g) => String(g || '').replace(/^\((\d+)\)$/, (_m, n) => ID3V1_GENRES[+n] || '').replace(/^(\d+)$/, (_m, n) => ID3V1_GENRES[+n] || n).trim();

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const n = fs.readSync(fd, b, 0, len, pos);
  return n < len ? b.subarray(0, n) : b;
}

// ---------------------------------------------------------------- Serato data kept in tags

/** "Serato Markers2": hot cues (index, position, colour, name) and saved loops. */
function parseSeratoMarkers2(data) {
  const out = { cues: [], loops: [] };
  try {
    let b = data;
    if (b[0] === 1 && b[1] === 1) b = b.subarray(2);
    const dec = Buffer.from(b.toString('latin1').replace(/[^A-Za-z0-9+/]/g, ''), 'base64');
    let o = dec[0] === 1 && dec[1] === 1 ? 2 : 0;
    while (o < dec.length) {
      const z = dec.indexOf(0, o);
      if (z < 0 || z === o) break;
      const name = dec.toString('latin1', o, z);
      const len = dec.readUInt32BE(z + 1);
      const e = dec.subarray(z + 5, z + 5 + len);
      o = z + 5 + len;
      if (name === 'CUE' && e.length >= 12) {
        out.cues.push({ index: e[1], pos: e.readUInt32BE(2) / 1000, color: `#${e.toString('hex', 7, 10)}`, name: e.subarray(12).toString('utf8').replace(/\0.*$/s, '') });
      } else if (name === 'LOOP' && e.length >= 20) {
        out.loops.push({ index: e[1], start: e.readUInt32BE(2) / 1000, end: e.readUInt32BE(6) / 1000, name: e.subarray(20).toString('utf8').replace(/\0.*$/s, '') });
      }
    }
  } catch {}
  return out;
}

/** "Serato BeatGrid": a steady grid is one marker, { first beat (s), bpm }. Grids with several markers are left to our own analysis. */
function parseSeratoBeatGrid(data) {
  try {
    if (data.length < 6 + 8) return null;
    const count = data.readUInt32BE(2);
    if (count !== 1) return null;
    const pos = data.readFloatBE(6);
    const bpm = data.readFloatBE(10);
    return bpm > 30 && bpm < 400 && pos >= 0 ? { firstBeat: pos, bpm } : null;
  } catch {
    return null;
  }
}

/** FLAC / MP4 wrap the same payloads in base64 with a small header naming them. */
function unwrapSerato(text, name) {
  try {
    const dec = Buffer.from(String(text).replace(/[^A-Za-z0-9+/]/g, ''), 'base64');
    const at = dec.indexOf(Buffer.from(`${name}\0`, 'latin1'));
    return at < 0 ? null : dec.subarray(at + name.length + 1);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- ID3

/** Parse an ID3v2 tag in `b` (starting at "ID3"). Returns { major, flags, size (whole tag incl. header), frames: [{ id, flags, data }] }. */
function parseId3(b) {
  if (b.length < 10 || b.toString('latin1', 0, 3) !== 'ID3') return null;
  const major = b[3];
  if (major < 2 || major > 4) return null;
  const flags = b[5];
  const size = syncsafe(b, 6);
  let body = b.subarray(10, 10 + size);
  if (major < 4 && flags & 0x80) body = removeUnsync(body);
  let o = 0;
  if (major >= 3 && flags & 0x40 && body.length >= 4) o = major === 4 ? syncsafe(body, 0) : 4 + body.readUInt32BE(0); // extended header
  const frames = [];
  const idLen = major === 2 ? 3 : 4;
  while (o + idLen + (major === 2 ? 3 : 6) <= body.length) {
    const id = body.toString('latin1', o, o + idLen);
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    let len;
    let fflags = 0;
    if (major === 2) {
      len = (body[o + 3] << 16) | (body[o + 4] << 8) | body[o + 5];
      o += 6;
    } else {
      len = major === 4 ? syncsafe(body, o + 4) : body.readUInt32BE(o + 4);
      fflags = body.readUInt16BE(o + 8);
      o += 10;
    }
    if (len <= 0 || o + len > body.length) break;
    frames.push({ id, flags: fflags, data: body.subarray(o, o + len) });
    o += len;
  }
  return { major, flags, size: size + 10 + (flags & 0x10 ? 10 : 0), frames };
}

const V22 = { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', TCO: 'TCON', TYE: 'TYER', TBP: 'TBPM', TKE: 'TKEY', COM: 'COMM', POP: 'POPM', GEO: 'GEOB' };

/** A frame's content, ready to read: v2.4 frames may carry their own unsynchronisation or a data-length prefix. */
function frameBody(tag, f) {
  let d = f.data;
  if (tag.major === 4) {
    if (f.flags & 0x0001) d = d.subarray(4); // data length indicator
    if (f.flags & 0x0002) d = removeUnsync(d);
    if (f.flags & 0x000c) return null; // compressed or encrypted
  } else if (tag.major === 3 && f.flags & 0x00c0) return null;
  return d;
}

function tagsFromId3(tag) {
  const t = {};
  for (const f of tag.frames) {
    const id = tag.major === 2 ? V22[f.id] : f.id;
    const d = frameBody(tag, f);
    if (!id || !d || !d.length) continue;
    if (id[0] === 'T' && id !== 'TXXX') {
      const text = id3Text(d.subarray(1), d[0])[0].split('\0')[0].trim();
      if (id === 'TIT2') t.title = text;
      else if (id === 'TPE1') t.artist = text;
      else if (id === 'TALB') t.album = text;
      else if (id === 'TCON') t.genre = cleanGenre(text);
      else if (id === 'TYER' || id === 'TDRC') t.year = parseInt(text, 10) || undefined;
      else if (id === 'TBPM') t.bpm = parseFloat(text.replace(',', '.')) || undefined;
      else if (id === 'TKEY') t.keyText = text;
    } else if (id === 'TXXX') {
      const [desc, used] = id3Text(d.subarray(1), d[0], true);
      const value = id3Text(d.subarray(1 + used), d[0])[0];
      if (/^(initialkey|key)$/i.test(desc) && !t.keyText) t.keyText = value;
    } else if (id === 'COMM') {
      const [desc, used] = id3Text(d.subarray(4), d[0], true);
      const text = id3Text(d.subarray(4 + used), d[0])[0];
      if (!desc && text) t.comment = text;
      else if (!t.comment && text && !/^iTun|^Serato/i.test(desc)) t.comment = text;
    } else if (id === 'POPM') {
      const z = d.indexOf(0);
      if (z >= 0 && z + 1 < d.length) t.rating = popmToStars(d[z + 1]);
    } else if (id === 'GEOB') {
      const enc = d[0];
      let o = 1;
      o += id3Text(d.subarray(o), 0, true)[1]; // mime
      o += id3Text(d.subarray(o), enc, true)[1]; // file name
      const [desc, used] = id3Text(d.subarray(o), enc, true);
      const data = d.subarray(o + used);
      if (desc === 'Serato Markers2') t.serato = { ...(t.serato || {}), ...parseSeratoMarkers2(data) };
      else if (desc === 'Serato BeatGrid') t.serato = { ...(t.serato || {}), grid: parseSeratoBeatGrid(data) };
    }
  }
  return t;
}

const MP3_BITRATES = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** MP3 length from the first frame: the Xing / Info frame count when there is one, else size ÷ bitrate. */
function mp3Duration(fd, offset, fileSize) {
  const b = readAt(fd, offset, 4096);
  for (let i = 0; i + 4 < b.length; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const ver = (b[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (b[i + 1] >> 1) & 3; // 1 = layer III
    const br = (b[i + 2] >> 4) & 15;
    const sr = (b[i + 2] >> 2) & 3;
    if (ver === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) continue;
    const rate = MP3_RATES[ver][sr];
    const kbps = MP3_BITRATES[ver === 3 ? 1 : 2][br];
    const mono = ((b[i + 3] >> 6) & 3) === 3;
    const side = ver === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
    const x = i + 4 + side;
    const mark = b.toString('latin1', x, x + 4);
    if ((mark === 'Xing' || mark === 'Info') && b.readUInt32BE(x + 4) & 1) {
      const frames = b.readUInt32BE(x + 8);
      return (frames * (ver === 3 ? 1152 : 576)) / rate;
    }
    return ((fileSize - offset - i) * 8) / (kbps * 1000);
  }
  return undefined;
}

// ---------------------------------------------------------------- Vorbis comments (FLAC, Ogg, Opus)

function parseVorbisComments(b) {
  const out = [];
  try {
    let o = 0;
    const vendorLen = b.readUInt32LE(o);
    const vendor = b.toString('utf8', o + 4, o + 4 + vendorLen);
    o += 4 + vendorLen;
    const n = b.readUInt32LE(o);
    o += 4;
    for (let i = 0; i < n && o + 4 <= b.length; i++) {
      const len = b.readUInt32LE(o);
      o += 4;
      if (o + len > b.length) break;
      const s = b.toString('utf8', o, o + len);
      o += len;
      const eq = s.indexOf('=');
      if (eq > 0) out.push([s.slice(0, eq), s.slice(eq + 1)]);
    }
    return { vendor, comments: out };
  } catch {
    return { vendor: '', comments: out };
  }
}

function tagsFromVorbis(comments) {
  const t = {};
  const get = (...names) => {
    for (const n of names) {
      const hit = comments.find(([k]) => k.toUpperCase() === n);
      if (hit && hit[1].trim()) return hit[1].trim();
    }
  };
  t.title = get('TITLE');
  t.artist = get('ARTIST');
  t.album = get('ALBUM');
  t.genre = get('GENRE');
  t.year = parseInt(get('DATE', 'YEAR') || '', 10) || undefined;
  t.bpm = parseFloat((get('BPM', 'TEMPO') || '').replace(',', '.')) || undefined;
  t.keyText = get('INITIALKEY', 'KEY');
  t.comment = get('COMMENT', 'DESCRIPTION');
  const r = parseFloat(get('RATING') || '');
  if (r > 0) t.rating = r > 5 ? Math.round(r / 20) : Math.round(r);
  const m2 = get('SERATO_MARKERS_V2');
  const bg = get('SERATO_BEATGRID');
  if (m2) {
    const data = unwrapSerato(m2, 'Serato Markers2');
    if (data) t.serato = { ...(t.serato || {}), ...parseSeratoMarkers2(data) };
  }
  if (bg) {
    const data = unwrapSerato(bg, 'Serato BeatGrid');
    if (data) t.serato = { ...(t.serato || {}), grid: parseSeratoBeatGrid(data) };
  }
  return t;
}

/** FLAC metadata blocks: [{ type, data }], and where the audio starts. */
function flacBlocks(fd, start) {
  const blocks = [];
  let o = start + 4;
  for (;;) {
    const h = readAt(fd, o, 4);
    if (h.length < 4) return null;
    const last = !!(h[0] & 0x80);
    const type = h[0] & 0x7f;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    if (len > MAX_TAG) return null;
    blocks.push({ type, data: readAt(fd, o + 4, len) });
    o += 4 + len;
    if (last) break;
  }
  return { blocks, audioStart: o };
}

// ---------------------------------------------------------------- MP4

function mp4Tags(fd, size) {
  const t = {};
  // Walk the top-level atoms to find moov (it may sit after the audio).
  let o = 0;
  let moov = null;
  while (o + 8 <= size) {
    const h = readAt(fd, o, 16);
    if (h.length < 8) break;
    let len = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let head = 8;
    if (len === 1 && h.length >= 16) {
      len = Number(h.readBigUInt64BE(8));
      head = 16;
    } else if (len === 0) len = size - o;
    if (len < head) break;
    if (type === 'moov') {
      if (len > MAX_TAG) return t;
      moov = readAt(fd, o + head, len - head);
      break;
    }
    o += len;
  }
  if (!moov) return t;
  const children = (b, skip = 0) => {
    const out = [];
    let p = skip;
    while (p + 8 <= b.length) {
      const len = b.readUInt32BE(p);
      if (len < 8 || p + len > b.length) break;
      out.push({ type: b.toString('latin1', p + 4, p + 8), data: b.subarray(p + 8, p + len) });
      p += len;
    }
    return out;
  };
  const find = (list, type) => list.find((a) => a.type === type)?.data;
  const top = children(moov);
  const mvhd = find(top, 'mvhd');
  if (mvhd) {
    const v1 = mvhd[0] === 1;
    const scale = mvhd.readUInt32BE(v1 ? 20 : 12);
    const dur = v1 ? Number(mvhd.readBigUInt64BE(24)) : mvhd.readUInt32BE(16);
    if (scale) t.duration = dur / scale;
  }
  const udta = find(top, 'udta');
  const meta = udta && find(children(udta), 'meta');
  const ilst = meta && find(children(meta, 4), 'ilst');
  if (!ilst) return t;
  for (const item of children(ilst)) {
    const kids = children(item.data);
    const data = find(kids, 'data');
    if (!data || data.length < 8) continue;
    const kind = data.readUInt32BE(0);
    const payload = data.subarray(8);
    const text = () => payload.toString('utf8').trim();
    const id = item.type;
    if (id === '\xa9nam') t.title = text();
    else if (id === '\xa9ART') t.artist = text();
    else if (id === '\xa9alb') t.album = text();
    else if (id === '\xa9gen') t.genre = text();
    else if (id === 'gnre' && payload.length >= 2) t.genre = ID3V1_GENRES[payload.readUInt16BE(0) - 1] || t.genre;
    else if (id === '\xa9day') t.year = parseInt(text(), 10) || undefined;
    else if (id === '\xa9cmt') t.comment = text();
    else if (id === 'tmpo' && payload.length >= 2) t.bpm = payload.readUInt16BE(0) || undefined;
    else if (id === '----') {
      const name = find(kids, 'name')?.subarray(4).toString('utf8') || '';
      if (/^(initialkey|key)$/i.test(name) && kind === 1) t.keyText = text();
      else if (/^bpm$/i.test(name) && kind === 1) t.bpm = parseFloat(text()) || t.bpm;
      else if (name === 'markersv2') {
        const d = unwrapSerato(payload.toString('latin1'), 'Serato Markers2');
        if (d) t.serato = { ...(t.serato || {}), ...parseSeratoMarkers2(d) };
      } else if (name === 'beatgrid') {
        const d = unwrapSerato(payload.toString('latin1'), 'Serato BeatGrid');
        if (d) t.serato = { ...(t.serato || {}), grid: parseSeratoBeatGrid(d) };
      }
    }
  }
  return t;
}

// ---------------------------------------------------------------- reading

/**
 * Read a file's tags. Returns { title, artist, album, genre, year, bpm, key (0–23), comment,
 * rating (0–5), duration (s), serato: { cues, loops, grid } } with only what was found.
 * Never throws: an unreadable file gives {}.
 */
function readTags(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const head = readAt(fd, 0, 12);
    let t = {};
    let audioStart = 0;
    // A leading ID3v2 tag (MP3, and now and then in front of FLAC).
    if (head.toString('latin1', 0, 3) === 'ID3') {
      const total = syncsafe(head, 6) + 10;
      if (total <= MAX_TAG) {
        const tag = parseId3(readAt(fd, 0, total));
        if (tag) {
          t = tagsFromId3(tag);
          audioStart = tag.size;
        }
      } else audioStart = total;
    }
    const magic = audioStart ? readAt(fd, audioStart, 12) : head;
    const ext = path.extname(file).toLowerCase();
    if (magic.toString('latin1', 0, 4) === 'fLaC') {
      const f = flacBlocks(fd, audioStart);
      if (f) {
        const info = f.blocks.find((b) => b.type === 0)?.data;
        if (info && info.length >= 18) {
          const rate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4);
          const samples = (info[13] & 0x0f) * 2 ** 32 + info.readUInt32BE(14);
          if (rate && samples) t.duration = samples / rate;
        }
        const vc = f.blocks.find((b) => b.type === 4)?.data;
        if (vc) t = { ...t, ...tagsFromVorbis(parseVorbisComments(vc).comments) };
      }
    } else if (magic.toString('latin1', 0, 4) === 'OggS') {
      const b = readAt(fd, 0, Math.min(size, 512 * 1024));
      let at = b.indexOf(Buffer.from('\x03vorbis', 'latin1'));
      let skip = 7;
      if (at < 0) {
        at = b.indexOf(Buffer.from('OpusTags', 'latin1'));
        skip = 8;
      }
      if (at >= 0) t = { ...t, ...tagsFromVorbis(parseVorbisComments(b.subarray(at + skip)).comments) };
    } else if (magic.toString('latin1', 4, 8) === 'ftyp') {
      t = { ...t, ...mp4Tags(fd, size) };
    } else if (magic.toString('latin1', 0, 4) === 'RIFF' || magic.toString('latin1', 0, 4) === 'FORM') {
      // WAV / AIFF: chunks; an 'id3 ' / 'ID3 ' chunk holds an ID3v2 tag, 'fmt ' + 'data' give the length.
      const riff = magic.toString('latin1', 0, 4) === 'RIFF';
      let o = 12;
      let byteRate = 0;
      for (let i = 0; i < 64 && o + 8 <= size; i++) {
        const h = readAt(fd, o, 8);
        if (h.length < 8) break;
        const id = h.toString('latin1', 0, 4);
        const len = riff ? h.readUInt32LE(4) : h.readUInt32BE(4);
        if (riff && id === 'fmt ') byteRate = readAt(fd, o + 8, 16).readUInt32LE(8);
        else if (riff && id === 'data' && byteRate) t.duration = len / byteRate;
        else if (id.toLowerCase() === 'id3 ' && len <= MAX_TAG) {
          const tag = parseId3(readAt(fd, o + 8, len));
          if (tag) t = { ...t, ...tagsFromId3(tag) };
        }
        o += 8 + len + (len & 1);
      }
    } else if (ext === '.mp3' || audioStart) {
      t.duration = mp3Duration(fd, audioStart, size);
      if (!t.title && size > 128) {
        const v1 = readAt(fd, size - 128, 128);
        if (v1.toString('latin1', 0, 3) === 'TAG') {
          const s = (a, b) => v1.toString('latin1', a, b).replace(/\0.*$/s, '').trim();
          t.title = s(3, 33) || undefined;
          t.artist = t.artist || s(33, 63) || undefined;
          t.album = t.album || s(63, 93) || undefined;
          t.year = t.year || parseInt(s(93, 97), 10) || undefined;
          t.genre = t.genre || ID3V1_GENRES[v1[127]] || undefined;
        }
      }
    }
    if (t.keyText != null) {
      const k = parseKey(t.keyText);
      if (k != null) t.key = k;
      delete t.keyText;
    }
    for (const k of Object.keys(t)) if (t[k] === undefined || t[k] === '' || (typeof t[k] === 'number' && !Number.isFinite(t[k]))) delete t[k];
    return t;
  } catch {
    return {};
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch {}
  }
}

// ---------------------------------------------------------------- writing

function id3TextFrame(major, id, text) {
  const body = major === 4 ? Buffer.concat([Buffer.from([3]), Buffer.from(String(text), 'utf8')]) : Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(String(text), 'utf16le')]);
  return { id, flags: 0, data: body };
}

function serializeId3(major, frames) {
  const parts = [];
  for (const f of frames) {
    const h = Buffer.alloc(10);
    h.write(f.id, 0, 4, 'latin1');
    if (major === 4) toSyncsafe(f.data.length).copy(h, 4);
    else h.writeUInt32BE(f.data.length, 4);
    h.writeUInt16BE(f.flags || 0, 8);
    parts.push(h, f.data);
  }
  const padding = Buffer.alloc(2048);
  const body = Buffer.concat([...parts, padding]);
  const head = Buffer.alloc(10);
  head.write('ID3', 0, 3, 'latin1');
  head[3] = major;
  head[4] = 0;
  head[5] = 0;
  toSyncsafe(body.length).copy(head, 6);
  return Buffer.concat([head, body]);
}

/** Copy `file` from byte `from` onto the end of the open `out` descriptor. */
function copyRest(file, from, out) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = from;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      fs.writeSync(out, buf, 0, n);
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function replaceFile(file, write) {
  const tmp = `${file}.oscardj-tmp`;
  const out = fs.openSync(tmp, 'w');
  try {
    write(out);
    fs.fsyncSync(out);
  } catch (err) {
    fs.closeSync(out);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.closeSync(out);
  fs.renameSync(tmp, file);
}

/**
 * Write tags into the file: { title, artist, album, genre, year, bpm, key (0–23), comment, rating }.
 * Only the fields given are touched; everything else in the tag stays. MP3 and FLAC only.
 */
function writeTags(file, fields) {
  const fd = fs.openSync(file, 'r');
  let head;
  try {
    head = readAt(fd, 0, 12);
  } finally {
    fs.closeSync(fd);
  }
  const ext = path.extname(file).toLowerCase();
  const isId3 = head.toString('latin1', 0, 3) === 'ID3';
  if (head.toString('latin1', 0, 4) === 'fLaC') return writeFlac(file, fields);
  if (ext !== '.mp3') throw new Error('Tags can be written to MP3 and FLAC files.');

  let major = 3;
  let frames = [];
  let audioStart = 0;
  if (isId3) {
    const total = syncsafe(head, 6) + 10;
    if (total > MAX_TAG) throw new Error('This file’s tag is too large to rewrite safely.');
    const rfd = fs.openSync(file, 'r');
    let tag;
    try {
      tag = parseId3(readAt(rfd, 0, total + 10));
    } finally {
      fs.closeSync(rfd);
    }
    if (!tag) throw new Error('This file’s tag couldn’t be read, so it was left alone.');
    if (tag.major === 2) throw new Error('This file has an old ID3v2.2 tag; re-tag it in a tag editor first.');
    major = tag.major;
    frames = tag.frames.map((f) => ({ id: f.id, flags: f.flags, data: Buffer.from(f.data) }));
    audioStart = tag.size;
  }
  const drop = (pred) => (frames = frames.filter((f) => !pred(f)));
  const setText = (id, value) => {
    drop((f) => f.id === id);
    if (value != null && value !== '') frames.push(id3TextFrame(major, id, value));
  };
  if ('title' in fields) setText('TIT2', fields.title);
  if ('artist' in fields) setText('TPE1', fields.artist);
  if ('album' in fields) setText('TALB', fields.album);
  if ('genre' in fields) setText('TCON', fields.genre);
  if ('year' in fields) {
    drop((f) => f.id === 'TYER' || f.id === 'TDRC');
    if (fields.year) frames.push(id3TextFrame(major, major === 4 ? 'TDRC' : 'TYER', fields.year));
  }
  if ('bpm' in fields) setText('TBPM', fields.bpm ? String(Math.round(fields.bpm * 100) / 100) : '');
  if ('key' in fields) setText('TKEY', keyText(fields.key));
  if ('comment' in fields) {
    // The plain comment (no description); iTunes' and others' described comments stay.
    drop((f) => f.id === 'COMM' && (() => {
      try {
        return id3Text(f.data.subarray(4), f.data[0], true)[0] === '';
      } catch {
        return false;
      }
    })());
    if (fields.comment) {
      const enc = major === 4 ? 3 : 1;
      const text = major === 4 ? Buffer.from(fields.comment, 'utf8') : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(fields.comment, 'utf16le')]);
      const desc = major === 4 ? Buffer.from([0]) : Buffer.from([0xff, 0xfe, 0, 0]);
      frames.push({ id: 'COMM', flags: 0, data: Buffer.concat([Buffer.from([enc]), Buffer.from('eng', 'latin1'), desc, text]) });
    }
  }
  if ('rating' in fields) {
    const old = frames.find((f) => f.id === 'POPM');
    drop((f) => f.id === 'POPM');
    if (fields.rating > 0) {
      const z = old ? old.data.indexOf(0) : -1;
      const email = z > 0 ? old.data.subarray(0, z) : Buffer.from('oscardj', 'latin1');
      const count = old && z >= 0 && old.data.length > z + 2 ? old.data.subarray(z + 2) : Buffer.alloc(4);
      frames.push({ id: 'POPM', flags: 0, data: Buffer.concat([email, Buffer.from([0, starsToPopm(fields.rating)]), count]) });
    }
  }
  const tag = serializeId3(major, frames);
  replaceFile(file, (out) => {
    fs.writeSync(out, tag);
    copyRest(file, audioStart, out);
  });
}

function writeFlac(file, fields) {
  const fd = fs.openSync(file, 'r');
  let f;
  try {
    f = flacBlocks(fd, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!f) throw new Error('This FLAC file’s header couldn’t be read, so it was left alone.');
  const old = f.blocks.find((b) => b.type === 4);
  const { vendor, comments } = old ? parseVorbisComments(old.data) : { vendor: 'OscarDJ', comments: [] };
  let list = comments;
  const set = (names, value) => {
    list = list.filter(([k]) => !names.includes(k.toUpperCase()));
    if (value != null && value !== '') list.push([names[0], String(value)]);
  };
  if ('title' in fields) set(['TITLE'], fields.title);
  if ('artist' in fields) set(['ARTIST'], fields.artist);
  if ('album' in fields) set(['ALBUM'], fields.album);
  if ('genre' in fields) set(['GENRE'], fields.genre);
  if ('year' in fields) set(['DATE', 'YEAR'], fields.year || '');
  if ('bpm' in fields) set(['BPM', 'TEMPO'], fields.bpm ? Math.round(fields.bpm * 100) / 100 : '');
  if ('key' in fields) set(['INITIALKEY', 'KEY'], keyText(fields.key));
  if ('comment' in fields) set(['COMMENT', 'DESCRIPTION'], fields.comment);
  if ('rating' in fields) set(['RATING'], fields.rating > 0 ? fields.rating * 20 : '');
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const v = Buffer.from(vendor, 'utf8');
  const parts = [u32(v.length), v, u32(list.length)];
  for (const [k, val] of list) {
    const s = Buffer.from(`${k}=${val}`, 'utf8');
    parts.push(u32(s.length), s);
  }
  const vc = Buffer.concat(parts);
  const blocks = f.blocks.filter((b) => b.type !== 4);
  blocks.splice(1, 0, { type: 4, data: vc }); // right after STREAMINFO
  replaceFile(file, (out) => {
    fs.writeSync(out, Buffer.from('fLaC', 'latin1'));
    blocks.forEach((b, i) => {
      const h = Buffer.from([(i === blocks.length - 1 ? 0x80 : 0) | b.type, (b.data.length >> 16) & 0xff, (b.data.length >> 8) & 0xff, b.data.length & 0xff]);
      fs.writeSync(out, h);
      fs.writeSync(out, b.data);
    });
    copyRest(file, f.audioStart, out);
  });
}

module.exports = { readTags, writeTags, parseKey, keyText, parseSeratoMarkers2, parseSeratoBeatGrid, parseId3, popmToStars, starsToPopm };
