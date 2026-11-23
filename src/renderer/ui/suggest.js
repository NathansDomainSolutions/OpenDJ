// Suggested: what could come next after the deck on air. Each track gets a score from how
// well its tempo and key mix (match.js), whether its energy keeps the floor going (same, or a
// step up), its rating, and whether it's been played tonight (then it's left out).
import { mixFit } from '../match.js';
import { camelot, hasKey } from '../key.js';
import { mixer, activeDecks, leadDeck, heardKey } from './core.js';
import { onAirEvents } from './onair.js';

const playedTonight = new Set();
onAirEvents((e) => e.type === 'played' && playedTonight.add(e.track.id));

const KEY_WORDS = { same: 'same key', relative: 'relative key', adjacent: 'one step round the wheel' };

/**
 * Score one track against `ref` = { bpm, key, energy } (as heard). Pure, for tests too.
 * Returns { score 0–1, why } or null when it can't follow (no tempo, or too far off).
 */
export function suggestScore(t, ref, { played = false } = {}) {
  if (played || !t.bpm || t.missing) return null;
  const fit = mixFit(t, ref);
  if (fit.rate == null || Math.abs(fit.rate - 1) > 0.12) return null;
  // Energy: the same, or one or two up, keeps a floor moving; dropping a lot loses it.
  let energy = 0.5;
  if (ref.energy && t.energy) {
    const d = t.energy - ref.energy;
    energy = d >= 0 ? Math.max(0, 1 - Math.abs(d - 1) / 4) : Math.max(0, 1 + d / 4);
  }
  const rating = (t.rating || 0) / 5;
  const score = 0.5 * fit.score + 0.3 * energy + 0.1 * rating + 0.1 * (fit.near ? 1 : 0);
  const pct = (fit.rate - 1) * 100;
  const why = [
    `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}% tempo${fit.k === 2 ? ' (double time)' : fit.k === 0.5 ? ' (half time)' : ''}`,
    fit.key ? `${KEY_WORDS[fit.key]}${hasKey(t.key) ? ` (${camelot(t.key)})` : ''}` : hasKey(t.key) ? `key ${camelot(t.key)} clashes (Key Match can fix it)` : 'key unknown',
    ref.energy && t.energy ? `energy ${ref.energy} → ${t.energy}` : null,
  ].filter(Boolean).join(' · ');
  return { score, why };
}

/** The best 60 tracks to follow the deck on air (or the first loaded deck), best first. */
export function suggestFor(tracks) {
  const deck = leadDeck() || activeDecks().map((n) => mixer.decks[n]).find((d) => d.track && d.grid);
  if (!deck?.track) return [];
  const ref = { bpm: deck.effectiveBpm, key: heardKey(deck), energy: deck.track.energy };
  const loaded = new Set(activeDecks().map((n) => mixer.decks[n].track?.id).filter(Boolean));
  const out = [];
  for (const t of tracks) {
    if (loaded.has(t.id)) continue;
    const s = suggestScore(t, ref, { played: playedTonight.has(t.id) });
    if (s) out.push({ t, ...s });
  }
  out.sort((a, b) => b.score - a.score);
  // Rows carry their reason (shown as the row's tooltip); the track objects stay the library's own.
  return out.slice(0, 60).map(({ t, why }) => Object.assign(t, { suggestWhy: why }));
}
