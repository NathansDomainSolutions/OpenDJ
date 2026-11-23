// Hot cues and beat-grid fixes (÷2, ×2, Tap, Beat 1, 4/4 ↔ 3/4).
import { mixToMono, detectMeter } from '../analysis.js';
import { mixer, group, fmtTime, toast, ui, saveTrack, HOTCUE_COLORS } from './core.js';
import { popMenu } from './menu.js';
import { analyse } from './load.js';
import { relink } from './sync-ui.js';
import { renderLibrary } from './library.js';
import { renderTempo } from './deck.js';

export const HOTCUES = 8;

/** A track's hot cues as 8 slots: { pos, name, color, loop (beats) } or null. */
export function cueSlots(t) {
  const cues = Array.isArray(t?.cues) ? t.cues : [];
  const info = Array.isArray(t?.cueInfo) ? t.cueInfo : [];
  return Array.from({ length: HOTCUES }, (_, i) => (cues[i] == null ? null : { pos: cues[i], name: info[i]?.name || '', color: info[i]?.color || HOTCUE_COLORS[i], loop: info[i]?.loop || null }));
}

function saveCues(t, slots) {
  saveTrack(t, {
    cues: slots.map((c) => (c ? c.pos : null)),
    cueInfo: slots.map((c, i) => (c && (c.name || c.loop || c.color !== HOTCUE_COLORS[i]) ? { name: c.name || undefined, color: c.color !== HOTCUE_COLORS[i] ? c.color : undefined, loop: c.loop || undefined } : null)),
  });
}

export function renderHotcues(name) {
  const t = mixer.decks[name].track;
  const slots = cueSlots(t);
  ui[name].hotcues.forEach((btn, i) => {
    const c = slots[i];
    btn.classList.toggle('set', !!c);
    btn.classList.toggle('loopcue', !!c?.loop);
    btn.style.setProperty('--hc', c ? c.color : '');
    const label = c ? (c.name ? c.name : String(i + 1)) : String(i + 1);
    if (btn.textContent !== label) btn.textContent = label;
    btn.title = c
      ? `Hot cue ${i + 1}${c.name ? ` “${c.name}”` : ''} at ${fmtTime(c.pos, true)}${c.loop ? `, a ${+c.loop.toFixed(3)}-beat loop` : ''} (right-click: name, colour, delete)`
      : `Set hot cue ${i + 1}${mixer.decks[name].loop ? ' (saves the loop)' : ''}`;
    if (btn.dataset.key) btn.title += ` [${btn.dataset.key}]`;
  });
}

/** Press a hot cue: set it (inside a loop: save the loop) or jump to it. `held`: a Slip return follows on release. */
export function hotcue(name, i, { held = false } = {}) {
  const deck = mixer.decks[name];
  const t = deck.track;
  if (!t) return;
  const slots = cueSlots(t);
  const c = slots[i];
  if (!c) {
    slots[i] = deck.loop
      ? { pos: deck.loop.start, name: '', color: HOTCUE_COLORS[i], loop: deck.loop.beats || null }
      : { pos: deck.snapToBeat(deck.position), name: '', color: HOTCUE_COLORS[i], loop: null };
    saveCues(t, slots);
    renderHotcues(name);
    return;
  }
  if (held && deck.slip && deck.playing) {
    deck.slipStart();
    deck.heldCue = i;
  }
  const at = deck.playing ? group.quantizeSeek(deck, c.pos) : c.pos;
  if (c.loop && deck.grid) {
    // A loop cue: into the saved loop, from its start.
    deck.loop = null;
    deck.seek(at);
    deck.engageLoop(c.pos, Math.min(deck.duration, deck.grid.posAt(deck.grid.beatAt(c.pos) + c.loop)), c.loop, at);
  } else deck.seek(at);
  if (!deck.playing) deck.cuePoint = c.pos;
}

/** A held hot cue let go: with Slip, back to where the track would be. */
export function hotcueRelease(name, i) {
  const deck = mixer.decks[name];
  if (deck.heldCue !== i) return;
  deck.heldCue = null;
  if (deck.loop && cueSlots(deck.track)[i]?.loop) deck.exitLoop(); // also slips back
  else deck.slipEnd();
}

export function clearHotcue(name, i) {
  const t = mixer.decks[name].track;
  const slots = cueSlots(t);
  if (!slots[i]) return;
  slots[i] = null;
  saveCues(t, slots);
  renderHotcues(name);
}

/** Right-click: rename, recolour or delete a hot cue. */
export function hotcueMenu(name, i, anchor) {
  const t = mixer.decks[name].track;
  const slots = cueSlots(t);
  const c = slots[i];
  if (!c) return;
  const update = (patch) => {
    const now = cueSlots(mixer.decks[name].track);
    if (!now[i] || mixer.decks[name].track !== t) return;
    Object.assign(now[i], patch);
    saveCues(t, now);
    renderHotcues(name);
  };
  popMenu(anchor, [
    { heading: `Hot cue ${i + 1} · ${fmtTime(c.pos, true)}${c.loop ? ` · ${+c.loop.toFixed(3)}-beat loop` : ''}` },
    { input: true, value: c.name, placeholder: 'Name (Enter to save)', onEnter: (v) => update({ name: v.trim().slice(0, 24) }) },
    { swatches: CUE_PALETTE, current: c.color, onPick: (color) => update({ color }) },
    { separator: true },
    { label: 'Delete', onClick: () => clearHotcue(name, i) },
  ]);
}

const CUE_PALETTE = ['#ff5c6c', '#ff9f43', '#ffd24d', '#a3e635', '#42d392', '#2ec5ff', '#4d7cff', '#8b7bff', '#ff6bd6', '#e8e8e8'];

export async function scaleBpm(name, k) {
  const deck = mixer.decks[name];
  const t = deck.track;
  if (!t?.bpm || !deck.buffer) return;
  const bpm = Math.round(t.bpm * k * 1000) / 1000;
  if (bpm < 40 || bpm > 300) return;
  const ch = [];
  for (let c = 0; c < deck.buffer.numberOfChannels; c++) ch.push(deck.buffer.getChannelData(c));
  const mono = mixToMono(ch);
  // A track with a tempo map keeps its beats where they are: only every other one counts (÷2), or the ones between too (×2).
  const fit = t.warp ? null : await analyse('fitAt', mono.slice(), deck.buffer.sampleRate, { bpm }).catch(() => null);
  if (deck.track !== t) return; // another track was loaded meanwhile
  const patch = { bpm: fit?.bpm ?? bpm, gridSource: 'user' };
  if (fit?.offset != null) {
    const meter = detectMeter(mono, deck.buffer.sampleRate, patch.bpm, fit.offset);
    Object.assign(patch, { beatOffset: fit.offset, beatsPerBar: meter?.beatsPerBar ?? 4, downbeat: meter ? meter.downbeat : fit.offset });
  }
  saveTrack(t, patch);
  renderTempo(name);
  renderLibrary();
  relink(name);
}

/** Track position you're hearing right now: what's rendered minus the fx node's and the device's delay. */
function heardPosition(deck) {
  const ctx = mixer.ctx;
  return Math.max(0, deck.position - (deck.fxDelay + (ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * deck.speed);
}

export function beatHere(name) {
  const deck = mixer.decks[name];
  const t = deck.track;
  if (!t?.bpm) return toast('Set a BPM first (TAP along with the beat).');
  const period = 60 / t.bpm;
  const heard = deck.grid.musical(heardPosition(deck)); // the grid lives in musical time (see beatgrid.js)
  const offset = ((heard % period) + period) % period;
  saveTrack(t, { beatOffset: offset, downbeat: heard, gridSource: 'user' });
  toast(`Deck ${name}: the playhead is now beat 1 of the bar.`);
  relink(name);
}

export function cycleMeter(name) {
  const t = mixer.decks[name].track;
  if (!t?.bpm) return;
  saveTrack(t, { beatsPerBar: (t.beatsPerBar || 4) === 4 ? 3 : 4 });
  renderTempo(name);
}

export function setupTap(name) {
  const btn = ui[name].tap;
  let taps = [];
  let timer = null;
  const tap = () => {
    const deck = mixer.decks[name];
    if (!deck.track) return;
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
    taps.push(now);
    btn.classList.add('tapping');
    clearTimeout(timer);
    timer = setTimeout(() => {
      btn.classList.remove('tapping');
      taps = [];
    }, 2200);
    if (taps.length >= 4) {
      const intervals = taps.slice(1).map((t, i) => t - taps[i]);
      const avg = intervals.slice(-8).reduce((a, b) => a + b, 0) / Math.min(8, intervals.length);
      const tapped = 60000 / avg; // tempo as heard (includes current pitch)
      const bpm = Math.round((tapped / deck.rate) * 1000) / 1000;
      const period = 60 / bpm;
      const heard = heardPosition(deck);
      const offset = ((heard % period) + period) % period;
      // Taps mark beats, not beat 1: keep the old bar start, moved onto the nearest new beat.
      const old = deck.track.downbeat ?? offset;
      // A tapped tempo is one steady tempo: it replaces any tempo map.
      saveTrack(deck.track, { bpm, beatOffset: offset, downbeat: offset + Math.round((old - offset) / period) * period, warp: null, variable: false, gridSource: 'user' });
      renderTempo(name);
      renderLibrary();
      relink(name);
    }
  };
  btn.addEventListener('pointerdown', tap);
  ui[name].tapFn = tap;
}
