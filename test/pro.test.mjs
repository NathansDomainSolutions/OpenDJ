// The pro deck controls (beat jump, loops by hand, slip, brake, CDJ cue), effects metadata,
// loudness, and the mix recorder's files — without an audio device.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Deck } from '../src/renderer/engine.js';
import { FX_TYPES, divLabel, FxChain } from '../src/renderer/fx.js';
import { measureLoudness } from '../src/renderer/analysis.js';

const require = createRequire(import.meta.url);
const { WavWriter, writeTracklist, cueTime } = require('../src/live-main.js');

const near = (a, b, eps = 1e-6, msg) => assert.ok(Math.abs(a - b) < eps, `${msg || ''} ${a} ≠ ${b}`);

// A deck at 120 BPM (a beat is 0.5 s), playing from 30 s at context time 0; now is 10 s.
const deck = (over = {}) => {
  const d = Object.assign(Object.create(Deck.prototype), {
    ctx: { currentTime: 10 }, buffer: { duration: 600 }, track: { bpm: 120, beatOffset: 0 },
    playing: true, startPos: 30, startTime: 0, rate: 1, appliedSpeed: 1, busyUntil: 0,
    bendFactor: 1, sources: [], lead: 0, loop: null, keyShift: 0, keyLock: false, quantize: true,
    slip: false, slipAnchor: null, motion: null, reversing: false, cuePoint: 0, pausedPos: 0,
    fxChain: { syncGate() {}, sync() {} }, emit() {}, sendFx() {}, listeners: new Set(),
  }, over);
  // Sources are faked: startSource records where it was told to play from.
  d.startSource = function (at, when = this.ctx.currentTime + 0.025) {
    this.motion = null;
    this.startPos = at;
    this.startTime = when;
    this.appliedSpeed = this.speed;
    this.started = { at, when };
  };
  d.stopSource = function () {};
  return d;
};

// ---------------------------------------------------------------- beat jump
{
  const d = deck();
  assert.equal(d.position, 40);
  d.ctx.currentTime = 10.1; // 40.1 s: a fifth of the way into a beat
  d.beatJump(8);
  near(d.started.at, 44.1 + 0.025, 1e-9, 'jumps 8 beats (4 s) keeping the place in the beat');
  d.ctx.currentTime = 10.2;
  const before = d.position;
  d.beatJump(-4);
  near(d.started.at, before - 2 + 0.025, 1e-9, 'jumps back');
}
{
  const d = deck();
  d.loop = { start: 40, end: 42, beats: 4 };
  d.beatJump(4);
  assert.deepEqual([d.loop.start, d.loop.end], [42, 44], 'inside a loop the loop moves with the jump');
}
{
  const d = deck({ playing: false, pausedPos: 1 });
  d.beatJump(-8);
  assert.equal(d.pausedPos, 1, 'a jump to before the start is ignored');
}

// ---------------------------------------------------------------- loops by hand
{
  const d = deck();
  d.ctx.currentTime = 10.05; // 40.05 s → Loop In snaps to the beat at 40
  d.setLoopIn();
  assert.equal(d.loopIn, 40);
  d.ctx.currentTime = 11.97; // 41.97 s → Loop Out snaps to 42
  d.setLoopOut();
  assert.deepEqual([d.loop.start, d.loop.end, d.loop.beats], [40, 42, 4], 'In / Out make a 4-beat loop on the beats');
  assert.equal(d.loopIn, null);
  d.resizeLoop(0.5);
  assert.deepEqual([d.loop.start, d.loop.end, d.loop.beats], [40, 41, 2], 'halved, keeping its start');
  d.resizeLoop(2);
  d.resizeLoop(2);
  assert.deepEqual([d.loop.end, d.loop.beats], [44, 8], 'doubled twice');
  d.exitLoop();
  assert.equal(d.loop, null);
  d.reloop();
  assert.deepEqual([d.loop.start, d.loop.end], [40, 44], 'reloop goes back into the last loop');
}
{
  const d = deck({ quantize: false });
  d.ctx.currentTime = 10.05;
  d.setLoopIn();
  near(d.loopIn, 40.05, 1e-9, 'quantize off: Loop In lands where pressed');
}
{
  const d = deck();
  d.ctx.currentTime = 10.3;
  d.setLoop(4);
  assert.deepEqual([d.loop.start, d.loop.end, d.loop.beats], [40, 42, 4], 'an auto loop starts on the beat the deck is in');
  d.setLoop(4);
  assert.equal(d.loop, null, 'the same size again leaves it');
}

// ---------------------------------------------------------------- slip
{
  const d = deck();
  d.setSlip(true);
  d.setLoop(1); // a 1-beat loop at 40 s
  assert.ok(d.slipAnchor, 'a loop with slip on starts a slip');
  d.ctx.currentTime = 13; // 3 s later: the track would be at 43 s
  d.exitLoop();
  near(d.started.at, 43 + 0.025, 1e-9, 'leaving the loop picks the track up where it would have been');
  assert.equal(d.slipAnchor, null);
}
{
  const d = deck();
  d.startRoll(0.25);
  assert.ok(d.loop && d.rolling && d.slipAnchor, 'a roll loops a slice and always slips');
  d.ctx.currentTime = 12;
  d.endRoll();
  assert.equal(d.loop, null);
  near(d.started.at, 42 + 0.025, 1e-9, 'and lets go where the track would be');
}

// ---------------------------------------------------------------- brake
{
  const d = deck();
  const ramps = [];
  d.sources = [{ playbackRate: { cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime(v, t) { ramps.push([v, t]); } } }];
  d.brake(2); // two beats: 1 s
  assert.equal(ramps.length, 1, 'the sources ramp down');
  const m = d.motion;
  near(m.t1 - m.t0, 1, 1e-9, 'over two beats');
  d.ctx.currentTime = m.t1 + 5;
  near(d.position, m.pos0 + 0.5, 1e-9, 'a linear slow-down covers half the distance');
  clearTimeout(d.motionTimer);
  d.finishMotion();
  assert.equal(d.playing, false, 'then the deck stops');
  near(d.pausedPos, m.pos0 + 0.5, 1e-9, 'where it ran down');
}

// ---------------------------------------------------------------- CDJ cue
{
  const d = deck({ playing: false, pausedPos: 12, cuePoint: 12 });
  d.play = function () { this.playing = true; };
  d.pause = function () { this.playing = false; };
  d.seek = function (t) { this.pausedPos = t; };
  d.cueDown();
  assert.ok(d.playing && d.cuePreviewing, 'held on the cue point, it plays');
  d.cueUp();
  assert.equal(d.playing, false);
  assert.equal(d.pausedPos, 12, 'let go: back to the cue point');
}

// ---------------------------------------------------------------- effects metadata
for (const [name, t] of Object.entries(FX_TYPES)) {
  if (t.divs) {
    assert.ok(t.divs.includes(t.div), `${name}: its default division is one of its divisions`);
    for (const div of t.divs) assert.ok(divLabel(name, div), `${name}: a label for ${div}`);
  }
}
{
  // Retiming without a running graph (as in the gate test) is harmless.
  const fx = Object.assign(Object.create(FxChain.prototype), { state: { echo: { on: true, amount: 0.5, div: 0.75 } } });
  fx.retime();
}

// ---------------------------------------------------------------- loudness
{
  const sr = 48000;
  const tone = (amp) => Float32Array.from({ length: sr * 6 }, (_, i) => amp * Math.sin((2 * Math.PI * 997 * i) / sr));
  const loud = measureLoudness(tone(0.1), sr);
  near(loud.lufs, -20, 0.15, 'a −20 dBFS 997 Hz tone (on both channels) reads −20 LUFS');
  const quiet = measureLoudness(tone(0.05), sr);
  near(loud.lufs - quiet.lufs, 6.0, 0.15, 'half the level is 6 dB quieter');
  assert.equal(measureLoudness(new Float32Array(sr), sr).lufs, null, 'silence has no loudness');
}

// ---------------------------------------------------------------- the recorder's files
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oscardj-rec-'));
  const file = path.join(dir, 'mix.wav');
  const w = new WavWriter(file, { sampleRate: 48000, bits: 24 });
  const l = Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 10) * 0.5);
  w.write(l, l.map((v) => -v));
  w.write(new Float32Array([2, -2]), new Float32Array([0, 0])); // clipped, not wrapped
  w.close();
  const b = fs.readFileSync(file);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt16LE(34), 24);
  assert.equal(b.readUInt32LE(40), (4800 + 2) * 6, 'the data size is written');
  assert.equal(b.readUInt32LE(4), 36 + (4800 + 2) * 6);
  assert.equal(b.length, 44 + (4800 + 2) * 6);
  assert.equal(b.readIntLE(44 + 4800 * 6, 3), 8388607, '+2 clips to full scale');
  const [txt, cue] = writeTracklist([file], [{ offset: 0, title: 'One', artist: 'A' }, { offset: 125.5, title: 'Two "B"', artist: '' }], 'My mix');
  assert.match(fs.readFileSync(txt, 'utf8'), /02\. \[2:05\] Two "B"/);
  const sheet = fs.readFileSync(cue, 'utf8');
  assert.match(sheet, /FILE "mix.wav" WAVE/);
  assert.match(sheet, /TRACK 02 AUDIO\n {4}TITLE "Two 'B'"/);
  assert.match(sheet, /INDEX 01 02:05:38/);
  assert.equal(cueTime(61), '01:01:00');
  for (const f of [file, txt, cue]) fs.unlinkSync(f);
  fs.rmdirSync(dir);
}

console.log('all pro deck, effects, loudness and recorder checks passed');
