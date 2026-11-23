// Phrase detection and the energy rating, on waveforms built section by section, and the
// library's search language, smart playlists and duplicate finder.
import assert from 'node:assert/strict';
import { detectPhrases, trackEnergy, nextPhraseStart, markVocals, barFeatures } from '../src/renderer/phrases.js';
import { BeatGrid } from '../src/renderer/beatgrid.js';
import { parseQuery, matchesQuery, smartFilter, findDuplicates } from '../src/renderer/library-rules.js';
import { parseKeyText } from '../src/renderer/key-text.js';

// A 120 BPM track (2 s bars) described as [label, bars, { low, mid, high }] and drawn at 300 columns a second.
function wave(plan, { rising = null } = {}) {
  const rate = 300;
  const cols = plan.reduce((n, [, bars]) => n + bars * 2 * rate, 0);
  const w = { rate, peak: new Float32Array(cols), low: new Float32Array(cols), mid: new Float32Array(cols), high: new Float32Array(cols) };
  let c = 0;
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 0.08;
  for (const [name, bars, lv] of plan) {
    const len = bars * 2 * rate;
    for (let i = 0; i < len; i++, c++) {
      const grow = rising === name ? 0.3 + 0.7 * (i / len) : 1;
      w.low[c] = lv.low * (0.9 + noise());
      w.mid[c] = lv.mid * (0.9 + noise());
      w.high[c] = lv.high * grow * (0.9 + noise()) * (i % 75 < 6 ? 1.6 : 0.6); // hats: hits
      w.peak[c] = Math.min(1, Math.max(w.low[c], w.mid[c], w.high[c]) * 1.2);
    }
  }
  return { w, duration: cols / rate };
}

const grid = new BeatGrid({ bpm: 120, beatOffset: 0, downbeat: 0, beatsPerBar: 4 });
const full = { low: 0.8, mid: 0.6, high: 0.5 };
const plan = [
  ['intro', 16, { low: 0.05, mid: 0.25, high: 0.35 }],
  ['drop', 32, full],
  ['breakdown', 16, { low: 0.04, mid: 0.4, high: 0.15 }],
  ['build', 8, { low: 0.15, mid: 0.4, high: 0.5 }],
  ['drop', 32, full],
  ['outro', 16, { low: 0.1, mid: 0.25, high: 0.3 }],
];
{
  const { w, duration } = wave(plan, { rising: 'build' });
  assert.equal(barFeatures(w, grid, duration).length, 120, 'one entry per bar');
  const p = detectPhrases(w, grid, duration);
  assert.deepEqual(p.map((x) => [x.bar, x.label]), [[0, 'intro'], [16, 'drop'], [48, 'breakdown'], [64, 'build'], [72, 'drop'], [104, 'outro']], 'sections found on the bars where they change, and named');
  assert.equal(p[1].start, 32, 'a section starts at its bar line, in seconds');
  assert.equal(nextPhraseStart(p, 40), 96);
  assert.equal(nextPhraseStart(p, 250), null);
  // Vocals in the breakdown only.
  const sr = 1000;
  const vocal = new Float32Array(Math.ceil(duration * sr));
  for (let i = 96 * sr; i < 128 * sr; i++) vocal[i] = 0.3 * Math.sin(i);
  const v = markVocals(p, { getChannelData: () => vocal, sampleRate: sr }, grid, duration);
  assert.deepEqual(v.map((x) => x.vocal), [false, false, true, false, false, false], 'the section with singing is marked');
}
{
  // A flat track is one section.
  const { w, duration } = wave([['all', 64, full]]);
  assert.equal(detectPhrases(w, grid, duration).length, 1);
  // Energy: a sparse ambient track reads lower than a full one.
  const ambient = wave([['pad', 64, { low: 0.03, mid: 0.5, high: 0.05 }]]);
  const e1 = trackEnergy(ambient.w);
  const e2 = trackEnergy(w);
  assert.ok(e1 >= 1 && e2 <= 10 && e2 - e1 >= 4, `energy: ambient ${e1}, full ${e2}`);
  // Energy doesn't depend on how loud the track was mastered.
  const quiet = { ...w, peak: w.peak.map((x) => x * 0.4), low: w.low.map((x) => x * 0.4), mid: w.mid.map((x) => x * 0.4), high: w.high.map((x) => x * 0.4) };
  assert.equal(trackEnergy(quiet), e2);
}
assert.deepEqual(detectPhrases(null, grid, 10), []);

// ---------------------------------------------------------------- search language
const lib = [
  { id: 'a', title: 'Night Drive', artist: 'Lumen', genre: 'Deep House', bpm: 122, key: 21, rating: 4, plays: 0, year: 2021, duration: 360 },
  { id: 'b', title: 'Sunrise', artist: 'Daft Kids', genre: 'House', bpm: 126, key: 0, rating: 2, plays: 5, year: 2019, duration: 420 },
  { id: 'c', title: 'Breaks', artist: 'Lumen', genre: 'Breakbeat', bpm: 134, key: 16, rating: 0, plays: 1, year: 2023, duration: 300 },
];
const q = (s) => lib.filter((t) => matchesQuery(t, parseQuery(s))).map((t) => t.id);
assert.deepEqual(q('lumen'), ['a', 'c']);
assert.deepEqual(q('lumen night'), ['a'], 'every word must appear');
assert.deepEqual(q('bpm:120-127'), ['a', 'b']);
assert.deepEqual(q('bpm:>=126'), ['b', 'c']);
assert.deepEqual(q('bpm:126'), ['b']);
assert.deepEqual(q('key:8A'), ['a']);
assert.deepEqual(q('key:Am'), ['a']);
assert.deepEqual(q('key:~8B'), ['a', 'b', 'c'], '8B mixes with itself, its relative 8A, and one step round the wheel (9A)');
assert.deepEqual(q('key:~3A'), [], 'nothing near 3A');
assert.deepEqual(q('genre:house'), ['a', 'b']);
assert.deepEqual(q('artist:"daft kids"'), ['b']);
assert.deepEqual(q('★3'), ['a']);
assert.deepEqual(q('rating:2'), ['a', 'b']);
assert.deepEqual(q('played:0'), ['a']);
assert.deepEqual(q('year:2020-2023 lumen'), ['a', 'c']);
assert.deepEqual(q('8a'), ['a'], 'a plain word finds the Camelot key too');
assert.deepEqual(q(''), ['a', 'b', 'c']);
assert.equal(parseKeyText('12A'), 12 + 1, '12A is C# minor');

// ---------------------------------------------------------------- smart playlists
const ids = (list) => list.map((t) => t.id);
assert.deepEqual(ids(smartFilter(lib, { match: 'all', rules: [{ field: 'bpm', op: 'between', value: [120, 130] }, { field: 'genre', op: 'contains', value: 'deep' }] })), ['a']);
assert.deepEqual(ids(smartFilter(lib, { match: 'any', rules: [{ field: 'rating', op: 'gte', value: 4 }, { field: 'plays', op: 'gte', value: 5 }] })), ['a', 'b']);
assert.deepEqual(ids(smartFilter(lib, { match: 'all', rules: [{ field: 'key', op: 'is', value: '8B' }] })), ['b']);
assert.deepEqual(ids(smartFilter(lib, { match: 'all', rules: [{ field: 'genre', op: 'not', value: 'house' }] })), ['c']);
assert.deepEqual(ids(smartFilter(lib, { match: 'all', rules: [{ field: 'length', op: 'lte', value: 6 }] })), ['a', 'c']);
assert.deepEqual(smartFilter(lib, { match: 'all', rules: [] }), [], 'no rules: nothing (not everything)');
{
  const now = Date.now();
  const recent = [{ id: 'n', addedAt: new Date(now - 2 * 86400000).toISOString() }, { id: 'o', addedAt: new Date(now - 40 * 86400000).toISOString() }];
  assert.deepEqual(ids(smartFilter(recent, { rules: [{ field: 'added', op: 'lte', value: 7 }] })), ['n']);
}

// ---------------------------------------------------------------- duplicates
const dups = findDuplicates([
  { id: '1', artist: 'Lumen', title: 'Night Drive', duration: 360 },
  { id: '2', artist: 'LUMEN', title: 'Night Drive (Original Mix)', duration: 361.5 },
  { id: '3', artist: 'Lumen', title: 'Night Drive', duration: 210 }, // the radio edit: not the same
  { id: '4', artist: 'Lumen', title: 'Night Drive', duration: null }, // unknown length: could be either
  { id: '5', artist: 'Other', title: 'Night Drive', duration: 360 },
]);
assert.ok(dups.some((g) => g.map((t) => t.id).includes('1') && g.map((t) => t.id).includes('2')), 'same song, a different label on the mix');
assert.ok(!dups.some((g) => g.map((t) => t.id).includes('5')), 'another artist is not a duplicate');
assert.ok(!dups.some((g) => ['1', '3'].every((id) => g.map((t) => t.id).includes(id)) && !g.some((t) => t.duration == null)), 'a radio edit is not a duplicate of the long version');

console.log('all phrase, energy, search, smart playlist and duplicate checks passed');
