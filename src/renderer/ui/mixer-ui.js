// The mixer: channel strips, crossfader / 4-deck XY pad, master volume, and the SFX pads.
import { SOUNDS } from '../sfx.js';
import { $, $$, mixer, DECKS, state, escapeHtml, leadDeck, fourDecks, clamp, store, pick } from './core.js';
import { Knob } from './knob.js';
import { snapOn } from './sync-ui.js';
import { renderLibrarySoon } from './library.js';
import { buildFxSlots } from './fx-ui.js';

export function buildMixer() {
  state.knobs = {};
  for (const name of DECKS) {
    const deck = mixer.decks[name];
    const strip = $(`.strip[data-deck="${name}"]`);
    $(`#deck${name} .deck-body`).append(strip); // each deck carries its own channel strip, facing the centre
    state.knobs[name] = [];
    for (const el of $$('.knob', strip)) {
      const p = el.dataset.param;
      if (p === 'trim') state.knobs[name].push(new Knob(el, { min: -12, max: 12, value: 0, bipolar: true, onChange: (v) => deck.setTrim(v) }));
      else if (p === 'filter') state.knobs[name].push(new Knob(el, { min: -1, max: 1, value: 0, bipolar: true, onChange: (v) => deck.setFilter(v) }));
      else state.knobs[name].push(new Knob(el, { min: -26, max: 6, value: 0, bipolar: true, onChange: (v) => deck.setEq(p, v) }));
    }
    const fader = $('.channel-fader', strip);
    fader.addEventListener('input', () => deck.setFader(Number(fader.value)));
    // Headphone cue for this channel (pre-fader).
    const cue = document.createElement('button');
    cue.className = 'cue-btn';
    cue.textContent = 'CUE';
    cue.title = `Hear deck ${name} in the headphones (before its fader)`;
    cue.setAttribute('aria-pressed', 'false');
    cue.addEventListener('click', () => deck.setCue(!deck.cueOn));
    $('.knobs', strip).append(cue);
    deck.on((type) => {
      if (type !== 'cueMonitor') return;
      cue.classList.toggle('on', deck.cueOn);
      cue.setAttribute('aria-pressed', String(deck.cueOn));
    });
  }

  // Headphones: cue / master blend and level.
  state.phonesKnobs = {
    mix: new Knob($('#phonesMix'), { min: 0, max: 1, value: Number(store.get('phonesMix', 0)), reset: 0, onChange: (v) => (mixer.setPhonesMix(v), store.set('phonesMix', v)) }),
    level: new Knob($('#phonesLevel'), { min: 0, max: 1.2, value: Number(store.get('phonesLevel', 0.8)), reset: 0.8, onChange: (v) => (mixer.setPhonesLevel(v), store.set('phonesLevel', v)) }),
  };
  mixer.setPhonesMix(state.phonesKnobs.mix.value);
  mixer.setPhonesLevel(state.phonesKnobs.level.value);

  // Colour FX: what every channel's colour knob does.
  const color = $('#colorFx');
  const setColor = (type) => {
    if (![...color.options].some((o) => o.value === type)) type = 'filter';
    color.value = type;
    mixer.setColorFx(type);
    for (const n of DECKS) {
      const k = state.knobs[n].find((x) => x.el.dataset.param === 'filter');
      k?.el.querySelector('.k-label') && (k.el.querySelector('.k-label').textContent = color.selectedOptions[0].textContent.split(' ')[0]);
      if (k) mixer.decks[n].setFilter(k.value); // the knob keeps its place; the new effect takes it from there
    }
    store.set('colorFx', type);
  };
  color.addEventListener('change', () => setColor(color.value));
  color.addEventListener('keydown', (e) => e.stopPropagation());
  setColor(store.get('colorFx', 'filter'));
  const xf = $('#crossfader');
  xf.addEventListener('input', () => {
    mixer.setCrossfader(Number(xf.value));
    renderLibrarySoon(); // the side it favours is the deck the library matches against
  });
  xf.addEventListener('dblclick', () => {
    xf.value = 0.5;
    xf.dispatchEvent(new Event('input'));
  });
  const snap = $('#snapBtn');
  const setSnap = (on) => {
    snap.classList.toggle('on', on);
    snap.setAttribute('aria-pressed', String(on));
    for (const d of Object.values(mixer.decks)) d.quantize = on; // loops and jumps land on the beat
    store.set('snap', on ? 'on' : 'off');
  };
  snap.addEventListener('click', () => setSnap(!snapOn()));
  const phrase = $('#phraseBtn');
  const setPhrase = (on) => {
    phrase.classList.toggle('on', on);
    phrase.setAttribute('aria-pressed', String(on));
    store.set('phraseSync', on ? 'on' : 'off');
  };
  phrase.addEventListener('click', () => setPhrase(!phrase.classList.contains('on')));
  setPhrase(store.get('phraseSync') === 'on');
  setSnap(!['off', '0'].includes(store.get('snap')));

  // 4-deck XY pad: x = left (A, C) to right (B, D), y = top (A, B) to bottom (C, D).
  const pad = $('#xyPad');
  const puck = $('.xy-puck', pad);
  let padY = 0.5;
  const placePuck = () => {
    puck.style.left = `${Number(xf.value) * 100}%`;
    puck.style.top = `${padY * 100}%`;
  };
  const setPad = (x, y) => {
    xf.value = x;
    padY = clamp(y);
    mixer.setCrossfader(Number(xf.value));
    mixer.setCrossfaderY(fourDecks() ? padY : null);
    placePuck();
  };
  const fromPointer = (e) => {
    const r = pad.getBoundingClientRect();
    setPad(clamp((e.clientX - r.left) / r.width), (e.clientY - r.top) / r.height);
  };
  let padDrag = false;
  pad.addEventListener('pointerdown', (e) => {
    padDrag = true;
    pad.setPointerCapture(e.pointerId);
    pad.classList.add('grabbing');
    fromPointer(e);
  });
  pad.addEventListener('pointermove', (e) => padDrag && fromPointer(e));
  const endPad = () => {
    padDrag = false;
    pad.classList.remove('grabbing');
  };
  pad.addEventListener('pointerup', endPad);
  pad.addEventListener('pointercancel', endPad);
  pad.addEventListener('dblclick', () => setPad(0.5, 0.5));
  xf.addEventListener('input', placePuck); // the arrow keys move x; keep the puck with it
  state.applyXY = () => setPad(Number(xf.value), padY);
  placePuck();

  const mv = $('#masterVol');
  mv.addEventListener('input', () => mixer.setMasterVolume(Number(mv.value)));
  mixer.setMasterVolume(Number(mv.value));

  const curves = $$('#curveSeg button');
  curves.forEach((b) =>
    b.addEventListener('click', () => {
      pick(curves, (x) => x === b);
      mixer.setCurve(b.dataset.curve);
    }),
  );
}

function playSfx(sound, pad) {
  mixer.resume();
  const ctx = mixer.ctx;
  const deck = leadDeck();
  const beat = deck ? 60 / deck.effectiveBpm : 0.5;
  let t = ctx.currentTime + 0.01;
  if (deck && $('#sfxQuantize').checked) {
    // Next beat of the lead deck, on the audio clock.
    const p = deck.position;
    const next = deck.grid.posAt(Math.ceil(deck.grid.beatAt(p) + 0.02));
    // Decks reach the speakers through the fx node, a moment later; SFX don't, so wait that out too.
    t = ctx.currentTime + (next - p) / deck.speed + deck.fxDelay;
  }
  sound.play(ctx, mixer.sfx, t, beat);
  pad.classList.remove('hit');
  setTimeout(() => {
    void pad.offsetWidth;
    pad.classList.add('hit');
  }, Math.max(0, (t - ctx.currentTime) * 1000));
}

export function setupSfx() {
  // Master FX, timed to the deck on air; re-timed when that deck or its tempo changes.
  mixer.masterFx.source = () => leadDeck();
  buildFxSlots($('#masterFxSlots'), mixer.masterFx, { key: 'master', master: true });
  let last = '';
  setInterval(() => {
    const lead = leadDeck();
    const now = lead ? `${lead.name}|${lead.rate.toFixed(4)}|${lead.playing}` : '';
    if (now !== last) mixer.masterFx.sync();
    else mixer.masterFx.retime();
    last = now;
  }, 400);

  $('#sfxGrid').innerHTML = SOUNDS.map((s, i) => `<button class="sfx-pad" data-i="${i}">${escapeHtml(s.label)}</button>`).join('');
  $('#sfxGrid').addEventListener('pointerdown', (e) => {
    const pad = e.target.closest('.sfx-pad');
    if (pad) playSfx(SOUNDS[pad.dataset.i], pad);
  });
  $('#sfxLevel').addEventListener('input', (e) => mixer.sfx.gain.setTargetAtTime(Number(e.target.value), mixer.ctx.currentTime, 0.01));
}
