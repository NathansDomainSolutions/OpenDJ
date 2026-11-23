// Sync out: the deck on air's beat, for other gear.
//  • MIDI clock (24 pulses a beat, Start / Stop) to any MIDI output: drum machines, lighting
//    desks, another computer. Timed on the audio clock and sent ahead with timestamps, so it
//    doesn't jitter with the page.
//  • OSC over the network: /oscardj/beat (beat in bar, bar), /oscardj/bpm, /oscardj/phrase,
//    /oscardj/track — for lighting and visuals software (Resolume, QLC+, TouchDesigner…).
// Ableton Link isn't here: its library is GPL, and building it in would make OscarDJ GPL too.
import { api, $, mixer, leadDeck, store, toast, cleanErr, escapeHtml, state } from './core.js';

const TICK = 0.02; // seconds between scheduling passes
const AHEAD = 0.12; // seconds scheduled ahead
const PPQ = 24;

let midi = null;
let out = null;
let lastK = null; // the last pulse sent, in 1/24 beats of the lead deck
let lastDeck = null;
let running = false;
let lastPhrase = null;
let lastTrack = null;

/** Context time → performance.now() time at which it's heard. */
function toPerf(t) {
  const ts = mixer.ctx.getOutputTimestamp?.();
  if (!ts?.performanceTime) return performance.now() + (t - mixer.ctx.currentTime) * 1000;
  return ts.performanceTime + (t - ts.contextTime) * 1000;
}

const osc = () => store.get('oscOn') === 'on';
function sendOsc(messages) {
  if (!osc()) return;
  api.osc?.send({ host: store.get('oscHost', '127.0.0.1'), port: Number(store.get('oscPort', 9000)), messages });
}

function pass() {
  const deck = leadDeck();
  const playing = !!deck?.playing && !!deck.grid && !deck.motion;
  if (!playing) {
    if (running) {
      out?.send([0xfc]); // Stop
      running = false;
      sendOsc([['/oscardj/playing', 'i', 0]]);
    }
    lastK = null;
    return;
  }
  const now = mixer.ctx.currentTime;
  const g = deck.grid;
  if (deck !== lastDeck) {
    lastDeck = deck;
    lastK = null;
  }
  const b0 = g.beatAt(deck.positionAt(now));
  const perBeat = deck.beatSeconds || 0.5; // heard seconds per beat
  const kNow = Math.floor(b0 * PPQ);
  // A jump (hot cue, loop, beat jump) or a new lead deck: pick the pulses up from here.
  if (lastK == null || Math.abs(kNow - lastK) > PPQ * 2) lastK = kNow;
  if (!running) {
    out?.send([0xfa]); // Start
    running = true;
    sendOsc([['/oscardj/playing', 'i', 1]]);
  }
  const kEnd = Math.floor((b0 + AHEAD / perBeat) * PPQ);
  const delay = deck.fxDelay || 0; // decks reach the speakers a moment after they're rendered
  for (let k = lastK + 1; k <= kEnd; k++) {
    const t = now + (k / PPQ - b0) * perBeat + delay;
    const at = toPerf(t);
    out?.send([0xf8], at);
    if (k % PPQ === 0) {
      const beat = k / PPQ;
      const n = g.beatsPerBar || 4;
      const inBar = ((beat % n) + n) % n;
      const wait = Math.max(0, at - performance.now());
      setTimeout(() => beatEvents(deck, beat, inBar, n), wait);
    }
  }
  lastK = Math.max(lastK, kEnd);
}

function beatEvents(deck, beat, inBar, n) {
  if (!osc()) return;
  const msgs = [['/oscardj/beat', 'ii', inBar + 1, Math.floor(beat / n) + 1], ['/oscardj/bpm', 'f', Math.round((deck.effectiveBpm || 0) * 100) / 100]];
  const pos = deck.position;
  const phrase = deck.track?.phrases?.findLast?.((p) => p.start <= pos + 0.05);
  if (phrase && phrase !== lastPhrase) {
    lastPhrase = phrase;
    msgs.push(['/oscardj/phrase', 's', phrase.label]);
  }
  if (deck.track && deck.track !== lastTrack) {
    lastTrack = deck.track;
    msgs.push(['/oscardj/track', 'sss', deck.name, deck.track.title || '', deck.track.artist || '']);
  }
  sendOsc(msgs);
}

async function listMidi() {
  const sel = $('#midiOut');
  try {
    midi ||= await navigator.requestMIDIAccess({ sysex: false });
  } catch (err) {
    sel.innerHTML = '<option value="">MIDI isn’t available here</option>';
    return;
  }
  const ports = [...midi.outputs.values()];
  const saved = store.get('midiOut', '');
  sel.innerHTML = '<option value="">Off</option>' + ports.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || p.id)}</option>`).join('');
  sel.value = ports.some((p) => p.id === saved) ? saved : '';
  out = ports.find((p) => p.id === sel.value) || null;
  midi.onstatechange = () => listMidi();
}

export function setupClockOut() {
  $('#midiOut').addEventListener('change', (e) => {
    store.set('midiOut', e.target.value);
    running = false;
    listMidi().then(() => out && toast(`MIDI clock to ${out.name}.`));
  });
  const on = $('#oscOn');
  const host = $('#oscHost');
  const port = $('#oscPort');
  on.checked = osc();
  host.value = store.get('oscHost', '127.0.0.1');
  port.value = store.get('oscPort', '9000');
  on.addEventListener('change', () => store.set('oscOn', on.checked ? 'on' : 'off'));
  host.addEventListener('change', () => store.set('oscHost', host.value.trim() || '127.0.0.1'));
  port.addEventListener('change', () => {
    const p = Math.round(Number(port.value));
    if (p >= 1 && p <= 65535) store.set('oscPort', p);
    else {
      port.value = store.get('oscPort', '9000');
      toast('A port is a number from 1 to 65535.', 'error');
    }
  });
  for (const el of [host, port]) el.addEventListener('keydown', (e) => e.stopPropagation());
  // MIDI is only asked for once it's been used (or Settings is opened).
  if (store.get('midiOut')) listMidi().catch((err) => toast(`MIDI: ${cleanErr(err)}`, 'error'));
  $('#settingsBtn').addEventListener('click', () => listMidi().catch(() => {}));
  setInterval(pass, TICK * 1000);
  state.clockOut = { pass };
}
