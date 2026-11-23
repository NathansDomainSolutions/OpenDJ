// The library's logic, with no page in it (tested in test/library-rules.test.mjs):
// the search box's little language, smart playlist rules, and finding duplicates.
import { camelot, keyName, hasKey, keyRelation } from './key.js';
import { parseKeyText } from './key-text.js';

// ---------------------------------------------------------------- search
//
// Words must all appear (title, artist, album, genre, comment, key). Plus:
//   bpm:120-128   bpm:>=124   bpm:126        key:8A   key:Am   key:~8A (fits 8A)
//   genre:house   artist:"daft punk"   rating:4 (4 stars or more)   ★4   played:0   year:2020-2023

const NUM_FIELDS = { bpm: (t) => t.bpm, rating: (t) => t.rating || 0, played: (t) => t.plays || 0, plays: (t) => t.plays || 0, year: (t) => t.year, time: (t) => (t.duration || 0) / 60, lufs: (t) => t.lufs, energy: (t) => t.energy };
const TEXT_FIELDS = { genre: 'genre', artist: 'artist', title: 'title', album: 'album', comment: 'comment', label: 'label' };

/** A number test from "120-128", ">=124", "<5", "126" (a bare BPM matches ±0.5). */
function numberTest(field, s) {
  let m = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return (v) => v != null && v >= +m[1] && v <= +m[2];
  m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  const n = +m[2];
  const op = m[1] || (field === 'rating' ? '>=' : field === 'bpm' ? '~' : '=');
  return {
    '>=': (v) => v != null && v >= n,
    '<=': (v) => v != null && v <= n,
    '>': (v) => v != null && v > n,
    '<': (v) => v != null && v < n,
    '=': (v) => v === n,
    '~': (v) => v != null && Math.abs(v - n) <= 0.5,
  }[op];
}

/** Parse the search box into a list of tests on a track. */
export function parseQuery(text) {
  const tests = [];
  const re = /(\w+):("[^"]*"|\S+)|★\s*(\d)|"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '').trim()))) {
    if (m[1]) {
      const field = m[1].toLowerCase();
      const value = m[2].replace(/^"|"$/g, '');
      if (field === 'key') {
        const fits = value.startsWith('~');
        const k = parseKeyText(fits ? value.slice(1) : value);
        if (k != null) {
          tests.push(fits ? (t) => hasKey(t.key) && !!keyRelation(t.key, k) : (t) => t.key === k);
          continue;
        }
      } else if (NUM_FIELDS[field]) {
        const test = numberTest(field, value);
        if (test) {
          tests.push((t) => test(NUM_FIELDS[field](t)));
          continue;
        }
      } else if (TEXT_FIELDS[field]) {
        const v = value.toLowerCase();
        tests.push((t) => String(t[TEXT_FIELDS[field]] || '').toLowerCase().includes(v));
        continue;
      }
      // Not a field we know: search for the words as typed.
      const v = m[0].toLowerCase();
      tests.push((t) => haystack(t).includes(v));
    } else if (m[3]) {
      const n = +m[3];
      tests.push((t) => (t.rating || 0) >= n);
    } else {
      const v = (m[4] ?? m[5]).toLowerCase();
      if (v) tests.push((t) => haystack(t).includes(v));
    }
  }
  return tests;
}

const hay = new WeakMap();
/** The text a plain search word is looked for in (cached per track object). */
function haystack(t) {
  let h = hay.get(t);
  if (h == null || h.v !== t.title + t.artist + t.genre + t.album + t.comment + t.key) {
    h = { v: t.title + t.artist + t.genre + t.album + t.comment + t.key, s: [t.title, t.artist, t.album, t.genre, t.comment, t.source?.uploader, hasKey(t.key) ? `${camelot(t.key)} ${keyName(t.key)}` : ''].join(' ').toLowerCase() };
    hay.set(t, h);
  }
  return h.s;
}

export const matchesQuery = (t, tests) => tests.every((test) => test(t));

// ---------------------------------------------------------------- smart playlists
//
// { match: 'all' | 'any', rules: [{ field, op, value }] }

export const SMART_FIELDS = {
  bpm: { label: 'BPM', ops: ['between', 'gte', 'lte'], kind: 'number' },
  key: { label: 'Key', ops: ['is', 'fits'], kind: 'key' },
  genre: { label: 'Genre', ops: ['contains', 'not'], kind: 'text' },
  artist: { label: 'Artist', ops: ['contains', 'not'], kind: 'text' },
  title: { label: 'Title', ops: ['contains', 'not'], kind: 'text' },
  comment: { label: 'Comment', ops: ['contains', 'not'], kind: 'text' },
  rating: { label: 'Rating', ops: ['gte', 'lte'], kind: 'number' },
  plays: { label: 'Times played', ops: ['lte', 'gte'], kind: 'number' },
  added: { label: 'Added in the last (days)', ops: ['lte'], kind: 'number' },
  year: { label: 'Year', ops: ['between', 'gte', 'lte'], kind: 'number' },
  energy: { label: 'Energy (1–10)', ops: ['gte', 'lte', 'between'], kind: 'number' },
  length: { label: 'Length (minutes)', ops: ['lte', 'gte'], kind: 'number' },
};
export const SMART_OPS = { between: 'between', gte: 'at least', lte: 'at most', is: 'is', fits: 'mixes with', contains: 'contains', not: 'does not contain' };

function ruleTest(rule, now = Date.now()) {
  const { field, op } = rule;
  const value = rule.value;
  const get = {
    bpm: (t) => t.bpm,
    rating: (t) => t.rating || 0,
    plays: (t) => t.plays || 0,
    year: (t) => t.year,
    energy: (t) => t.energy,
    length: (t) => (t.duration || 0) / 60,
    added: (t) => (t.addedAt ? (now - Date.parse(t.addedAt)) / 86400000 : Infinity),
  }[field];
  if (field === 'key') {
    const k = typeof value === 'number' ? value : parseKeyText(value);
    if (k == null) return () => true;
    return op === 'fits' ? (t) => hasKey(t.key) && !!keyRelation(t.key, k) : (t) => t.key === k;
  }
  if (SMART_FIELDS[field]?.kind === 'text') {
    const v = String(value || '').toLowerCase();
    const has = (t) => String(t[field] || '').toLowerCase().includes(v);
    return op === 'not' ? (t) => !has(t) : has;
  }
  if (!get) return () => true;
  const n = Number(Array.isArray(value) ? value[0] : value);
  const hi = Number(Array.isArray(value) ? value[1] : value);
  if (op === 'between') return (t) => get(t) != null && get(t) >= n && get(t) <= hi;
  if (op === 'gte') return (t) => get(t) != null && get(t) >= n;
  if (op === 'lte') return (t) => get(t) != null && get(t) <= n;
  return () => true;
}

/** The tracks a smart playlist holds. */
export function smartFilter(tracks, spec) {
  const rules = (spec?.rules || []).map((r) => ruleTest(r));
  if (!rules.length) return [];
  const any = spec.match === 'any';
  return tracks.filter((t) => (any ? rules.some((r) => r(t)) : rules.every((r) => r(t))));
}

// ---------------------------------------------------------------- duplicates

const norm = (s) => String(s || '').toLowerCase().replace(/\((original|extended|radio)\s+(mix|edit|version)\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Groups of tracks that look like the same recording: the same artist and title (ignoring
 * case, punctuation and "(Original Mix)"), and lengths within 2 seconds when both are known.
 */
export function findDuplicates(tracks) {
  const groups = new Map();
  for (const t of tracks) {
    const k = `${norm(t.artist)}|${norm(t.title)}`;
    if (k === '|') continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // Split by length: two edits of a song (3:30 and 7:10) aren't duplicates.
    const sorted = [...list].sort((a, b) => (a.duration || 0) - (b.duration || 0));
    let group = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const a = group[group.length - 1].duration;
      const b = sorted[i].duration;
      if (!a || !b || Math.abs(a - b) <= 2) group.push(sorted[i]);
      else {
        if (group.length > 1) out.push(group);
        group = [sorted[i]];
      }
    }
    if (group.length > 1) out.push(group);
  }
  return out;
}
