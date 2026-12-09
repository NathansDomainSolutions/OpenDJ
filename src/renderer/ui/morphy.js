// Settings → Fun → Morphy lightning: pressing Play strikes lightning across the window, Paul
// Morphy (1859 portrait, public domain, img/morphy.jpg) flashes behind it, and a thunderclap
// plays very loudly. The thunder is synthesized once (no sample file) and goes straight into
// the master limiter: past the master volume, as loud as the output allows without clipping.
import { $, mixer, store, pick, $$ } from './core.js';

const KEY = 'morphy';
let thunder = null; // AudioBuffer, made on first use
let busyUntil = 0;

export const morphyOn = () => store.get(KEY) === 'on';

/** About four seconds of thunder: a sharp crack, crackle, then a long rolling rumble. */
function makeThunder(ctx) {
  const sr = ctx.sampleRate;
  const n = Math.round(sr * 4.2);
  const buf = ctx.createBuffer(2, n, sr);
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let ch = 0; ch < 2; ch++) {
    seed = 12345 + ch * 777;
    const d = buf.getChannelData(ch);
    let brown = 0, lp1 = 0, lp2 = 0, hp = 0, prev = 0;
    // A few rolls of the rumble: slow swells at random times.
    const rolls = [0.25, 0.9, 1.6, 2.5].map((t, i) => ({ t: t + 0.1 * rnd(), a: [1, 0.8, 0.65, 0.45][i] }));
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const w = rnd();
      // Crack: bright noise, instant attack, gone in ~120 ms.
      hp = 0.6 * (hp + w - prev);
      prev = w;
      const crack = hp * Math.exp(-t / 0.045) * 1.6 + w * (t < 0.35 ? Math.exp(-t / 0.08) * (Math.random() < 0.02 ? 3 : 0.4) : 0);
      // Rumble: brown noise through two low-passes (~90 Hz), swelling with the rolls.
      brown = Math.max(-1, Math.min(1, brown + w * 0.06)) * 0.998;
      lp1 += 0.015 * (brown - lp1);
      lp2 += 0.015 * (lp1 - lp2);
      let swell = 0;
      for (const r of rolls) if (t > r.t) swell += r.a * (1 - Math.exp(-(t - r.t) / 0.08)) * Math.exp(-(t - r.t) / 0.9);
      const rumble = lp2 * 14 * swell * Math.min(1, (4.2 - t) / 0.6);
      d[i] = crack + rumble;
    }
  }
  // Normalize to full scale: "very loudly".
  let peak = 0;
  for (let ch = 0; ch < 2; ch++) for (const v of buf.getChannelData(ch)) peak = Math.max(peak, Math.abs(v));
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] = d[i] / peak;
  }
  return buf;
}

/** A jagged bolt from the top of the screen to the bottom, in the overlay's 100 × 300 box. */
function boltPath() {
  let x = 30 + Math.random() * 40;
  let d = `M${x.toFixed(1)} 0`;
  const branches = [];
  for (let y = 0; y < 300; ) {
    y += 8 + Math.random() * 22;
    x = Math.max(4, Math.min(96, x + (Math.random() - 0.5) * 26));
    d += ` L${x.toFixed(1)} ${Math.min(300, y).toFixed(1)}`;
    if (Math.random() < 0.18) branches.push([x, y]);
  }
  for (const [bx, by] of branches) {
    let x2 = bx, y2 = by;
    d += ` M${bx.toFixed(1)} ${by.toFixed(1)}`;
    for (let k = 0; k < 3; k++) {
      x2 += (Math.random() - 0.5) * 30;
      y2 += 10 + Math.random() * 18;
      d += ` L${x2.toFixed(1)} ${y2.toFixed(1)}`;
    }
  }
  return d;
}

/** Strike: the flash and the thunder. Presses within the same strike don't stack. */
export function strike() {
  const now = performance.now();
  if (now < busyUntil) return;
  busyUntil = now + 1600;
  const ctx = mixer.ctx;
  mixer.resume();
  thunder ??= makeThunder(ctx);
  const src = ctx.createBufferSource();
  src.buffer = thunder;
  const gain = ctx.createGain();
  gain.gain.value = 1;
  src.connect(gain).connect(mixer.limiter); // after the master volume, into the limiter
  src.onended = () => gain.disconnect();
  src.start();

  const el = $('#morphy');
  const bolt = $('.bolt', el);
  bolt.style.left = `${10 + Math.random() * 60}vw`;
  $('path', bolt).setAttribute('d', boltPath());
  el.hidden = false;
  // Flash, dark, flash with Morphy, flicker, then fade. Opacity only, so it stays on the compositor.
  const a = el.animate(
    [
      { opacity: 0, backgroundColor: '#fff', offset: 0 },
      { opacity: 1, backgroundColor: '#fff', offset: 0.03 },
      { opacity: 0.1, backgroundColor: '#000', offset: 0.08 },
      { opacity: 1, backgroundColor: '#000', offset: 0.12 },
      { opacity: 0.35, backgroundColor: '#000', offset: 0.18 },
      { opacity: 1, backgroundColor: '#000', offset: 0.24 },
      { opacity: 0.9, backgroundColor: '#000', offset: 0.5 },
      { opacity: 0, backgroundColor: '#000', offset: 1 },
    ],
    { duration: 1500, easing: 'linear' },
  );
  a.onfinish = () => (el.hidden = true);
}

/** The setting: Off / On, plus a Test button. */
export function setupMorphy() {
  const buttons = $$('#morphySeg button');
  const show = () => pick(buttons, (b) => (b.dataset.morphy === 'on') === morphyOn());
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      store.set(KEY, b.dataset.morphy);
      show();
    }),
  );
  $('#morphyTest').addEventListener('click', () => {
    $('#settingsDialog').close(); // a modal dialog sits above everything, the flash included
    busyUntil = 0;
    strike();
  });
  show();
}

/** Called when the user presses Play on a deck that has a track. */
export function onPlayPressed() {
  if (morphyOn()) strike();
}
