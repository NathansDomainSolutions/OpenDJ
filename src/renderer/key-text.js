// Keys typed as text, the way other DJ software and people write them: "Am", "8A" (Camelot),
// "1m" (Open Key), "F# minor", "Dbmaj". The same rules as parseKey in ../tags.js (main process).
// Returns 0–11 (major) or 12–23 (minor), or null.

const PITCH = { C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, FB: 4, 'E#': 5, F: 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11, CB: 11, 'B#': 0 };

export function parseKeyText(text) {
  if (text == null) return null;
  const s = String(text).trim();
  if (!s) return null;
  let m = /^(\d{1,2})\s*([ABab])$/.exec(s);
  if (m && +m[1] >= 1 && +m[1] <= 12) {
    const major = [...Array(12).keys()].find((p) => ((p * 7 + 7) % 12) + 1 === +m[1]);
    return m[2].toUpperCase() === 'B' ? major : 12 + ((major + 9) % 12);
  }
  m = /^(\d{1,2})\s*([dm])$/.exec(s);
  if (m && +m[1] >= 1 && +m[1] <= 12) {
    const major = ((+m[1] - 1) * 7) % 12;
    return m[2] === 'd' ? major : 12 + ((major + 9) % 12);
  }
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
