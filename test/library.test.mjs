// The library database, file tags (read and write), and moving collections in and out of
// Rekordbox, Traktor and Serato.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { LibraryDb } = require('../src/library-db.js');
const { readTags, writeTags, parseKey, keyText, parseSeratoMarkers2 } = require('../src/tags.js');
const { parseRekordboxXml, buildRekordboxXml, parseTraktorNml, parseSeratoCrate, seratoCrateName, buildM3u, traktorPath } = require('../src/interop.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oscardj-lib-'));
const made = [];
const file = (name, bytes) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  made.push(p);
  return p;
};

// ---------------------------------------------------------------- keys
assert.equal(parseKey('Am'), 21);
assert.equal(parseKey('8A'), 21, 'Camelot 8A is A minor');
assert.equal(parseKey('8B'), 0, 'Camelot 8B is C major');
assert.equal(parseKey('1d'), 0, 'Open Key 1d is C major');
assert.equal(parseKey('1m'), 21, 'Open Key 1m is A minor');
assert.equal(parseKey('F#m'), 18);
assert.equal(parseKey('Db'), 1);
assert.equal(parseKey('Bb minor'), 22);
assert.equal(parseKey('Ebmaj'), 3);
assert.equal(parseKey('nonsense'), null);
assert.equal(keyText(21), 'Am');
for (let k = 0; k < 24; k++) assert.equal(parseKey(keyText(k)), k, `key ${k} round-trips through text`);

// ---------------------------------------------------------------- the database
{
  const dbFile = path.join(dir, 'library.db');
  made.push(dbFile, `${dbFile}-wal`, `${dbFile}-shm`);
  const db = new LibraryDb(dbFile);
  db.putTracks([{ id: 'a', file: '/m/a.mp3', title: 'A' }, { id: 'b', file: '/m/b.mp3', title: 'B' }, { id: 'c', file: '/m/c.mp3', title: 'C' }], { oldestFirst: true });
  assert.deepEqual(db.loadTracks().map((t) => t.id), ['a', 'b', 'c'], 'a migrated list keeps its order (newest first)');
  db.putTracks([{ id: 'd', file: '/m/d.mp3', title: 'D' }]);
  db.putTracks([{ id: 'b', file: '/m/b.mp3', title: 'B2' }]);
  const all = db.loadTracks();
  assert.deepEqual(all.map((t) => t.id), ['d', 'a', 'b', 'c'], 'new tracks go on top; updates stay in place');
  assert.equal(all[2].title, 'B2');

  const prep = db.prepId();
  assert.equal(db.prepId(), prep, 'one Prep list');
  const p = db.createPlaylist({ name: 'Warm-up' });
  assert.equal(db.addToPlaylist(p, ['a', 'b', 'c']), 3);
  assert.equal(db.addToPlaylist(p, ['b', 'd']), 1, 'a track is in a playlist once');
  db.movePlaylistTrack(p, 'd', 'a');
  assert.deepEqual(db.playlistTracks(p), ['d', 'a', 'b', 'c'], 'moved to the top');
  db.movePlaylistTrack(p, 'd', null);
  assert.deepEqual(db.playlistTracks(p), ['a', 'b', 'c', 'd'], 'moved to the end');
  db.removeFromPlaylist(p, ['b']);
  db.deleteTrack('c');
  assert.deepEqual(db.playlistTracks(p), ['a', 'd'], 'deleting a track takes it out of its playlists');
  const lists = db.playlists();
  assert.equal(lists.find((x) => x.id === p).count, 2);
  db.renamePlaylist(p, 'Opening');
  const smart = db.createPlaylist({ name: 'Fast', kind: 'smart', rules: { match: 'all', rules: [{ field: 'bpm', op: 'gte', value: 128 }] } });
  assert.equal(db.playlists().find((x) => x.id === smart).rules.rules[0].value, 128);

  assert.deepEqual(db.sessions(), [], 'a session with no plays is not listed');
  const s = db.startSession();
  db.addPlay(s, { trackId: 'a', deck: 'A', at: '2026-11-22T21:00:00.000Z', info: { title: 'A', bpm: 124 } });
  db.addPlay(s, { trackId: 'd', deck: 'B', at: '2026-11-22T21:05:00.000Z', info: { title: 'D', bpm: 126 } });
  db.addTransition(s, { at: '2026-11-22T21:04:30.000Z', beatMs: 3.2, keyFit: 'adjacent' });
  assert.equal(db.sessions()[0].plays, 2);
  assert.deepEqual(db.sessionPlays(s).map((x) => [x.trackId, x.title, x.bpm]), [['a', 'A', 124], ['d', 'D', 126]]);
  assert.equal(db.sessionTransitions(s)[0].beatMs, 3.2);
  db.deleteSession(s);
  assert.equal(db.sessions().length, 0);
  db.close();
  const again = new LibraryDb(dbFile);
  assert.equal(again.trackCount(), 3, 'everything is on disk');
  again.close();
}

// ---------------------------------------------------------------- ID3 tags (MP3)

const syncsafe = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
const frame = (id, data) => {
  const h = Buffer.alloc(10);
  h.write(id, 0, 'latin1');
  h.writeUInt32BE(data.length, 4);
  return Buffer.concat([h, data]);
};
const text = (s) => Buffer.concat([Buffer.from([0]), Buffer.from(s, 'latin1')]);
// Serato Markers2: base64 of entries, wrapped in a GEOB frame.
function seratoMarkers() {
  const cue = (index, ms, rgb, name) => {
    const body = Buffer.concat([Buffer.from([0, index]), Buffer.alloc(4), Buffer.from([0]), Buffer.from(rgb, 'hex'), Buffer.from([0, 0]), Buffer.from(name + '\0', 'utf8')]);
    body.writeUInt32BE(ms, 2);
    const head = Buffer.concat([Buffer.from('CUE\0', 'latin1'), Buffer.alloc(4)]);
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const raw = Buffer.concat([Buffer.from([1, 1]), cue(0, 12500, 'cc0000', 'Drop'), cue(3, 64000, '00cc00', ''), Buffer.from([0])]);
  const b64 = raw.toString('base64').replace(/=+$/, '');
  return Buffer.concat([Buffer.from([1, 1]), Buffer.from(b64, 'latin1'), Buffer.from([0])]);
}
const geob = (desc, data) => Buffer.concat([Buffer.from([0]), Buffer.from('application/octet-stream\0', 'latin1'), Buffer.from('\0', 'latin1'), Buffer.from(desc + '\0', 'latin1'), data]);
const grid = () => {
  const b = Buffer.alloc(2 + 4 + 8 + 1);
  b[0] = 1;
  b.writeUInt32BE(1, 2);
  b.writeFloatBE(0.25, 6);
  b.writeFloatBE(126, 10);
  return b;
};
const frames = Buffer.concat([
  frame('TIT2', text('Night Drive')),
  frame('TPE1', text('Lumen')),
  frame('TCON', text('(35)')), // House, the ID3v1 way
  frame('TKEY', text('8A')),
  frame('TBPM', text('126')),
  frame('APIC', Buffer.alloc(300, 7)), // something we don't know, kept on write
  frame('GEOB', geob('Serato Markers2', seratoMarkers())),
  frame('GEOB', geob('Serato BeatGrid', grid())),
]);
const tag = Buffer.concat([Buffer.from('ID3\x03\x00\x00', 'latin1'), syncsafe(frames.length + 64), frames, Buffer.alloc(64)]);
// One MPEG-1 layer III frame header (128 kbit/s, 44.1 kHz) and some "audio".
const audio = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(5000, 0x55)]);
const mp3 = file('track.mp3', Buffer.concat([tag, audio]));
{
  const t = readTags(mp3);
  assert.equal(t.title, 'Night Drive');
  assert.equal(t.artist, 'Lumen');
  assert.equal(t.genre, 'House');
  assert.equal(t.key, 21);
  assert.equal(t.bpm, 126);
  assert.ok(t.duration > 0, 'an MP3 length from its bitrate');
  assert.deepEqual(t.serato.cues.map((c) => [c.index, c.pos, c.color, c.name]), [[0, 12.5, '#cc0000', 'Drop'], [3, 64, '#00cc00', '']], 'Serato hot cues');
  assert.equal(t.serato.grid.bpm, 126);
  assert.ok(Math.abs(t.serato.grid.firstBeat - 0.25) < 1e-6, 'Serato beat grid');

  writeTags(mp3, { title: 'Night Drive (Edit)', comment: 'Peak time', rating: 4, key: 0, bpm: 127.5 });
  const w = readTags(mp3);
  assert.equal(w.title, 'Night Drive (Edit)');
  assert.equal(w.artist, 'Lumen', 'fields not written stay');
  assert.equal(w.comment, 'Peak time');
  assert.equal(w.rating, 4);
  assert.equal(w.key, 0);
  assert.equal(w.bpm, 127.5);
  assert.equal(w.serato.cues.length, 2, 'other programs’ data in the tag survives');
  const after = fs.readFileSync(mp3);
  assert.ok(after.subarray(after.length - audio.length).equals(audio), 'the audio is untouched');
  assert.ok(after.includes(Buffer.alloc(300, 7)), 'unknown frames are kept');
  assert.ok(!fs.existsSync(`${mp3}.oscardj-tmp`));
}
{
  // An MP3 with no tag at all gets one.
  const bare = file('bare.mp3', audio);
  writeTags(bare, { title: 'Bare', artist: 'Nobody' });
  assert.deepEqual([readTags(bare).title, readTags(bare).artist], ['Bare', 'Nobody']);
}

// ---------------------------------------------------------------- FLAC

const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const vorbis = (vendor, pairs) => Buffer.concat([u32le(vendor.length), Buffer.from(vendor), u32le(pairs.length), ...pairs.flatMap((p) => [u32le(Buffer.byteLength(p)), Buffer.from(p)])]);
const block = (type, data, last) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | type, (data.length >> 16) & 255, (data.length >> 8) & 255, data.length & 255]), data]);
const streaminfo = Buffer.alloc(34);
// 44100 Hz, 2 channels, 16 bits, 441000 samples (10 s).
streaminfo[10] = 0x0a; streaminfo[11] = 0xc4; streaminfo[12] = 0x42; streaminfo[13] = 0xf0; streaminfo.writeUInt32BE(441000, 14);
const flacAudio = Buffer.alloc(3000, 0x33);
const flac = file('track.flac', Buffer.concat([Buffer.from('fLaC'), block(0, streaminfo), block(4, vorbis('ref', ['TITLE=Deep', 'ARTIST=Kai', 'INITIALKEY=F#m', 'BPM=122', 'GENRE=Deep House'])), block(1, Buffer.alloc(100), true), flacAudio]));
{
  const t = readTags(flac);
  assert.deepEqual([t.title, t.artist, t.key, t.bpm, t.genre], ['Deep', 'Kai', 18, 122, 'Deep House']);
  assert.ok(Math.abs(t.duration - 10) < 1e-9, 'FLAC length from STREAMINFO');
  writeTags(flac, { title: 'Deeper', rating: 5 });
  const w = readTags(flac);
  assert.deepEqual([w.title, w.artist, w.rating], ['Deeper', 'Kai', 5]);
  const after = fs.readFileSync(flac);
  assert.ok(after.subarray(after.length - flacAudio.length).equals(flacAudio), 'FLAC audio untouched');
}
assert.deepEqual(readTags(path.join(dir, 'does-not-exist.mp3')), {}, 'an unreadable file gives no tags, no error');
assert.throws(() => writeTags(file('x.wav', Buffer.from('RIFF0000WAVE')), { title: 'x' }), /MP3 and FLAC/);
assert.equal(parseSeratoMarkers2(Buffer.from('garbage')).cues.length, 0);

// ---------------------------------------------------------------- Rekordbox XML

// Rekordbox writes locations as file://localhost/<absolute path> (with the drive letter on Windows).
const rbLoc = (p) => pathToFileURL(path.resolve(p)).href.replace(/^file:\/\/\//, 'file://localhost/');
const rbXml = `<?xml version="1.0" encoding="UTF-8"?>
<DJ_PLAYLISTS Version="1.0.0">
  <PRODUCT Name="rekordbox" Version="6.8.5" Company="AlphaTheta"/>
  <COLLECTION Entries="2">
    <TRACK TrackID="11" Name="Night &amp; Day" Artist="Lumen" Album="" Genre="House" Kind="MP3 File" TotalTime="245" Year="2021" AverageBpm="124.00" Comments="" PlayCount="7" Rating="204" Location="${rbLoc('/music/Night Day.mp3')}" Tonality="Am">
      <TEMPO Inizio="0.120" Bpm="124.00" Metro="4/4" Battito="3"/>
      <TEMPO Inizio="60.120" Bpm="124.00" Metro="4/4" Battito="3"/>
      <POSITION_MARK Name="Intro" Type="0" Start="0.120" Num="0" Red="40" Green="226" Blue="20"/>
      <POSITION_MARK Name="" Type="4" Start="30.0" End="37.742" Num="2" Red="255" Green="0" Blue="0"/>
      <POSITION_MARK Name="" Type="0" Start="15.0" Num="-1"/>
    </TRACK>
    <TRACK TrackID="12" Name="Wander" Artist="Band" Location="${rbLoc('/music/Wander.flac')}" AverageBpm="98.00">
      <TEMPO Inizio="0.5" Bpm="98.00" Metro="4/4" Battito="1"/>
      <TEMPO Inizio="10.5" Bpm="99.10" Metro="4/4" Battito="1"/>
    </TRACK>
  </COLLECTION>
  <PLAYLISTS>
    <NODE Type="0" Name="ROOT" Count="1">
      <NODE Type="0" Name="Gigs" Count="1">
        <NODE Name="Friday" Type="1" KeyType="0" Entries="2"><TRACK Key="12"/><TRACK Key="11"/></NODE>
      </NODE>
    </NODE>
  </PLAYLISTS>
</DJ_PLAYLISTS>`;
{
  const rb = parseRekordboxXml(rbXml);
  const [a, b] = rb.tracks;
  assert.equal(a.title, 'Night & Day');
  assert.equal(a.file, path.resolve('/music/Night Day.mp3'));
  assert.equal(a.key, 21);
  assert.equal(a.rating, 4);
  assert.equal(a.plays, 7);
  assert.equal(a.grid.bpm, 124);
  assert.ok(Math.abs(a.grid.firstBeat - 0.12) < 1e-9);
  assert.ok(Math.abs(a.grid.downbeat - (0.12 + 2 * (60 / 124))) < 1e-9, 'Battito 3: the bar started two beats before the first marker (wrapped to the next bar)');
  assert.deepEqual(a.cues.map((c) => [c.index, c.pos, c.name]), [[0, 0.12, 'Intro'], [2, 30, ''], [-1, 15, '']]);
  assert.equal(a.cues[0].color, '#28e214');
  assert.ok(Math.abs(a.cues[1].loopEnd - 37.742) < 1e-9, 'a loop cue keeps its end');
  assert.equal(b.grid, null, 'a grid with tempo changes is left for our own analysis');
  assert.deepEqual(rb.playlists, [{ name: 'Gigs / Friday', files: [b.file, a.file] }]);
  assert.throws(() => parseRekordboxXml('<NML/>'), /Rekordbox/);

  // Export, then read our own export back.
  const ours = [
    { id: 'x', file: '/music/One.mp3', title: 'One <1>', artist: 'A & B', bpm: 128, beatOffset: 0.1, downbeat: 0.1 + 60 / 128, beatsPerBar: 4, key: 0, rating: 3, duration: 300,
      cues: [5, null, 20], cueInfo: [{ name: 'Go', color: '#ff0000' }, null, { loop: 8 }] },
    { id: 'y', file: '/music/Two.flac', title: 'Two', bpm: null, key: -1 },
  ];
  const xml = buildRekordboxXml(ours, [{ name: 'Set', trackIds: ['y', 'x', 'missing'] }]);
  const back = parseRekordboxXml(xml);
  assert.equal(back.tracks[0].title, 'One <1>');
  assert.equal(back.tracks[0].artist, 'A & B');
  assert.equal(back.tracks[0].key, 0);
  assert.equal(back.tracks[0].rating, 3);
  assert.equal(back.tracks[0].grid.bpm, 128);
  assert.ok(Math.abs(back.tracks[0].grid.downbeat - ours[0].downbeat) < 1e-3, 'the bar start survives the trip');
  assert.deepEqual(back.tracks[0].cues.map((c) => [c.index, c.pos, c.name, c.color]), [[0, 5, 'Go', '#ff0000'], [2, 20, '', '#8b7bff']]);
  assert.ok(Math.abs(back.tracks[0].cues[1].loopEnd - (20 + 8 * 60 / 128)) < 1e-3, 'a saved loop exports as a loop');
  assert.equal(back.tracks[1].grid, null);
  assert.deepEqual(back.playlists[0].files, [path.resolve('/music/Two.flac'), path.resolve('/music/One.mp3')]);
}

// ---------------------------------------------------------------- Traktor NML
{
  const nml = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<NML VERSION="19"><HEAD COMPANY="www.native-instruments.com" PROGRAM="Traktor"></HEAD>
<COLLECTION ENTRIES="1">
<ENTRY TITLE="Bassline" ARTIST="Kit"><LOCATION DIR="/:music/:techno/:" FILE="bass.mp3" VOLUME="C:" VOLUMEID="x"></LOCATION>
<INFO GENRE="Techno" PLAYTIME="400" PLAYTIME_FLOAT="399.5" RANKING="153" KEY="9m"></INFO>
<TEMPO BPM="132.000" BPM_QUALITY="100"></TEMPO>
<MUSICAL_KEY VALUE="21"></MUSICAL_KEY>
<CUE_V2 NAME="AutoGrid" DISPL_ORDER="0" TYPE="4" START="250.0" LEN="0" REPEATS="-1" HOTCUE="-1"></CUE_V2>
<CUE_V2 NAME="n.n." DISPL_ORDER="0" TYPE="0" START="8000.0" LEN="0" REPEATS="-1" HOTCUE="1"></CUE_V2>
<CUE_V2 NAME="Roll" DISPL_ORDER="0" TYPE="5" START="16000.0" LEN="1818.18" REPEATS="-1" HOTCUE="4"></CUE_V2>
</ENTRY></COLLECTION>
<PLAYLISTS><NODE TYPE="FOLDER" NAME="$ROOT"><SUBNODES COUNT="2">
<NODE TYPE="PLAYLIST" NAME="Peak"><PLAYLIST ENTRIES="1" TYPE="LIST" UUID="u"><ENTRY><PRIMARYKEY TYPE="TRACK" KEY="C:/:music/:techno/:bass.mp3"></PRIMARYKEY></ENTRY></PLAYLIST></NODE>
<NODE TYPE="PLAYLIST" NAME="_LOOPS"><PLAYLIST ENTRIES="0" TYPE="LIST" UUID="v"></PLAYLIST></NODE>
</SUBNODES></NODE></PLAYLISTS></NML>`;
  const tk = parseTraktorNml(nml);
  const t = tk.tracks[0];
  assert.equal(t.file, 'C:/music/techno/bass.mp3');
  assert.deepEqual([t.title, t.artist, t.genre, t.key, t.bpm, t.rating, t.duration], ['Bassline', 'Kit', 'Techno', 21, 132, 3, 399.5]);
  assert.ok(Math.abs(t.grid.downbeat - 0.25) < 1e-9, 'the grid marker');
  assert.deepEqual(t.cues.map((c) => [c.index, c.pos, c.name]), [[1, 8, ''], [4, 16, 'Roll']]);
  assert.ok(Math.abs(t.cues[1].loopEnd - 17.81818) < 1e-4);
  assert.deepEqual(tk.playlists, [{ name: 'Peak', files: ['C:/music/techno/bass.mp3'] }], "Traktor's own _LOOPS list is skipped");
  assert.equal(traktorPath('Macintosh HD', '/:Users/:me/:', 'x.mp3'), '/Users/me/x.mp3');
}

// ---------------------------------------------------------------- Serato crates and M3U
{
  const chunk = (tag, body) => {
    const h = Buffer.alloc(8);
    h.write(tag, 0, 'latin1');
    h.writeUInt32BE(body.length, 4);
    return Buffer.concat([h, body]);
  };
  const utf16be = (s) => {
    const b = Buffer.from(s, 'utf16le');
    b.swap16();
    return b;
  };
  const crate = Buffer.concat([chunk('vrsn', utf16be('1.0/Serato ScratchLive Crate')), chunk('otrk', chunk('ptrk', utf16be('Users/me/Music/a.mp3'))), chunk('otrk', chunk('ptrk', utf16be('Users/me/Music/b é.flac')))]);
  assert.deepEqual(parseSeratoCrate(crate), ['Users/me/Music/a.mp3', 'Users/me/Music/b é.flac']);
  assert.equal(seratoCrateName('House%%Deep.crate'), 'House / Deep');
  assert.equal(buildM3u([{ file: '/m/a.mp3', title: 'A', artist: 'X', duration: 61.4 }]), '#EXTM3U\n#EXTINF:61,X - A\n/m/a.mp3\n');
}

for (const f of made) fs.rmSync(f, { force: true });
fs.rmdirSync(dir);
console.log('all library, tags and import / export checks passed');
