// What the crowd is hearing: which decks are on air, which tracks count as played (for the
// history, the recording's tracklist and the set review), and what happens during each
// transition (beat match, key fit, vocals over vocals).
import { beatGap } from '../sync.js';
import { keyRelation, hasKey } from '../key.js';
import { mixer, activeDecks, heardKey } from './core.js';

const TICK = 0.25; // seconds between looks
const AUDIBLE = 0.2; // a deck at least this loud through its faders is on air
const PLAYED_AFTER = 20; // seconds on air before a track counts as played

const listeners = new Set();
/** Events: { type: 'played', track, deck, at (ms), ctxAt } | { type: 'transition', from, to, … } */
export function onAirEvents(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const emit = (e) => listeners.forEach((fn) => fn(e));

const plays = new Map(); // deck name -> { track, since (ms), secs, counted }
let transition = null; // { decks: [a, b], tracks, start, gaps: [], keyFits: [], clashSecs, secs }

/** Decks the crowd hears right now, loudest first. */
export function decksOnAir() {
  return activeDecks()
    .map((n) => mixer.decks[n])
    .filter((d) => d.track && mixer.audible(d) >= AUDIBLE)
    .sort((a, b) => mixer.audible(b) - mixer.audible(a));
}

/** The vocal level (dBFS) of a deck's AI vocal stem, or null without AI stems. */
const vocalScratch = new Float32Array(512);
export function vocalDb(deck) {
  if (!deck.aiStems || deck.stems.vocals === 0) return null;
  deck.vocalMeter.getFloatTimeDomainData(vocalScratch);
  let sum = 0;
  for (let i = 0; i < vocalScratch.length; i++) sum += vocalScratch[i] * vocalScratch[i];
  return sum > 0 ? 10 * Math.log10(sum / vocalScratch.length) : -120;
}

const VOCAL_ON = -32; // dBFS RMS: someone is singing

/** Are two on-air decks both carrying vocals? Returns the pair or null. */
export function vocalClash() {
  const singing = decksOnAir().filter((d) => {
    const v = vocalDb(d);
    return v != null && v > VOCAL_ON;
  });
  return singing.length >= 2 ? singing.slice(0, 2) : null;
}

function tick() {
  const now = Date.now();
  const on = decksOnAir();
  for (const n of activeDecks()) {
    const deck = mixer.decks[n];
    let p = plays.get(n);
    if (!deck.track) {
      plays.delete(n);
      continue;
    }
    if (!p || p.track !== deck.track) {
      p = { track: deck.track, since: null, secs: 0, counted: false };
      plays.set(n, p);
    }
    if (!on.includes(deck)) continue;
    if (p.since == null) p.since = now;
    p.secs += TICK;
    const need = Math.min(PLAYED_AFTER, (deck.duration || 60) * 0.4);
    if (!p.counted && p.secs >= need) {
      p.counted = true;
      emit({ type: 'played', track: deck.track, deck: n, at: p.since });
    }
  }

  // A transition: two decks on air together. Measure how well they sit together while it lasts.
  const pair = on.length >= 2 ? on.slice(0, 2) : null;
  if (pair && (!transition || !pair.every((d) => transition.decks.includes(d)))) {
    endTransition(now);
    transition = { decks: pair, tracks: pair.map((d) => d.track), start: now, gaps: [], keyFits: [], clashSecs: 0, secs: 0 };
  }
  if (transition && !pair) endTransition(now);
  if (transition) {
    const [a, b] = transition.decks;
    transition.secs += TICK;
    if (a.grid && b.grid && a.playing && b.playing) {
      const gap = beatGap(a, b, mixer.ctx.currentTime) * 1000;
      if (Number.isFinite(gap)) transition.gaps.push(gap);
    }
    if (hasKey(a.track?.key) && hasKey(b.track?.key)) transition.keyFits.push(keyRelation(heardKey(a), heardKey(b)) || 'clash');
    if (vocalClash()) transition.clashSecs += TICK;
  }
}

function endTransition(now) {
  const t = transition;
  transition = null;
  if (!t || t.secs < 4) return; // a brush of the fader isn't a mix
  // Which way it went: the deck that was on air before is "from".
  const [a, b] = t.tracks;
  const aFirst = (plays.get(t.decks[0].name)?.since ?? 0) <= (plays.get(t.decks[1].name)?.since ?? 0);
  const abs = t.gaps.map(Math.abs);
  const mean = abs.length ? abs.reduce((x, y) => x + y, 0) / abs.length : null;
  const fits = t.keyFits;
  const fit = fits.length ? mode(fits) : null;
  emit({
    type: 'transition',
    from: aFirst ? a : b,
    to: aFirst ? b : a,
    at: t.start,
    secs: Math.round(t.secs),
    beatMs: mean == null ? null : Math.round(mean * 10) / 10,
    worstMs: abs.length ? Math.round(Math.max(...abs)) : null,
    keyFit: fit,
    clashSecs: Math.round(t.clashSecs),
    bpm: Math.round((t.decks[0].effectiveBpm || 0) * 10) / 10,
    done: now,
  });
}

function mode(list) {
  const counts = new Map();
  for (const x of list) counts.set(x, (counts.get(x) || 0) + 1);
  return [...counts].sort((x, y) => y[1] - x[1])[0][0];
}

export function setupOnAir() {
  setInterval(tick, TICK * 1000);
}
