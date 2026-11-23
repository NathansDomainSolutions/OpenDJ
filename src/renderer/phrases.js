// Phrases: where a track's sections start (intro, verse, build, drop, breakdown, outro), on bar
// lines, from how loud each band is bar by bar — so it works on any genre, not just four-to-the-floor.
// With AI stems, each section also knows whether someone sings in it.
// And an energy rating (1–10) for a whole track, for sorting a set and suggesting what's next.
// Pure functions on the waveform data (analysis.js computeWaveform) and a BeatGrid; tested in test/phrases.test.mjs.

export const PHRASE_VERSION = 1;

const mean = (arr, a, b) => {
  let s = 0;
  const lo = Math.max(0, a);
  const hi = Math.min(arr.length, b);
  for (let i = lo; i < hi; i++) s += arr[i];
  return hi > lo ? s / (hi - lo) : 0;
};

/**
 * Per bar: { bar, start, end (s), low, mid, high, all } — the average of each band's level.
 * Bar 0 starts on the grid's first downbeat at or after 0:00.
 */
export function barFeatures(wave, grid, duration) {
  const n = grid.beatsPerBar || 4;
  const first = Math.ceil(grid.beatAt(0) / n - 1e-6) * n; // beat of the first whole bar
  const bars = [];
  for (let b = first, k = 0; ; b += n, k++) {
    const start = grid.posAt(b);
    const end = grid.posAt(b + n);
    if (end > duration + 0.01 || k > 2000) break;
    const c0 = Math.floor(start * wave.rate);
    const c1 = Math.max(c0 + 1, Math.floor(end * wave.rate));
    const low = mean(wave.low, c0, c1);
    const mid = mean(wave.mid, c0, c1);
    const high = mean(wave.high, c0, c1);
    bars.push({ bar: k, start, end, low, mid, high, all: mean(wave.peak, c0, c1) });
  }
  return bars;
}

const BANDS = ['low', 'mid', 'high', 'all'];

/** The track's loud end for each band (95th percentile of bars), so features read 0–1. */
function scales(bars) {
  const s = {};
  for (const k of BANDS) {
    const sorted = bars.map((b) => b[k]).sort((a, b) => a - b);
    s[k] = sorted[Math.floor(sorted.length * 0.95)] || 1e-9;
  }
  return s;
}

/** How different the bars before `at` are from the bars after it (both windows `w` bars). */
function novelty(bars, at, w, s) {
  let d = 0;
  for (const k of BANDS) {
    let a = 0;
    let b = 0;
    let na = 0;
    let nb = 0;
    for (let i = at - w; i < at; i++) if (bars[i]) (a += bars[i][k] / s[k]), na++;
    for (let i = at; i < at + w; i++) if (bars[i]) (b += bars[i][k] / s[k]), nb++;
    if (na && nb) d += Math.abs(a / na - b / nb) * (k === 'low' ? 1.5 : 1); // the bass coming and going is what DJs hear first
  }
  return d / 4.5;
}

/**
 * Sections of a track: [{ bar, bars, start (s), label, level (0–1), bass (0–1), rising }].
 * Boundaries sit on 4-bar lines where the sound changes clearly, at least 8 bars apart
 * (a 4-bar intro or outro is allowed).
 */
export function detectPhrases(wave, grid, duration) {
  if (!wave || !grid || !(duration > 0)) return [];
  const bars = barFeatures(wave, grid, duration);
  if (bars.length < 8) return bars.length ? [section(bars, 0, bars.length, scales(bars))] : [];
  const s = scales(bars);
  // Candidates every 4 bars, scored by novelty; keep local peaks above a floor.
  const cands = [];
  for (let at = 4; at < bars.length - 3; at += 4) cands.push({ at, n: novelty(bars, at, 4, s) });
  // Changes must stand out from the track's own biggest change (and from noise).
  const floor = Math.max(0.06, 0.1 * Math.max(...cands.map((c) => c.n)));
  const picked = cands
    .filter((c, i) => c.n > floor && c.n >= (cands[i - 1]?.n ?? 0) && c.n >= (cands[i + 1]?.n ?? 0))
    .sort((a, b) => b.n - a.n);
  const cuts = [0];
  for (const c of picked) {
    const nearest = Math.min(...cuts.map((x) => Math.abs(x - c.at)), bars.length - c.at);
    const edge = c.at <= 8 || bars.length - c.at <= 8; // intros and outros may be short
    if (nearest >= 8 || (edge && nearest >= 4)) cuts.push(c.at);
  }
  cuts.sort((a, b) => a - b);
  cuts.push(bars.length);
  const sections = [];
  for (let i = 0; i + 1 < cuts.length; i++) sections.push(section(bars, cuts[i], cuts[i + 1], s));
  label(sections);
  return sections;
}

function section(bars, from, to, s) {
  const part = bars.slice(from, to);
  const avg = (k) => part.reduce((a, b) => a + b[k], 0) / part.length / s[k];
  const half = Math.max(1, Math.floor(part.length / 2));
  const highA = part.slice(0, half).reduce((a, b) => a + b.high, 0) / half;
  const highB = part.slice(half).reduce((a, b) => a + b.high, 0) / Math.max(1, part.length - half);
  return {
    bar: from,
    bars: to - from,
    start: bars[from].start,
    level: Math.min(1, avg('all') * 0.5 + avg('mid') * 0.25 + avg('high') * 0.25),
    bass: Math.min(1, avg('low')),
    rising: highB > highA * 1.15,
    label: '',
  };
}

/** Name the sections from their level and bass, and what comes next. */
function label(sections) {
  const top = Math.max(...sections.map((x) => x.level));
  const topBass = Math.max(...sections.map((x) => x.bass));
  sections.forEach((x) => {
    x.rel = x.level / (top || 1);
    x.relBass = x.bass / (topBass || 1);
  });
  sections.forEach((x, i) => {
    const last = i === sections.length - 1;
    if (x.rel >= 0.86 && x.relBass >= 0.75) x.label = 'drop';
    else if (i === 0 && sections.length > 1) x.label = 'intro';
    else if (last && sections.length > 1 && x.rel < 0.9) x.label = 'outro';
    else if (x.relBass < 0.55 && x.rel < 0.8) x.label = 'breakdown';
    else x.label = 'verse';
  });
  // A section that leads into a drop, without the full bass, rising: a build.
  sections.forEach((x, i) => {
    const next = sections[i + 1];
    if (next?.label === 'drop' && x.label !== 'drop' && x.label !== 'intro' && (x.rising || x.relBass < 0.7)) x.label = 'build';
  });
  for (const x of sections) {
    delete x.rel;
    delete x.relBass;
    delete x.rising;
    x.level = Math.round(x.level * 100) / 100;
    x.bass = Math.round(x.bass * 100) / 100;
    x.start = Math.round(x.start * 1000) / 1000;
  }
}

/** Mark sections where someone sings, from the AI vocal stem (an AudioBuffer). */
export function markVocals(sections, vocals, grid, duration) {
  if (!sections?.length || !vocals) return sections;
  const data = vocals.getChannelData(0);
  const sr = vocals.sampleRate;
  const step = 16; // every 16th sample is plenty for a level
  const rms = (a, b) => {
    let sum = 0;
    let n = 0;
    for (let i = Math.max(0, Math.floor(a * sr)); i < Math.min(data.length, Math.floor(b * sr)); i += step) {
      sum += data[i] * data[i];
      n++;
    }
    return n ? Math.sqrt(sum / n) : 0;
  };
  const levels = sections.map((x, i) => rms(x.start, sections[i + 1]?.start ?? duration));
  const top = Math.max(...levels, 1e-9);
  return sections.map((x, i) => ({ ...x, vocal: levels[i] > top * 0.3 && levels[i] > 0.01 }));
}

/** Where the next section starts after `pos` (track seconds), or null. */
export function nextPhraseStart(sections, pos) {
  return sections?.find((x) => x.start > pos + 0.05)?.start ?? null;
}

/**
 * Energy 1–10: how full and driving the track is, independent of how loud it was mastered.
 * Mostly the share of time the bass and the top are going, and how busy the highs are.
 * A rough guide for ordering a set, not a measurement.
 */
export function trackEnergy(wave) {
  if (!wave?.peak?.length) return null;
  const n = wave.peak.length;
  const sorted = Float32Array.from(wave.peak).sort();
  const loud = sorted[Math.floor(n * 0.95)] || 1e-9;
  let bass = 0;
  let top = 0;
  let busy = 0;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    bass += Math.min(1, wave.low[i] / loud);
    top += Math.min(1, wave.high[i] / loud);
    const h = wave.high[i];
    if (h > prev * 1.6 && h > loud * 0.08) busy++;
    prev = h;
  }
  bass /= n;
  top /= n;
  const density = busy / (n / (wave.rate || 300)); // high-band hits per second
  const score = 0.45 * Math.min(1, bass / 0.55) + 0.3 * Math.min(1, top / 0.35) + 0.25 * Math.min(1, density / 6);
  return Math.max(1, Math.min(10, Math.round(1 + score * 9)));
}

export const PHRASE_COLORS = { intro: '#5aa9ff', verse: '#8fd36b', build: '#ffc94d', drop: '#ff5c6c', breakdown: '#b48cff', outro: '#5aa9ff' };
export const PHRASE_NAMES = { intro: 'Intro', verse: 'Verse', build: 'Build', drop: 'Drop', breakdown: 'Break', outro: 'Outro' };
