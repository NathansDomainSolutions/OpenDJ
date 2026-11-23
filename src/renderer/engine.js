// Audio engine: four decks → mixer → master FX → limiter → speakers (and headphones).
// Built on the Web Audio API. Tempo changes are vinyl-style (pitch follows
// speed) unless key lock is on. Each deck runs through a deck-fx worklet
// (key shift / key lock / stems) before its EQ.
//
// One channel:  sources → deck-fx → [stretch] → trim → auto gain → EQ → colour FX → (pre-fader:
// meter, headphone cue) → fader → beat FX → crossfader → master.
// The master:   decks + SFX → master volume → master beat FX → limiter → out (speakers, recorder, headphone mix).

import { BeatGrid } from './beatgrid.js';
import SignalsmithStretch from './lib/SignalsmithStretch.mjs';
import { FxChain, ColorFx, roomImpulse, noiseBuffer } from './fx.js';

export { FxChain } from './fx.js';

const dbToGain = (db) => Math.pow(10, db / 20);

// Headphone routings (Settings → Headphones):
//  off:    the master on the output device; the cue isn't heard.
//  split:  one output, mono master on the left, mono cue mix on the right (a Y-cable for laptops).
//  multi:  a 4+ channel output (most DJ controllers and interfaces): master on 1–2, phones on `pair`.
//  device: phones on a second output device.
export const PHONES_MODES = ['off', 'split', 'multi', 'device'];

export const XF_SIDE = { A: 'L', C: 'L', B: 'R', D: 'R' }; // crossfader side per deck

export const STEMS =['vocals', 'drums', 'instruments'];
export const AI_STEM_NAMES = ['drums', 'bass', 'other', 'vocals'];

// Starts, stops and jumps are scheduled this far ahead. Starting "now" can land a whole
// device period late (10 ms here) and stay that late; a little lookahead is always exact.
export const LOOKAHEAD = 0.025;

// The deck-fx worklet (key shift / stems) delays a deck by one STFT frame (FRAME in deck-fx.worklet.js).
const FX_DELAY_FRAMES = 2048;

// Output buffer choices (Web Audio latency hints; a number is seconds).
export const AUDIO_BUFFERS = { low: 'interactive', balanced: 0.03, stable: 'playback' };

export class Mixer {
  /** `buffer` is the Settings choice: 'low' answers fastest, 'stable' gives a slow computer the most room before audio crackles. */
  constructor(buffer = 'balanced') {
    this.ctx = new AudioContext({ latencyHint: AUDIO_BUFFERS[buffer] ?? AUDIO_BUFFERS.balanced, sampleRate: 48000 });
    const ctx = this.ctx;
    // Shared by every deck's effects: one reverb room, one noise loop, one worklet module.
    this.impulse = roomImpulse(ctx, 2.6);
    this.noise = noiseBuffer(ctx);
    this.crusherReady = false;
    this.fxWorklet = ctx.audioWorklet
      .addModule(new URL('./fx.worklet.js', import.meta.url))
      .then(() => (this.crusherReady = true))
      .catch((err) => {
        console.error('Crush and recording unavailable:', err);
        return false;
      });

    this.master = ctx.createGain();
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.5;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.12;
    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 1024;
    // Master beat FX, timed from the deck on air (the UI sets masterFx.source to its lead deck).
    this.masterFx = new FxChain(ctx, null, this);
    this.masterFx.source = () => Object.values(this.decks || {}).find((d) => d.playing && d.grid) || null;
    this.master.connect(this.masterFx.input);
    this.masterFx.output.connect(this.limiter);
    this.sfx = ctx.createGain(); // SFX pads, on top of the decks but under the limiter
    this.sfx.gain.value = 0.8;
    this.sfx.connect(this.master);
    this.limiter.connect(this.masterAnalyser);
    this.out = this.masterAnalyser; // the finished master: speakers, recorder and the headphone mix take it from here

    // Headphones: the cue bus (every channel with its cue on, pre-fader, plus the library
    // preview) blended with the master, at the phones level.
    this.cueBus = ctx.createGain();
    this.phonesCue = ctx.createGain();
    this.phonesMaster = ctx.createGain();
    this.phones = ctx.createGain();
    this.cueBus.connect(this.phonesCue).connect(this.phones);
    this.out.connect(this.phonesMaster).connect(this.phones);
    this.phonesRoute = { mode: 'off', pair: 2, deviceId: '' };
    this.routeNodes = [];
    this.setPhonesMix(0);
    this.setPhonesLevel(0.8);
    this.out.connect(ctx.destination);

    // Four decks always exist; the UI shows C and D in 4-deck mode. A and C sit on
    // the crossfader's left, B and D on its right.
    this.decks = {
      A: new Deck(this, 'A'),
      B: new Deck(this, 'B'),
      C: new Deck(this, 'C'),
      D: new Deck(this, 'D'),
    };
    this.colorFx = 'filter';
    this.crossfader = 0.5;
    this.crossfaderY = null; // set in 4-deck mode (XY pad)
    this.curve = 'smooth';
    this.applyCrossfader();

    // Key shift / stems processor. Decks play straight through until it's loaded.
    this.fxReady = this.ctx.audioWorklet
      .addModule(new URL('./deck-fx.worklet.js', import.meta.url))
      .then(() => {
        for (const d of Object.values(this.decks)) d.attachFx();
        return true;
      })
      .catch((err) => {
        console.error('Key shift / stems unavailable:', err);
        return false;
      });
    this.ctx.audioWorklet
      .addModule(new URL('./scratch.worklet.js', import.meta.url))
      .then(() => Object.values(this.decks).forEach((d) => d.attachScratch()))
      .catch((err) => console.error('Scratch sound unavailable:', err));
  }

  resume() {
    if (this.ctx.state !== 'running') return this.ctx.resume();
    return Promise.resolve();
  }

  setMasterVolume(v) {
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.01);
  }

  // ---------------------------------------------------------------- headphones

  /** Cue / master blend in the headphones: 0 = cue only, 1 = master only (equal power in between). */
  setPhonesMix(m) {
    this.phonesMixValue = Math.max(0, Math.min(1, m));
    const t = this.ctx.currentTime;
    this.phonesCue.gain.setTargetAtTime(Math.cos((this.phonesMixValue * Math.PI) / 2), t, 0.01);
    this.phonesMaster.gain.setTargetAtTime(Math.sin((this.phonesMixValue * Math.PI) / 2), t, 0.01);
  }

  setPhonesLevel(v) {
    this.phonesLevel = Math.max(0, Math.min(1.5, v));
    this.phones.gain.setTargetAtTime(this.phonesLevel * this.phonesLevel, this.ctx.currentTime, 0.01);
  }

  /** How many channels the output device takes (2 for most; 4 or more for controllers and interfaces). */
  get maxChannels() {
    return this.ctx.destination.maxChannelCount || 2;
  }

  /**
   * Route the master and the headphones: { mode: PHONES_MODES, pair (first phones channel,
   * 0-based, for multi), deviceId (for device) }. Throws if the output can't do it.
   */
  async setPhonesRoute(route) {
    const r = { ...this.phonesRoute, ...route };
    if (!PHONES_MODES.includes(r.mode)) throw new Error(`Unknown headphone mode ${r.mode}`);
    if (r.mode === 'multi' && this.maxChannels < r.pair + 2) {
      throw new Error(`This output has ${this.maxChannels} channels; the headphones need channels ${r.pair + 1}–${r.pair + 2}.`);
    }
    const ctx = this.ctx;
    const dest = ctx.destination;
    // Take the old routing apart.
    try {
      this.out.disconnect(dest);
    } catch {}
    for (const n of this.routeNodes) n.disconnect();
    this.routeNodes = [];
    try {
      this.phones.disconnect();
    } catch {}
    if (this.phonesEl) {
      this.phonesEl.pause();
      this.phonesEl.srcObject = null;
      this.phonesEl = null;
    }
    const keep = (...nodes) => (this.routeNodes.push(...nodes), nodes[0]);

    if (r.mode === 'off' || r.mode === 'device') {
      dest.channelCount = 2;
      dest.channelInterpretation = 'speakers';
      this.out.connect(dest);
    } else if (r.mode === 'split') {
      // Mono master left, mono headphones right.
      dest.channelCount = 2;
      dest.channelInterpretation = 'discrete';
      const merge = keep(ctx.createChannelMerger(2));
      const mono = () => keep(Object.assign(ctx.createGain(), { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' }));
      const m = mono();
      const p = mono();
      this.out.connect(m).connect(merge, 0, 0);
      this.phones.connect(p).connect(merge, 0, 1);
      merge.connect(dest);
    } else if (r.mode === 'multi') {
      const n = this.maxChannels;
      dest.channelCount = n;
      dest.channelInterpretation = 'discrete';
      const merge = keep(ctx.createChannelMerger(n));
      const ms = keep(ctx.createChannelSplitter(2));
      const ps = keep(ctx.createChannelSplitter(2));
      this.out.connect(ms);
      ms.connect(merge, 0, 0);
      ms.connect(merge, 1, 1);
      this.phones.connect(ps);
      ps.connect(merge, 0, r.pair);
      ps.connect(merge, 1, r.pair + 1);
      merge.connect(dest);
    }
    if (r.mode === 'device') {
      // A second output device: the phones mix leaves the graph as a stream and plays there.
      const stream = keep(ctx.createMediaStreamDestination());
      this.phones.connect(stream);
      const el = new Audio();
      el.srcObject = stream.stream;
      if (r.deviceId) await el.setSinkId(r.deviceId);
      await el.play();
      this.phonesEl = el;
    }
    this.phonesRoute = r;
    return r;
  }

  // ---------------------------------------------------------------- recording

  /** Start sending the master to `onChunk({ l, r })` (Float32Arrays, ~¼ s each). */
  async startRecording(onChunk) {
    if (!(await this.fxWorklet)) throw new Error('Recording is unavailable on this computer.');
    if (!this.recNode) {
      this.recNode = new AudioWorkletNode(this.ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 2, channelCountMode: 'explicit' });
      const silent = this.ctx.createGain();
      silent.gain.value = 0;
      this.out.connect(this.recNode).connect(silent).connect(this.ctx.destination); // pulled by the graph, heard nowhere
    }
    this.recNode.port.onmessage = ({ data }) => {
      if (data.done) this.recDone?.();
      else onChunk(data);
    };
    this.recNode.port.postMessage('start');
  }

  /** Stop recording; resolves once the last block has been handed over. */
  stopRecording() {
    if (!this.recNode) return Promise.resolve();
    return new Promise((resolve) => {
      this.recDone = resolve;
      this.recNode.port.postMessage('stop');
      setTimeout(resolve, 1000); // a context that's suspended never answers
    });
  }

  // ---------------------------------------------------------------- colour FX

  /** The colour effect every channel's colour knob controls (see COLOR_FX in fx.js). */
  setColorFx(type) {
    this.colorFx = type;
    for (const d of Object.values(this.decks)) d.color.setType(type);
  }

  /** How much of `deck` the crowd hears through the channel fader and crossfader (0..1). */
  audible(deck) {
    return deck.playing ? deck.faderLevel * (deck.xfLevel ?? 1) : 0;
  }

  setCrossfader(x) {
    this.crossfader = Math.min(1, Math.max(0, x));
    this.applyCrossfader();
  }

  setCurve(curve) {
    this.curve = curve;
    this.applyCrossfader();
  }

  /** Vertical position of the 4-deck XY pad (0 = top: A and B, 1 = bottom: C and D); null = 2-deck crossfader. */
  setCrossfaderY(y) {
    this.crossfaderY = y == null ? null : Math.min(1, Math.max(0, y));
    this.applyCrossfader();
  }

  applyCrossfader() {
    // Per axis: [first side, second side] gains for position v (0..1).
    const curve = (v) =>
      this.curve === 'cut'
        ? [v > 0.95 ? (1 - v) / 0.05 : 1, v < 0.05 ? v / 0.05 : 1] // scratch-style: both full until the very edges
        : [Math.cos((v * Math.PI) / 2), Math.sin((v * Math.PI) / 2)]; // equal-power blend
    const [l, r] = curve(this.crossfader);
    const [top, bottom] = this.crossfaderY == null ? [1, 1] : curve(this.crossfaderY);
    const t = this.ctx.currentTime;
    for (const d of Object.values(this.decks)) {
      const x = XF_SIDE[d.name] === 'L' ? l : r;
      const y = d.name === 'A' || d.name === 'B' ? top : bottom; // A B on top, C D below
      d.xfLevel = x * y;
      d.xfade.gain.setTargetAtTime(x * y, t, 0.005);
    }
  }
}

export class Deck {
  constructor(mixer, name) {
    this.mixer = mixer;
    this.ctx = mixer.ctx;
    this.name = name;
    const ctx = this.ctx;

    this.trim = ctx.createGain();
    this.auto = ctx.createGain(); // auto gain: evens out tracks mastered at different loudness
    this.autoDb = 0;
    this.low = ctx.createBiquadFilter();
    this.low.type = 'lowshelf';
    this.low.frequency.value = 220;
    this.mid = ctx.createBiquadFilter();
    this.mid.type = 'peaking';
    this.mid.frequency.value = 1000;
    this.mid.Q.value = 0.7;
    this.high = ctx.createBiquadFilter();
    this.high.type = 'highshelf';
    this.high.frequency.value = 3800;
    this.color = new ColorFx(ctx, this, mixer);
    this.pre = ctx.createGain(); // the channel before its fader: meter and headphone cue
    this.cueSend = ctx.createGain();
    this.cueSend.gain.value = 0;
    this.cueOn = false;
    this.fader = ctx.createGain();
    this.faderLevel = 1;
    this.xfade = ctx.createGain();
    this.xfLevel = 1;
    this.analyser = ctx.createAnalyser(); // pre-fader level, for the channel meter
    this.analyser.fftSize = 1024;

    this.trim.connect(this.auto).connect(this.low);
    this.low.connect(this.mid);
    this.mid.connect(this.high);
    this.high.connect(this.color.input);
    this.color.output.connect(this.pre);
    this.pre.connect(this.analyser);
    this.pre.connect(this.cueSend).connect(mixer.cueBus);
    this.fxChain = new FxChain(ctx, this, mixer); // after the fader, so echoes and reverbs ring out when it closes
    this.fxChain.rollHook = (on, beats) => (on ? this.startRoll(beats) : this.endRoll());
    this.pre.connect(this.fader);
    this.fader.connect(this.fxChain.input);
    this.fxChain.output.connect(this.xfade);
    this.xfade.connect(mixer.master);

    this.buffer = null;
    this.track = null;
    this.source = null;
    this.playing = false;
    this.rate = 1; // tempo (slider / sync)
    this.bendFactor = 1; // nudge on top of the tempo while a nudge is held
    this.appliedSpeed = 1; // the speed the sources were last told
    this.busyUntil = 0; // context time until which a scheduled start / trim is still settling
    this.startPos = 0; // track seconds at startTime
    this.startTime = 0; // context time when playback (re)started
    this.pausedPos = 0;
    this.cuePoint = 0;
    this.loop = null; // { start, end, beats }
    this.loopIn = null; // a loop's start, set with Loop In, waiting for Loop Out
    this.slip = false; // slip mode: loops, reverse, scratches and held hot cues return to where the track would be
    this.slipAnchor = null; // { pos, time } while a slip is running
    this.motion = null; // a scripted move (brake, spin back, reverse): { t0, pos0, v0, a, t1 }
    this.reversing = false;
    this.quantize = true; // loops and jumps land on the beat (the UI's Snap)
    this.listeners = new Set();

    this.fx = null; // deck-fx worklet node, once loaded
    this.keyShift = 0; // semitones (may be fractional after MATCH)
    this.keyLock = false; // tempo changes leave pitch alone
    this.stems = { vocals: 1, drums: 1, instruments: 1 };

    // AI stems (prototype): when a track's separated stems are loaded, the deck
    // plays them as four synced sources through these gains instead of the
    // mixed buffer, and the DSP stem masks are bypassed.
    this.bus = ctx.createGain(); // every source plays into this
    this.bus.connect(this.trim);
    this.aiStems = null; // { drums, bass, other, vocals } AudioBuffers
    this.aiGains = {};
    this.aiPre = {}; // where each stem's source plays in, before its level
    this.stemEcho = {}; // per stem: a delay that always holds its last moments, for Echo out
    for (const n of AI_STEM_NAMES) {
      this.aiPre[n] = ctx.createGain();
      this.aiGains[n] = ctx.createGain();
      this.aiPre[n].connect(this.aiGains[n]).connect(this.bus);
      const e = { feed: ctx.createGain(), delay: ctx.createDelay(4), filter: ctx.createBiquadFilter(), fb: ctx.createGain(), ret: ctx.createGain() };
      e.delay.delayTime.value = 0.375;
      e.filter.type = 'highpass';
      e.filter.frequency.value = 150;
      e.fb.gain.value = 0;
      e.ret.gain.value = 0;
      this.aiPre[n].connect(e.feed).connect(e.delay).connect(e.filter).connect(e.fb).connect(e.delay);
      e.filter.connect(e.ret).connect(this.bus);
      this.stemEcho[n] = e;
    }
    // The vocals' level as heard, for the vocal clash guard.
    this.vocalMeter = ctx.createAnalyser();
    this.vocalMeter.fftSize = 512;
    this.aiGains.vocals.connect(this.vocalMeter);
    this.sources = []; // all running sources (1, or 4 with AI stems)
  }

  attachFx() {
    if (this.fx) return;
    this.fx = new AudioWorkletNode(this.ctx, 'deck-fx', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      processorOptions: { pitch: this.pitchFactor, stems: this.stems },
    });
    this.bus.disconnect();
    this.bus.connect(this.fx);
    this.fx.connect(this.stretchOn ? this.stretch : this.trim);
    this.emit('fx');
  }

  attachScratch() {
    this.scratchNode = new AudioWorkletNode(this.ctx, 'scratch', { numberOfInputs: 0, outputChannelCount: [2] });
    this.scratchNode.connect(this.stretchOn ? this.trim : this.bus); // through key shift, EQ and faders like normal playback
  }

  /** Give the scratch voice its copy of the track: on the first scratch, not on every load (it is a full copy). */
  sendScratchBuffer() {
    if (this.scratchHas === this.buffer || !this.scratchNode || !this.buffer) return;
    this.scratchHas = this.buffer;
    const channels = [];
    for (let c = 0; c < this.buffer.numberOfChannels; c++) channels.push(this.buffer.getChannelData(c).slice());
    this.scratchNode.port.postMessage({ type: 'load', channels }, channels.map((a) => a.buffer));
  }

  /** Hand on the record: playback stops, the scratch voice follows scratchTo(). Returns whether it was playing. */
  scratchStart() {
    const wasPlaying = this.playing;
    if (wasPlaying) this.slipStart();
    this.pause();
    this.scratching = true;
    this.sendScratchBuffer();
    this.scratchNode?.port.postMessage({ type: 'start', pos: this.pausedPos });
    return wasPlaying;
  }

  scratchTo(t) {
    if (!this.buffer) return;
    this.pausedPos = Math.max(0, Math.min(t, this.duration));
    this.scratchNode?.port.postMessage({ type: 'target', pos: this.pausedPos });
  }

  scratchEnd(resume) {
    if (!this.scratching) return;
    this.scratching = false;
    this.scratchNode?.port.postMessage({ type: 'stop' });
    if (this.loop && (this.pausedPos < this.loop.start || this.pausedPos >= this.loop.end)) this.loop = null;
    if (resume && this.slipAnchor) {
      // Slip: the track carried on underneath the scratch; pick it up there.
      this.pausedPos = this.slipShadow();
      this.slipAnchor = null;
    }
    this.slipAnchor = null;
    if (resume) this.play();
    else this.emit('seek');
  }

  /** Seconds the deck-fx node holds this deck's audio back (0 until it has loaded). */
  get fxDelay() {
    return this.fx ? FX_DELAY_FRAMES / this.ctx.sampleRate : 0;
  }

  /** The loaded track's beat grid (see beatgrid.js), or null when it has no tempo. */
  get grid() {
    return BeatGrid.of(this.track);
  }

  /** Pitch change the fx node applies on top of playback speed. */
  get pitchFactor() {
    return 2 ** (this.keyShift / 12) / (this.keyLock ? this.rate : 1);
  }

  /** How far the heard key is from the track's own key, in semitones. */
  get keyOffset() {
    return this.keyShift + (this.keyLock ? 0 : 12 * Math.log2(this.rate));
  }

  sendFx() {
    // With AI stems the stem levels are applied by aiGains, so the DSP masks stay off.
    const stems = this.aiStems ? { vocals: 1, drums: 1, instruments: 1 } : this.stems;
    // Pitch goes through Signalsmith Stretch once it's running; the fx node's own
    // phase vocoder only covers the moment it takes to load (or if it can't).
    this.fx?.port.postMessage({ pitch: this.stretchOn ? 1 : this.pitchFactor, stems });
    this.updateStretch();
  }

  /**
   * Key lock / key shift through Signalsmith Stretch (much cleaner than the fx
   * node's phase vocoder). It adds a fixed delay, so while it's in the chain the
   * sources play `lead` seconds ahead (see startSource) and what you hear stays
   * exactly on the beat grid.
   */
  updateStretch() {
    const f = this.pitchFactor;
    const want = this.keyLock || Math.abs(f - 1) > 1e-4;
    if (want && !this.stretch) {
      this.stretchLoading ??= SignalsmithStretch(this.ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] })
        .then(async (node) => {
          this.stretchLatency = await node.latency();
          node.start();
          this.stretch = node;
          this.updateStretch();
        })
        .catch((err) => console.error('Signalsmith Stretch unavailable, using the built-in pitch shifter:', err));
      return;
    }
    if (!this.stretch) return;
    if (want) this.stretch.schedule({ semitones: 12 * Math.log2(f) });
    if (want !== !!this.stretchOn) this.routeStretch(want);
  }

  routeStretch(on) {
    const src = this.fx || this.bus;
    const swap = () => {
      src.disconnect();
      if (on) {
        src.connect(this.stretch);
        this.stretch.connect(this.trim);
      } else {
        this.stretch.disconnect();
        src.connect(this.trim);
      }
      // The scratch voice skips the stretcher so the record answers your hand without its delay.
      this.scratchNode?.disconnect();
      this.scratchNode?.connect(on ? this.trim : this.bus);
      this.stretchOn = on;
      this.lead = on ? this.stretchLatency : 0;
      this.sendFx();
      if (this.playing) this.restartInPlace(); // re-anchor for the new delay
    };
    if (this.playing) this.fadeSwap(swap);
    else swap();
  }

  /** Apply the VOX / DRUMS / INST levels to the AI stem gains (INST = bass + other). */
  applyAiGains() {
    const t = this.ctx.currentTime;
    const level = { vocals: this.stems.vocals, drums: this.stems.drums, bass: this.stems.instruments, other: this.stems.instruments };
    for (const n of AI_STEM_NAMES) this.aiGains[n].gain.setTargetAtTime(level[n], t, 0.015);
  }

  /** Switch this deck to AI stems (buffers keyed drums/bass/other/vocals), keeping position. */
  setAiStems(buffers) {
    this.aiStems = buffers;
    this.applyAiGains();
    this.sendFx();
    if (this.playing) this.restartInPlace();
    this.emit('stems');
  }

  setKeyShift(semitones) {
    if (!Number.isFinite(semitones)) return;
    this.keyShift = Math.max(-12, Math.min(12, Math.round(semitones * 100) / 100));
    this.sendFx();
    this.emit('key');
  }

  setKeyLock(on) {
    this.keyLock = !!on;
    this.sendFx();
    this.emit('key');
  }

  /** Stem level 0..1 (vocals | drums | instruments). */
  setStem(name, level) {
    if (!(name in this.stems)) return;
    this.stems[name] = Math.max(0, Math.min(1, level));
    if (this.aiStems) this.applyAiGains();
    this.sendFx();
    this.emit('stems');
  }

  resetStems() {
    for (const k of STEMS) this.stems[k] = 1;
    if (this.aiStems) this.applyAiGains();
    this.sendFx();
    this.emit('stems');
  }

  /**
   * Echo out one stem (AI stems only): the stem goes off and its last ¾ beat repeats away.
   * Returns false (and just switches the stem off) without AI stems.
   */
  echoOutStem(stem) {
    const names = { vocals: ['vocals'], drums: ['drums'], instruments: ['bass', 'other'] }[stem];
    if (!names) return false;
    if (!this.aiStems || !this.playing) {
      this.setStem(stem, 0);
      return false;
    }
    const t = this.ctx.currentTime + 0.005;
    const tail = Math.max(1, (this.beatSeconds || 0.5) * 0.75) * 14;
    for (const n of names) {
      const e = this.stemEcho[n];
      clearTimeout(e.timer);
      e.feed.gain.setValueAtTime(0, t); // the delay keeps what it holds…
      e.fb.gain.setValueAtTime(0.55, t); // …and repeats it
      e.ret.gain.setValueAtTime(0.9, t);
      e.timer = setTimeout(() => {
        const t2 = this.ctx.currentTime;
        e.ret.gain.setTargetAtTime(0, t2, 0.05);
        e.fb.gain.setValueAtTime(0, t2 + 0.3);
        e.feed.gain.setValueAtTime(1, t2 + 0.3);
      }, tail * 1000);
    }
    this.setStem(stem, 0);
    return true;
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type) {
    for (const fn of this.listeners) fn(type, this);
  }

  get duration() {
    return this.buffer ? this.buffer.duration : 0;
  }

  get bpm() {
    return this.track?.bpm || null;
  }

  /** The tempo you hear right now: the track's tempo where the deck is, times the tempo slider. */
  get effectiveBpm() {
    if (!this.bpm) return null;
    const g = this.grid;
    return (g ? g.bpmAt(this.position) : this.bpm) * this.rate;
  }

  /** Playback speed: tempo times any nudge being held. */
  get speed() {
    return this.rate * this.bendFactor;
  }

  /** Heard track position at context time t (a start scheduled after t reads as its start point). */
  positionAt(t) {
    if (!this.playing) return this.pausedPos;
    const m = this.motion;
    if (m && t >= m.t0) {
      const tau = Math.min(t, m.t1) - m.t0;
      return Math.max(0, Math.min(this.duration, m.pos0 + m.v0 * tau + 0.5 * m.a * tau * tau));
    }
    if (t < this.startTime) return this.startPos;
    // Integrate the speed actually sent to the sources, including during a tempo change.
    let pos = this.startPos + (t - this.startTime) * this.appliedSpeed;
    if (this.loop && pos >= this.loop.end) {
      const len = this.loop.end - this.loop.start;
      pos = this.loop.start + ((pos - this.loop.start) % len);
    }
    return Math.min(pos, this.duration);
  }

  get position() {
    return this.positionAt(this.ctx.currentTime);
  }

  /** Heard seconds one beat lasts right now (at this tempo, where the deck is). */
  get beatSeconds() {
    const g = this.grid;
    return g ? g.beatSeconds(this.position) / this.speed : 0;
  }

  load(buffer, track) {
    this.stopSource();
    this.buffer = buffer;
    this.track = track;
    this.playing = false;
    this.bendFactor = 1;
    this.scratching = false;
    this.scratchNode?.port.postMessage({ type: 'stop' });
    this.busyUntil = 0;
    this.pausedPos = 0;
    this.cuePoint = track.beatOffset && track.beatOffset < 2 ? track.beatOffset : 0;
    this.loop = null;
    this.loopIn = null;
    this.slipAnchor = null;
    this.motion = null;
    this.reversing = false;
    clearTimeout(this.motionTimer);
    // A new track starts in its own key with every stem on; key lock is a deck setting and stays.
    this.keyShift = 0;
    for (const k of STEMS) this.stems[k] = 1;
    this.aiStems = null;
    this.applyAiGains();
    this.sendFx();
    this.emit('load');
  }

  stopSource(when = this.ctx.currentTime) {
    for (const s of this.sources) {
      s.onended = () => s.disconnect();
      try {
        s.stop(when);
      } catch {}
    }
    this.sources = [];
    this.source = null;
  }

  /** Play from track position `at`, heard from context time `when` (old sources hand over at the same instant). */
  startSource(at, when = this.ctx.currentTime + LOOKAHEAD) {
    if (this.motion) {
      this.endMotion(); // a jump ends a brake, spin back or reverse
      this.busyUntil = 0;
    }
    queueMicrotask(() => this.retimeFx());
    this.stopSource(when);
    // One source for the mixed track, or four (one per AI stem) started together.
    const plan = this.aiStems
      ? AI_STEM_NAMES.map((n) => [this.aiStems[n], this.aiPre[n]])
      : [[this.buffer, this.bus]];
    // Read ahead by the stretcher's delay (lead = 0 without it); inside a loop, wrap into it.
    let offset = at + (this.lead || 0) * this.speed;
    if (this.loop && offset >= this.loop.end) offset = this.loop.start + ((offset - this.loop.start) % (this.loop.end - this.loop.start));
    offset = Math.max(0, Math.min(offset, this.duration - 0.001));
    for (const [buffer, dest] of plan) {
      const s = this.ctx.createBufferSource();
      s.buffer = buffer;
      s.playbackRate.value = this.speed;
      if (this.loop) {
        s.loop = true;
        s.loopStart = this.loop.start;
        s.loopEnd = this.loop.end;
      }
      s.connect(dest);
      s.start(when, offset);
      this.sources.push(s);
    }
    const src = this.sources[0];
    src.onended = () => {
      if (this.source === src) {
        this.stopSource();
        this.playing = false;
        this.pausedPos = this.duration;
        this.emit('state');
      }
    };
    this.startPos = at;
    this.startTime = when;
    this.appliedSpeed = this.speed;
    this.busyUntil = Math.max(this.busyUntil, when);
    this.source = src;
  }

  /** Restart the sources where the deck already is (after a routing change), without a jump. */
  restartInPlace() {
    const when = Math.max(this.startTime, this.ctx.currentTime + LOOKAHEAD);
    this.startSource(this.positionAt(when), when);
  }

  /**
   * Start playing. `at` / `when` let sync start a deck at an exact position and instant
   * (e.g. on the next beat of the deck it's locked to).
   */
  play({ at, when } = {}) {
    if (!this.buffer || this.playing) return;
    this.mixer.resume();
    if (this.pausedPos >= this.duration - 0.01) this.pausedPos = 0;
    this.startSource(at >= this.duration - 0.01 ? 0 : at ?? this.pausedPos, when);
    this.playing = true;
    this.emit('state');
  }

  pause() {
    if (!this.playing) return;
    this.pausedPos = this.position;
    this.endMotion();
    this.stopSource();
    this.playing = false;
    this.emit('state');
  }

  toggle() {
    this.playing ? this.pause() : this.play();
  }

  /** Jump to t. While playing, t is where the deck should be *now*; the jump lands LOOKAHEAD later, on the same line. */
  seek(t) {
    if (!this.buffer) return;
    const pos = Math.max(0, Math.min(t, this.duration));
    if (this.loop && (pos < this.loop.start || pos >= this.loop.end)) this.loop = null;
    if (this.playing) this.startSource(pos + LOOKAHEAD * this.speed);
    else this.pausedPos = pos;
    this.emit('seek');
  }

  /** Move a playing deck to `pos` at context time `when`, dipping it for a few ms so the jump doesn't click. */
  jumpTo(pos, when = this.ctx.currentTime + LOOKAHEAD) {
    if (!this.playing) {
      this.pausedPos = Math.max(0, Math.min(pos, this.duration));
      return;
    }
    const g = this.bus.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(1, now);
    g.setValueAtTime(1, Math.max(now, when - 0.004));
    g.linearRampToValueAtTime(0, when);
    g.linearRampToValueAtTime(1, when + 0.006);
    if (this.loop && (pos < this.loop.start || pos >= this.loop.end)) {
      const len = this.loop.end - this.loop.start;
      pos = this.loop.start + ((((pos - this.loop.start) % len) + len) % len); // keep the loop: wrap into it
    }
    this.startSource(Math.max(0, pos), when);
  }

  /** CDJ-style cue: paused → set cue here; playing → jump back to cue and stop. */
  cue() {
    if (!this.buffer) return;
    if (this.playing) {
      this.pause();
      this.seek(this.cuePoint);
    } else {
      const pos = this.snapToBeat(this.position);
      this.cuePoint = pos;
      this.seek(pos);
    }
    this.emit('cue');
  }

  setRate(rate, { silent = false } = {}) {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.rate = rate;
    this.applySpeed();
    queueMicrotask(() => this.retimeFx());
    if (this.keyLock) this.sendFx(); // pitch correction follows the tempo
    if (!silent) this.emit('rate');
  }

  /** Hand a new speed to the sources, rebasing the position so it stays continuous. */
  applySpeed() {
    const now = this.ctx.currentTime;
    const speed = this.speed;
    if (this.playing && now >= this.startTime) {
      const pos = this.positionAt(now);
      // With key lock, what you hear trails the read point by `lead`; the sources read
      // at the new speed straight away, so the heard position shifts by lead x (old - new).
      this.startPos = pos + (this.lead || 0) * (this.appliedSpeed - speed);
      this.startTime = now;
      if (this.loop && pos < this.loop.start) this.loop = null;
    }
    for (const s of this.sources) {
      s.playbackRate.cancelScheduledValues(now);
      s.playbackRate.setValueAtTime(speed, now);
    }
    this.appliedSpeed = speed;
  }

  /**
   * Sync's phase correction: run eps faster (or slower, eps < 0) for dur seconds from
   * `when`. The position books the whole correction at once, so a late tick can't overshoot.
   */
  trimPulse(eps, when, dur) {
    if (!this.playing) return;
    const v = this.speed;
    for (const s of this.sources) {
      s.playbackRate.setValueAtTime(v * (1 + eps), when);
      s.playbackRate.setValueAtTime(v, when + dur);
    }
    this.startPos += eps * v * dur; // back-to-back pulses tile: the next tick schedules from when + dur
  }

  /** Nudge (pitch bend) for manual beat-matching; call endBend() on release. */
  bend(amount) {
    this.bendFactor = 1 + amount;
    this.applySpeed();
  }

  endBend() {
    if (this.bendFactor === 1) return;
    this.bendFactor = 1;
    this.applySpeed();
    this.emit('bendEnd');
  }

  /** `pos` moved onto the beat it's near (within a quarter beat), else unchanged. */
  snapToBeat(pos) {
    const g = this.grid;
    if (!g) return pos;
    const snapped = g.nearest(pos);
    return Math.abs(snapped - pos) < g.beatSeconds(pos) * 0.25 ? Math.max(0, snapped) : pos;
  }

  /** An auto loop of `beats` from the beat the deck is in; the same size again exits it. */
  setLoop(beats) {
    if (!this.buffer) return;
    if (this.loop && this.loop.beats === beats) {
      this.exitLoop();
      return;
    }
    const g = this.grid;
    const pos = this.position;
    // From the beat the deck is in (without a grid: from here, at 120 BPM).
    let start = g ? Math.max(0, g.posAt(Math.floor(g.beatAt(pos) + 1e-6))) : pos;
    if (this.loop) start = this.loop.start; // resizing keeps the start
    const end = Math.min(this.duration, g ? g.posAt(g.beatAt(start) + beats) : start + beats * 0.5);
    this.engageLoop(start, end, beats, pos);
  }

  /**
   * Loop from `start` to `end` (track seconds). `pos` is where the deck is (read before the
   * loop is set: read after, it would already be wrapped into the new loop while the sources aren't).
   */
  engageLoop(start, end, beats, pos = this.position) {
    if (!(end - start >= 0.02)) return false;
    if (!this.loop && this.playing) this.slipStart();
    this.loop = { start, end, beats };
    if (!this.rolling) this.lastLoop = this.loop;
    this.loopIn = null;
    if (this.playing) {
      const p = pos;
      const inside = p >= start && p < end ? p : start + ((((p - start) % (end - start)) + (end - start)) % (end - start));
      if (inside !== p) this.startSource(inside + LOOKAHEAD * this.speed);
      else {
        this.startPos = p;
        this.startTime = this.ctx.currentTime;
      }
      for (const s of this.sources) {
        s.loopStart = start;
        s.loopEnd = end;
        s.loop = true;
      }
    }
    this.emit('loop');
    return true;
  }

  exitLoop() {
    if (!this.loop) return;
    if (this.playing) {
      const p = this.position;
      this.startPos = p;
      this.startTime = this.ctx.currentTime;
      for (const s of this.sources) s.loop = false;
    }
    this.loop = null;
    this.emit('loop');
    this.slipEnd();
  }

  /** Where a loop point or jump lands: on the nearest beat with quantize on and a grid. */
  quantized(pos) {
    const g = this.grid;
    if (!this.quantize || !g) return pos;
    return Math.max(0, g.posAt(Math.round(g.beatAt(pos))));
  }

  /** Loop In: mark the start (pressed inside a loop: a new start for it). */
  setLoopIn() {
    if (!this.buffer) return;
    const at = this.quantized(this.position);
    if (this.loop && at < this.loop.end - 0.02) return this.engageLoop(at, this.loop.end, this.beatsBetween(at, this.loop.end));
    this.loopIn = at;
    this.emit('loop');
  }

  /** Loop Out: close the loop from Loop In (or the loop's start) to here. */
  setLoopOut() {
    if (!this.buffer) return;
    const start = this.loopIn ?? this.loop?.start;
    if (start == null) return;
    let end = this.quantized(this.position);
    if (end <= start + 0.02) end = this.grid ? this.grid.posAt(this.grid.beatAt(start) + 1) : start + 0.5; // at least a beat
    this.engageLoop(start, Math.min(end, this.duration), this.beatsBetween(start, end));
  }

  beatsBetween(a, b) {
    const g = this.grid;
    return g ? Math.round((g.beatAt(b) - g.beatAt(a)) * 1000) / 1000 : null;
  }

  /** Halve (0.5) or double (2) the loop, keeping its start. */
  resizeLoop(factor) {
    const l = this.loop;
    if (!l) return;
    const g = this.grid;
    const beats = l.beats ? l.beats * factor : null;
    if (beats != null && (beats < 1 / 32 || beats > 512)) return;
    const end = Math.min(this.duration, g && beats ? g.posAt(g.beatAt(l.start) + beats) : l.start + (l.end - l.start) * factor);
    this.engageLoop(l.start, end, beats);
  }

  /** Reloop: back into the last loop (or out of the current one). */
  reloop() {
    if (this.loop) return this.exitLoop();
    const l = this.lastLoop;
    if (!l) return;
    const pos = this.position;
    if (this.playing) this.seek(l.start);
    this.engageLoop(l.start, l.end, l.beats, this.playing ? l.start : pos);
    if (!this.playing) this.pausedPos = l.start;
  }

  /**
   * Beat jump: `beats` forward (negative: back), keeping the place in the beat. Inside a loop
   * the loop moves with it.
   */
  beatJump(beats) {
    if (!this.buffer) return;
    const g = this.grid;
    const pos = this.position;
    const to = g ? g.posAt(g.beatAt(pos) + beats) : pos + beats * 0.5;
    if (this.loop) {
      const l = this.loop;
      const s = g ? g.posAt(g.beatAt(l.start) + beats) : l.start + beats * 0.5;
      const e = g ? g.posAt(g.beatAt(l.end) + beats) : l.end + beats * 0.5;
      if (s < 0 || e > this.duration) return;
      this.loop = { ...l, start: s, end: e };
    }
    if (to < 0 || to >= this.duration) return;
    this.seek(to);
  }

  // ---------------------------------------------------------------- slip

  setSlip(on) {
    this.slip = !!on;
    if (!this.slip) this.slipAnchor = null;
    this.emit('slip');
  }

  /** A slip-able move starts: remember where the track is, so it can carry on underneath. */
  slipStart(force = false) {
    if ((!this.slip && !force) || this.slipAnchor || !this.playing) return;
    this.slipAnchor = { pos: this.position, time: this.ctx.currentTime };
  }

  /** Where the track would be now, had the move not happened. */
  slipShadow(t = this.ctx.currentTime) {
    const a = this.slipAnchor;
    return a ? Math.min(this.duration, a.pos + (t - a.time) * this.rate) : null;
  }

  /** The move is over: pick the track up where it would have been. */
  slipEnd() {
    if (!this.slipAnchor) return;
    const shadow = this.slipShadow();
    this.slipAnchor = null;
    if (this.loop && (shadow < this.loop.start || shadow >= this.loop.end)) this.loop = null;
    if (this.playing && !this.reversing) this.seek(shadow);
    else if (!this.playing) this.pausedPos = shadow;
    this.emit('slip');
  }

  /** Roll: loop the last `beats` (from the current beat) while held; letting go slips back. */
  startRoll(beats) {
    if (!this.playing || !this.buffer) return;
    const g = this.grid;
    const pos = this.position;
    if (!this.rolling) this.slipStart(true);
    this.rolling = true;
    const start = g ? Math.max(0, g.posAt(Math.floor(g.beatAt(pos) / beats + 1e-6) * beats)) : pos;
    const end = g ? g.posAt(g.beatAt(start) + beats) : start + beats * 0.5;
    this.loop = null; // a fresh loop, not a resize
    this.engageLoop(start, Math.min(end, this.duration), beats, pos);
  }

  endRoll() {
    if (!this.rolling) return;
    this.rolling = false;
    if (this.loop) for (const s of this.sources) s.loop = false;
    this.loop = null;
    this.emit('loop');
    this.slipEnd();
  }

  // ---------------------------------------------------------------- scripted moves

  /** Stop a brake, spin back or reverse that's running. */
  endMotion() {
    clearTimeout(this.motionTimer);
    if (this.motion?.voice) this.scratchNode?.port.postMessage({ type: 'stop' });
    this.motion = null;
    this.reversing = false;
  }

  /** Play backwards from here (the scratch voice runs the record in reverse). Off: forwards again (or back to the slip point). */
  setReverse(on) {
    if (on === this.reversing || !this.buffer) return;
    if (on) {
      if (!this.playing || !this.scratchNode) return;
      this.slipStart();
      const t0 = this.ctx.currentTime + LOOKAHEAD;
      const pos0 = this.positionAt(t0);
      if (this.loop) this.exitLoopQuiet();
      this.stopSource(t0);
      this.sendScratchBuffer();
      this.scratchNode.port.postMessage({ type: 'run', pos: pos0, vel: -this.speed, at: t0 });
      this.motion = { t0, pos0, v0: -this.speed, a: 0, t1: Infinity, voice: true };
      this.reversing = true;
      this.busyUntil = Infinity;
      this.emit('reverse');
      return;
    }
    const pos = this.position;
    this.endMotion();
    this.busyUntil = 0;
    if (this.slipAnchor) {
      const shadow = this.slipShadow();
      this.slipAnchor = null;
      this.startSource(shadow + LOOKAHEAD * this.rate);
    } else this.startSource(pos);
    this.emit('reverse');
    this.emit('seek');
  }

  exitLoopQuiet() {
    for (const s of this.sources) s.loop = false;
    this.loop = null;
    this.emit('loop');
  }

  /** Vinyl brake: slow to a stop over `beats` beats, then pause there. */
  brake(beats = 2) {
    if (!this.playing || this.motion || !this.sources.length) return;
    const dur = Math.max(0.15, (this.beatSeconds || 0.5) * beats);
    const t0 = this.ctx.currentTime + 0.01;
    const v0 = this.speed;
    const pos0 = this.positionAt(t0);
    if (this.loop) this.exitLoopQuiet();
    for (const s of this.sources) {
      s.playbackRate.cancelScheduledValues(t0);
      s.playbackRate.setValueAtTime(v0, t0);
      s.playbackRate.linearRampToValueAtTime(0.0001, t0 + dur);
    }
    this.motion = { t0, pos0, v0, a: -v0 / dur, t1: t0 + dur };
    this.busyUntil = t0 + dur;
    this.emit('motion');
    this.motionTimer = setTimeout(() => this.finishMotion(), (t0 + dur - this.ctx.currentTime) * 1000 + 10);
  }

  /** Spin back: the record is flung backwards and runs down, then the deck stops there. */
  spinBack(beats = 2) {
    if (!this.playing || this.motion || !this.scratchNode) return;
    const dur = Math.max(0.3, (this.beatSeconds || 0.5) * beats);
    const t0 = this.ctx.currentTime + LOOKAHEAD;
    const pos0 = this.positionAt(t0);
    const v0 = -3 * this.speed;
    if (this.loop) this.exitLoopQuiet();
    this.stopSource(t0);
    this.sendScratchBuffer();
    this.scratchNode.port.postMessage({ type: 'run', pos: pos0, vel: v0, accel: -v0 / dur, at: t0 });
    this.motion = { t0, pos0, v0, a: -v0 / dur, t1: t0 + dur, voice: true };
    this.busyUntil = Infinity;
    this.emit('motion');
    this.motionTimer = setTimeout(() => this.finishMotion(), (t0 + dur - this.ctx.currentTime) * 1000 + 10);
  }

  /** A brake or spin back has run down: the deck is paused where it ended. */
  finishMotion() {
    const m = this.motion;
    if (!m) return;
    const pos = this.positionAt(m.t1);
    this.endMotion();
    this.stopSource();
    this.playing = false;
    this.busyUntil = 0;
    this.pausedPos = pos;
    this.emit('state');
  }

  // ---------------------------------------------------------------- CDJ cue

  /**
   * Cue pressed: playing → back to the cue point and stop; paused on the cue point → play for
   * as long as it's held (cueUp ends it); paused elsewhere → this is the new cue point.
   */
  cueDown() {
    if (!this.buffer) return;
    if (!this.playing && Math.abs(this.pausedPos - this.cuePoint) < 0.02) {
      this.play();
      this.cuePreviewing = true;
      this.emit('cue');
      return;
    }
    this.cue();
  }

  cueUp() {
    if (!this.cuePreviewing) return;
    this.cuePreviewing = false;
    if (!this.playing) return;
    this.pause();
    this.seek(this.cuePoint);
    this.emit('cue');
  }

  // ---------------------------------------------------------------- headphones and gain

  /** This channel in the headphones (pre-fader). */
  setCue(on) {
    this.cueOn = !!on;
    this.cueSend.gain.setTargetAtTime(this.cueOn ? 1 : 0, this.ctx.currentTime, 0.01);
    this.emit('cueMonitor');
  }

  /** Auto gain in dB (from the track's loudness; 0 = off). */
  setAutoGain(db) {
    this.autoDb = Number.isFinite(db) ? Math.max(-15, Math.min(12, db)) : 0;
    this.auto.gain.setTargetAtTime(dbToGain(this.autoDb), this.ctx.currentTime, 0.05);
  }

  /** Effects that follow the tempo: re-time them (play, seek, tempo changes). */
  retimeFx() {
    this.fxChain.sync?.() ?? this.fxChain.syncGate?.();
    this.color?.retime?.();
    const b = this.grid ? this.beatSeconds : 0.5;
    const echo = Math.min(3.9, Math.max(0.05, (b > 0.05 && b < 3 ? b : 0.5) * 0.75));
    for (const e of Object.values(this.stemEcho || {})) e.delay.delayTime.setTargetAtTime(echo, this.ctx.currentTime, 0.05);
  }

  /** Dip the deck for ~4 ms around a jump (e.g. key lock re-anchoring) so it doesn't click. */
  fadeSwap(fn) {
    const g = this.bus.gain;
    const t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(0, t + 0.004);
    setTimeout(() => {
      fn();
      const t2 = this.ctx.currentTime;
      g.cancelScheduledValues(t2);
      g.setValueAtTime(0, t2);
      g.linearRampToValueAtTime(1, t2 + 0.006);
    }, 5);
  }

  /**
   * Snap to beat: how far to move `pos` (track seconds, at most half a step either
   * way; a step is 1/div beat) so it sits on a step lined up with `other`'s. Without a usable
   * other deck it just rounds to this track's own nearest beat.
   */
  beatSnap(pos, other, div = 1) {
    const g = this.grid;
    if (!g) return 0;
    let target = 0; // phase (0..1) the beat should land on
    if (other && other !== this && other.playing && other.grid) {
      const k = [1, 2, 0.5].find((m) => Math.abs((this.effectiveBpm * m) / other.effectiveBpm - 1) < 0.1); // close tempos: line up with where the other deck is now
      if (k) target = frac((other.grid.beatAt(other.position) / k) * div);
    }
    const beat = g.beatAt(pos);
    let d = target - frac(beat * div); // in steps of 1/div beat
    if (d > 0.5) d -= 1;
    if (d < -0.5) d += 1;
    if (g.posAt(beat + d / div) < 0) d += 1; // before 0:00 would get clamped: take the next step instead
    return g.posAt(beat + d / div) - pos;
  }

  setEq(band, db) {
    const node = band === 'low' ? this.low : band === 'mid' ? this.mid : this.high;
    node.gain.setTargetAtTime(db, this.ctx.currentTime, 0.01);
  }

  setTrim(db) {
    this.trim.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.01);
  }

  setFader(v) {
    // Slight curve so the fader feels even to the ear.
    this.faderLevel = v * v;
    this.fader.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.01);
  }

  /** The colour knob: -1 … 0 (off) … +1 (see ColorFx; Filter by default: low-pass left, high-pass right). */
  setFilter(x) {
    this.color.set(x);
  }
}

const frac = (x) => x - Math.floor(x);

/** Peak level in dBFS from an analyser. */
export function peakDb(analyser, scratch) {
  analyser.getFloatTimeDomainData(scratch);
  let max = 0;
  for (let i = 0; i < scratch.length; i++) {
    const v = Math.abs(scratch[i]);
    if (v > max) max = v;
  }
  return max > 0 ? 20 * Math.log10(max) : -Infinity;
}
