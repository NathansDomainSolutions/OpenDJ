// Effects.
//
// FxChain: beat effects. Each deck has one, after its channel fader (so an echo or a reverb
// rings on when the fader closes), and the master has one before the limiter. Every effect
// times itself from a deck's beat grid: the deck's own, or for the master the deck on air.
//   gate → phaser → flanger → crush → (echo, ping-pong, spiral: sends with tails) → reverb (send with tail)
// Roll isn't a sound here: it asks the deck to loop a slice and slip back (see Deck.startRoll).
//
// ColorFx: the one-knob "sound colour" effect on each channel (Filter, Space, Dub echo, Noise,
// Crush), picked for all channels at once like a club mixer. Centre = off; the two sides are
// the low-pass and high-pass flavours of the effect.

// Effect types. `divs`: the beat divisions the rate button steps through; `div` the default.
// gate: steps per beat. echo, ping-pong, spiral, roll: beats per repeat. phaser: beats per sweep.
export const FX_TYPES = {
  echo: { label: 'Echo', divs: [0.25, 0.5, 0.75, 1, 2], div: 0.75, amount: 0.5 },
  reverb: { label: 'Reverb', amount: 0.4 },
  gate: { label: 'Gate', divs: [1, 2, 4], div: 2, amount: 0.7 },
  flanger: { label: 'Flanger', amount: 0.5 },
  phaser: { label: 'Phaser', divs: [1, 2, 4, 8], div: 4, amount: 0.6 },
  pingpong: { label: 'Ping-pong', divs: [0.25, 0.5, 0.75, 1], div: 0.5, amount: 0.5 },
  crush: { label: 'Crush', amount: 0.5 },
  spiral: { label: 'Spiral', divs: [0.25, 0.5, 1], div: 0.5, amount: 0.6 },
  roll: { label: 'Roll', divs: [0.0625, 0.125, 0.25, 0.5, 1], div: 0.25, amount: 1, deckOnly: true },
};

/** "¾" for 0.75 beats, "⅛" for gate steps of 8 per beat, and so on. */
export function divLabel(type, div) {
  if (type === 'gate') return { 1: '¼', 2: '⅛', 4: '⅟₁₆' }[div] || '';
  return { 0.0625: '⅟₁₆', 0.125: '⅛', 0.25: '¼', 0.5: '½', 0.75: '¾', 1: '1', 2: '2', 4: '4', 8: '8' }[div] ?? String(div);
}

const MAX_DELAY = 4; // seconds: 2 beats at 60 BPM

export class FxChain {
  /**
   * `deck`: the deck this chain belongs to (null for the master). `shared`: the mixer, for
   * the reverb's impulse and the crusher worklet. `source()`: the deck to time effects from.
   */
  constructor(ctx, deck, shared = null) {
    this.ctx = ctx;
    this.deck = deck;
    this.shared = shared;
    this.source = () => deck;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.state = {};
    for (const [name, t] of Object.entries(FX_TYPES)) {
      if (t.deckOnly && !deck) continue;
      this.state[name] = { on: false, amount: t.amount, ...(t.divs ? { div: t.div } : {}) };
    }
    this.rollHook = null; // (on, beats) → the deck loops a slice and slips back

    // Gate: gain = 1 − depth·(1 − wave)/2, where wave swings −1..1 and is +1 (open) on the step.
    this.gate = ctx.createGain();
    this.gateDepth = ctx.createGain(); // scales the oscillator into the gain
    this.gateDepth.gain.value = 0;
    this.gateDepth.connect(this.gate.gain);
    // A soft square from odd sine harmonics: open (+1) for the first half of each step,
    // starting right on the step, closed for the second half. Tapered so the edges don't click.
    const n = 8;
    const real = new Float32Array(n * 2);
    const imag = new Float32Array(n * 2);
    for (let k = 1; k < n * 2; k += 2) imag[k] = (4 / (Math.PI * k)) * Math.cos((Math.PI * k) / (4 * n));
    this.gateWave = ctx.createPeriodicWave(real, imag, { disableNormalization: true });
    this.gateOsc = null;

    // Phaser: four all-pass stages swept by a beat-synced LFO, with a little feedback.
    this.phDry = ctx.createGain();
    this.phWet = ctx.createGain();
    this.phWet.gain.value = 0;
    this.phMix = ctx.createGain();
    this.phFb = ctx.createGain();
    this.phFb.gain.value = 0;
    this.phStages = [0, 1, 2, 3].map(() => {
      const f = ctx.createBiquadFilter();
      f.type = 'allpass';
      f.frequency.value = 900;
      f.Q.value = 0.6;
      return f;
    });
    this.phLfo = ctx.createOscillator();
    this.phLfo.frequency.value = 0.25;
    this.phDepth = ctx.createGain();
    this.phDepth.gain.value = 650;
    this.phLfo.connect(this.phDepth);
    for (const f of this.phStages) this.phDepth.connect(f.frequency);
    this.phLfo.start();

    // Flanger: dry + (delay ← LFO, with feedback) · wet.
    this.flDry = ctx.createGain();
    this.flWet = ctx.createGain();
    this.flWet.gain.value = 0;
    this.flDelay = ctx.createDelay(0.02);
    this.flDelay.delayTime.value = 0.003;
    this.flFeedback = ctx.createGain();
    this.flFeedback.gain.value = 0;
    this.flLfo = ctx.createOscillator();
    this.flLfo.frequency.value = 0.25;
    const sweep = ctx.createGain();
    sweep.gain.value = 0.002; // ±2 ms around 3 ms
    this.flLfo.connect(sweep).connect(this.flDelay.delayTime);
    this.flLfo.start();
    this.flMix = ctx.createGain();

    // Crush: replaces the signal with a bit-crushed copy while it's on (the worklet joins once loaded).
    this.crDry = ctx.createGain();
    this.crWet = ctx.createGain();
    this.crWet.gain.value = 0;
    this.crMix = ctx.createGain();
    this.crusher = null;

    // Echo, ping-pong and spiral: sends into feedback delays. Switching one off closes its send
    // and leaves the repeats ringing out.
    this.delayBus = ctx.createGain();
    const feedbackDelay = (filterType, freq) => {
      const send = ctx.createGain();
      send.gain.value = 0;
      const delay = ctx.createDelay(MAX_DELAY);
      delay.delayTime.value = 0.375;
      const filter = ctx.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.value = freq;
      const fb = ctx.createGain();
      fb.gain.value = 0;
      const ret = ctx.createGain();
      ret.gain.value = 0;
      send.connect(delay).connect(filter).connect(fb).connect(delay);
      filter.connect(ret).connect(this.delayBus);
      return { send, delay, filter, fb, ret };
    };
    this.echo = feedbackDelay('lowpass', 3800); // a little darker on every repeat, like tape
    this.spiral = feedbackDelay('highpass', 180);
    // Ping-pong: the mono sum bounces left, right, left…
    this.pp = { send: ctx.createGain(), l: ctx.createDelay(MAX_DELAY), r: ctx.createDelay(MAX_DELAY), fb: ctx.createGain(), ret: ctx.createGain(), merge: ctx.createChannelMerger(2) };
    {
      const { send, l, r, fb, ret, merge } = this.pp;
      send.gain.value = 0;
      send.channelCount = 1;
      send.channelCountMode = 'explicit'; // sums to mono
      fb.gain.value = 0;
      ret.gain.value = 0;
      send.connect(l);
      l.connect(r);
      r.connect(fb).connect(l);
      l.connect(merge, 0, 0);
      r.connect(merge, 0, 1);
      merge.connect(ret).connect(this.delayBus);
    }

    // Reverb: a send into a room, so its tail rings out after it's switched off.
    this.rvDry = ctx.createGain();
    this.rvSend = ctx.createGain();
    this.rvSend.gain.value = 0;
    this.rvWet = ctx.createGain();
    this.rvWet.gain.value = 0;
    this.rv = ctx.createConvolver();
    this.rv.buffer = shared?.impulse || roomImpulse(ctx, 2.6);

    this.input.connect(this.gate);
    this.gate.connect(this.phDry).connect(this.phMix);
    this.gate.connect(this.phStages[0]);
    this.phStages.reduce((a, b) => a.connect(b));
    this.phStages[3].connect(this.phWet).connect(this.phMix);
    this.phStages[3].connect(this.phFb).connect(this.phStages[0]);
    this.phMix.connect(this.flDry).connect(this.flMix);
    this.phMix.connect(this.flDelay);
    this.flDelay.connect(this.flFeedback).connect(this.flDelay);
    this.flDelay.connect(this.flWet).connect(this.flMix);
    this.flMix.connect(this.crDry).connect(this.crMix);
    this.crMix.connect(this.delayBus);
    for (const s of [this.echo.send, this.spiral.send, this.pp.send]) this.crMix.connect(s);
    this.delayBus.connect(this.rvDry).connect(this.output);
    this.delayBus.connect(this.rvSend).connect(this.rv).connect(this.rvWet).connect(this.output);

    shared?.fxWorklet?.then((ok) => ok && this.attachCrusher());
  }

  attachCrusher() {
    if (this.crusher) return;
    this.crusher = new AudioWorkletNode(this.ctx, 'crusher', { outputChannelCount: [2] });
    this.flMix.connect(this.crusher).connect(this.crWet).connect(this.crMix);
    this.apply();
  }

  /** Turn an effect on or off and/or set its amount (0..1) or its beat division. */
  set(name, patch) {
    const s = this.state[name];
    if (!s) return;
    const was = { on: s.on, div: s.div };
    Object.assign(s, patch);
    this.apply();
    if (name === 'gate' && (s.on !== was.on || s.div !== was.div)) this.syncGate();
    if (name === 'roll' && (s.on !== was.on || (s.on && s.div !== was.div))) this.rollHook?.(s.on, s.div);
    if (s.div !== was.div || s.on !== was.on) this.retime();
  }

  /** Heard seconds per beat of the deck this chain follows (½ s without one). */
  beatSeconds() {
    const d = this.source();
    const b = d?.grid ? d.beatSeconds : 0;
    return b > 0.05 && b < 3 ? b : 0.5;
  }

  apply() {
    const t = this.ctx.currentTime;
    const glide = (param, v, tc = 0.03) => param.setTargetAtTime(v, t, tc);
    const st = this.state;
    const amt = (n) => (st[n]?.on ? st[n].amount : 0);

    const depth = amt('gate');
    glide(this.gate.gain, 1 - depth / 2);
    glide(this.gateDepth.gain, depth / 2);

    const ph = amt('phaser');
    glide(this.phWet.gain, ph * 0.9);
    glide(this.phDry.gain, 1 - ph * 0.35);
    glide(this.phFb.gain, ph * 0.45);

    const fl = amt('flanger');
    glide(this.flWet.gain, fl * 0.8);
    glide(this.flDry.gain, 1 - fl * 0.25); // keeps the overall level even as the mix rises
    glide(this.flFeedback.gain, fl * 0.7);

    const cr = st.crush.on && this.crusher ? st.crush.amount : 0;
    glide(this.crWet.gain, cr > 0 ? 1 : 0, 0.01);
    glide(this.crDry.gain, cr > 0 ? 0 : 1, 0.01);
    if (this.crusher) {
      this.crusher.parameters.get('bits').setTargetAtTime(16 - st.crush.amount * 12, t, 0.02);
      this.crusher.parameters.get('hold').setTargetAtTime(1 + Math.round(st.crush.amount * 14), t, 0.02);
    }

    // Delays: the send follows on/off; feedback and return stay up so the tail rings out.
    const ec = st.echo;
    glide(this.echo.send.gain, ec.on ? 1 : 0, 0.005);
    glide(this.echo.fb.gain, 0.3 + 0.55 * ec.amount);
    glide(this.echo.ret.gain, 0.45 + 0.45 * ec.amount);
    const pp = st.pingpong;
    glide(this.pp.send.gain, pp.on ? 1 : 0, 0.005);
    glide(this.pp.fb.gain, 0.3 + 0.5 * pp.amount);
    glide(this.pp.ret.gain, 0.5 + 0.4 * pp.amount);
    // Spiral: the repeats climb as the delay shortens, which turns the loop into a comb filter
    // that piles up on any steady note. Feedback stays under 0.8 and the return shrinks as the
    // feedback grows, so it builds without slamming the limiter.
    const sp = st.spiral;
    const spFb = sp.on ? 0.5 + 0.28 * sp.amount : 0.45;
    glide(this.spiral.send.gain, sp.on ? 0.8 : 0, 0.005);
    glide(this.spiral.fb.gain, spFb, sp.on ? 0.03 : 0.4);
    glide(this.spiral.ret.gain, (0.35 + 0.4 * sp.amount) * (1 - 0.5 * spFb));

    const rv = st.reverb;
    glide(this.rvSend.gain, rv.on ? 1 : 0, 0.01);
    glide(this.rvWet.gain, rv.amount * 0.9);
    glide(this.rvDry.gain, rv.on ? 1 - rv.amount * 0.3 : 1, 0.05);
  }

  /** Delay times and LFO rates follow the tempo: called on play, seek, tempo and division changes. */
  retime() {
    if (!this.echo) return;
    const t = this.ctx.currentTime;
    const beat = this.beatSeconds();
    const st = this.state;
    const clampDelay = (s) => Math.min(MAX_DELAY - 0.01, Math.max(0.01, s));
    this.echo.delay.delayTime.setTargetAtTime(clampDelay(beat * st.echo.div), t, 0.04);
    for (const d of [this.pp.l, this.pp.r]) d.delayTime.setTargetAtTime(clampDelay(beat * st.pingpong.div), t, 0.04);
    // Spiral: while on, the repeats get shorter and shorter (they climb), then relax back.
    const sp = clampDelay(beat * st.spiral.div);
    this.spiral.delay.delayTime.cancelScheduledValues(t);
    this.spiral.delay.delayTime.setTargetAtTime(st.spiral.on ? sp * 0.35 : sp, t, st.spiral.on ? beat * 2 : 0.05);
    this.phLfo.frequency.setTargetAtTime(1 / (beat * st.phaser.div), t, 0.05);
  }

  /** Re-time everything that follows the beat. */
  sync() {
    this.syncGate();
    this.retime();
  }

  /**
   * (Re)start the gate's oscillator so it opens exactly on the next step of the
   * beat grid, at the current tempo. Called on play, seek and tempo changes.
   */
  syncGate() {
    const d = this.source ? this.source() : this.deck;
    const g = this.state.gate;
    const grid = d?.grid;
    if (!g.on || !d?.playing || !grid) {
      if (!g.on && this.gateOsc) {
        this.gateOsc.stop(this.ctx.currentTime + 0.1); // after the depth has glided to 0
        this.gateOsc = null;
      }
      return;
    }
    const pos = d.position;
    const step = grid.beatSeconds(pos) / g.div; // track seconds per gate step
    const next = grid.posAt(Math.ceil(grid.beatAt(pos) * g.div) / g.div);
    // The deck-fx node ahead of the gate delays the audio: open on the step as heard.
    const when = this.ctx.currentTime + (next - pos) / d.rate + d.fxDelay;
    const osc = this.ctx.createOscillator();
    osc.setPeriodicWave(this.gateWave);
    osc.frequency.value = d.rate / step; // steps per real second
    osc.connect(this.gateDepth);
    osc.onended = () => osc.disconnect();
    osc.start(when);
    this.gateOsc?.stop(when); // hand over exactly on the step
    this.gateOsc = osc;
  }
}

// ---------------------------------------------------------------- colour FX

export const COLOR_FX = {
  filter: { label: 'Filter', hint: 'Left: low-pass. Right: high-pass.' },
  space: { label: 'Space', hint: 'A reverb that opens up: left darker, right brighter.' },
  dubecho: { label: 'Dub echo', hint: 'A ¾-beat echo that keeps ringing when you let go: left darker, right thinner.' },
  noise: { label: 'Noise', hint: 'Filtered white noise for builds: left low, right high.' },
  crush: { label: 'Crush', hint: 'Bit crusher: left with a low-pass, right with a high-pass.' },
};

/** One channel's colour effect. `x` is the knob: −1 … 0 (off) … +1. */
export class ColorFx {
  constructor(ctx, deck, shared) {
    this.ctx = ctx;
    this.deck = deck;
    this.shared = shared;
    this.type = 'filter';
    this.x = 0;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.hp = ctx.createBiquadFilter();
    this.hp.type = 'highpass';
    this.hp.frequency.value = 0; // 0 Hz high-pass and a Nyquist low-pass are exact pass-throughs
    this.hp.Q.value = 0.9;
    this.lp = ctx.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.frequency.value = ctx.sampleRate / 2;
    this.lp.Q.value = 0.9;
    this.dry = ctx.createGain();
    this.input.connect(this.hp).connect(this.lp).connect(this.dry).connect(this.output);
    this.wet = null; // the current type's extra nodes: { nodes, gain, … }
  }

  setType(type) {
    if (!COLOR_FX[type] || type === this.type) return;
    this.teardown();
    this.type = type;
    this.set(this.x);
  }

  teardown() {
    const w = this.wet;
    this.wet = null;
    if (!w) return;
    const t = this.ctx.currentTime;
    w.gain.gain.setTargetAtTime(0, t, 0.02);
    setTimeout(() => {
      w.noise?.stop();
      for (const n of w.nodes) n.disconnect();
    }, 200);
  }

  /** Build the current type's wet path (once, the first time the knob leaves the centre). */
  build() {
    const ctx = this.ctx;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(this.output);
    const filter = ctx.createBiquadFilter();
    if (this.type === 'space') {
      const rv = ctx.createConvolver();
      rv.buffer = this.shared?.impulse || roomImpulse(ctx, 2.6);
      this.input.connect(filter).connect(rv).connect(gain);
      return { nodes: [filter, rv, gain], gain, filter };
    }
    if (this.type === 'dubecho') {
      const send = ctx.createGain();
      const delay = ctx.createDelay(MAX_DELAY);
      const fb = ctx.createGain();
      fb.gain.value = 0.62;
      this.input.connect(send).connect(delay).connect(filter).connect(fb).connect(delay);
      filter.connect(gain);
      return { nodes: [send, delay, filter, fb, gain], gain, filter, send, delay };
    }
    if (this.type === 'noise') {
      const noise = ctx.createBufferSource();
      noise.buffer = this.shared?.noise || noiseBuffer(ctx);
      noise.loop = true;
      noise.start();
      noise.connect(filter).connect(gain);
      return { nodes: [noise, filter, gain], gain, filter, noise };
    }
    if (this.type === 'crush' && this.shared?.crusherReady) {
      const crusher = new AudioWorkletNode(ctx, 'crusher', { outputChannelCount: [2] });
      this.lp.connect(crusher).connect(gain);
      return { nodes: [crusher, gain], gain, crusher };
    }
    return null;
  }

  set(x) {
    this.x = Math.max(-1, Math.min(1, x));
    const t = this.ctx.currentTime;
    const glide = (p, v) => p.setTargetAtTime(v, t, 0.012);
    const a = Math.abs(this.x);
    const off = a < 0.02;
    const lpTo = (k) => 22000 * Math.pow(k / 22000, a); // a → 0: open; a → 1: k Hz
    const hpTo = (k) => 10 * Math.pow(k / 10, a);
    // Centred, the dry filters are exact pass-throughs (a 22 kHz low-pass still dulls the top
    // and shifts its phase). They jump there only when the knob is back in the middle.
    const nyq = this.ctx.sampleRate / 2;
    const setLp = (f) => (f >= nyq ? (this.lp.frequency.cancelScheduledValues(t), this.lp.frequency.setValueAtTime(nyq, t)) : glide(this.lp.frequency, f));
    const setHp = (f) => (f <= 0 ? (this.hp.frequency.cancelScheduledValues(t), this.hp.frequency.setValueAtTime(0, t)) : glide(this.hp.frequency, f));
    // The dry path's own filter: the whole effect for Filter, a lighter touch for Crush and Noise.
    if (this.type === 'filter') {
      setLp(this.x < -0.02 ? lpTo(150) : nyq);
      setHp(this.x > 0.02 ? hpTo(6000) : 0);
    } else if (this.type === 'crush' || this.type === 'noise') {
      setLp(this.x < -0.02 ? lpTo(this.type === 'crush' ? 1500 : 900) : nyq);
      setHp(this.x > 0.02 ? hpTo(this.type === 'crush' ? 2000 : 600) : 0);
    } else {
      setLp(nyq);
      setHp(0);
    }
    if (this.type === 'filter') return glide(this.dry.gain, 1);
    if (!off && !this.wet) this.wet = this.build();
    const w = this.wet;
    if (!w) return glide(this.dry.gain, 1);
    if (w.filter) {
      w.filter.type = this.x < 0 ? 'lowpass' : 'highpass';
      w.filter.Q.value = this.type === 'noise' ? 3 : 0.8;
      if (this.type === 'noise') glide(w.filter.frequency, this.x < 0 ? 4000 * Math.pow(120 / 4000, a) : 200 * Math.pow(9000 / 200, a));
      else glide(w.filter.frequency, this.x < 0 ? lpTo(400) : hpTo(2500));
    }
    if (this.type === 'space') {
      glide(w.gain.gain, a * 0.9);
      glide(this.dry.gain, 1 - a * 0.25);
    } else if (this.type === 'dubecho') {
      glide(w.send.gain, off ? 0 : 1); // back to centre: no new input, the repeats ring out
      glide(w.gain.gain, 0.8);
      glide(this.dry.gain, 1);
      this.retime();
    } else if (this.type === 'noise') {
      glide(w.gain.gain, a * 0.16);
      glide(this.dry.gain, 1);
    } else if (this.type === 'crush') {
      glide(w.gain.gain, off ? 0 : 1);
      glide(this.dry.gain, off ? 1 : 0);
      w.crusher.parameters.get('bits').setTargetAtTime(15 - a * 11, t, 0.02);
      w.crusher.parameters.get('hold').setTargetAtTime(1 + Math.round(a * 12), t, 0.02);
    }
  }

  /** Dub echo: ¾ of a beat of the channel's track. */
  retime() {
    if (this.wet?.delay) {
      const b = this.deck?.grid ? this.deck.beatSeconds : 0.5;
      this.wet.delay.delayTime.setTargetAtTime(Math.min(MAX_DELAY - 0.01, Math.max(0.05, (b > 0.05 && b < 3 ? b : 0.5) * 0.75)), this.ctx.currentTime, 0.04);
    }
  }
}

// ---------------------------------------------------------------- shared sounds

/** A decaying stereo noise burst: a simple, smooth room for the reverbs. */
export function roomImpulse(ctx, seconds) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = b.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      lp += 0.35 * (Math.random() * 2 - 1 - lp); // darker, less hissy
      data[i] = lp * Math.pow(1 - t, 3.2) * (i < 64 ? i / 64 : 1);
    }
  }
  return b;
}

/** Two seconds of stereo white noise, looped by the Noise colour FX. */
export function noiseBuffer(ctx) {
  const len = ctx.sampleRate * 2;
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = b.getChannelData(ch);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  }
  return b;
}
