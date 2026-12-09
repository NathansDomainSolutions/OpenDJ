import { FxChain, ColorFx, FX_TYPES, roomImpulse, noiseBuffer } from '../../src/renderer/fx.js';

const SR = 48000;
const SECONDS = 4;
const BEAT = 0.5; // 120 BPM

// A deck stand-in with a fixed 120 BPM grid, playing from 0.
const grid = { beatSeconds: () => BEAT, beatAt: (p) => p / BEAT, posAt: (b) => b * BEAT };
const deck = { grid, playing: true, position: 0, rate: 1, speed: 1, fxDelay: 0, beatSeconds: BEAT, name: 'A' };

/** Kick on every beat plus a 220 Hz saw pad: enough spectrum for every effect to act on. */
function source(ctx) {
  const n = SR * SECONDS, b = ctx.createBuffer(2, n, SR);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < n; i++) {
      const t = i / SR, inBeat = t % BEAT;
      const saw = 2 * ((t * 220) % 1) - 1;
      d[i] = 0.25 * saw + 0.6 * Math.sin(2 * Math.PI * 55 * inBeat) * Math.exp(-inBeat * 12);
    }
  }
  const s = ctx.createBufferSource();
  s.buffer = b;
  return s;
}

async function render(setup) {
  const ctx = new OfflineAudioContext(2, SR * SECONDS, SR);
  await ctx.audioWorklet.addModule(new URL('../../src/renderer/fx.worklet.js', import.meta.url));
  const shared = { impulse: roomImpulse(ctx, 2.6), noise: noiseBuffer(ctx), crusherReady: true, fxWorklet: Promise.resolve(true) };
  const src = source(ctx);
  const node = await setup(ctx, shared);
  src.connect(node.input);
  node.output.connect(ctx.destination);
  src.start(0);
  const out = await ctx.startRendering();
  return [out.getChannelData(0), out.getChannelData(1)];
}

const rms = (x, from = 0, to = x.length) => { let s = 0; for (let i = from; i < to; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const diff = (a, b, from, to) => { const d = new Float32Array(to - from); for (let i = from; i < to; i++) d[i - from] = a[i] - b[i]; return rms(d); };
const finite = (x) => x.every(Number.isFinite);

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

const chainWith = (patchFn) => async (ctx, shared) => {
  const c = new FxChain(ctx, deck, shared);
  await shared.fxWorklet;
  c.attachCrusher();
  patchFn?.(c);
  c.sync();
  return c;
};

const dry = await render(chainWith());
const w0 = SR * 1, w1 = SR * 3; // judge the middle, after glides settle
const dryLevel = rms(dry[0], w0, w1);
check('dry chain is transparent-ish', dryLevel > 0.1, `rms ${dryLevel.toFixed(3)}`);

for (const name of Object.keys(FX_TYPES)) {
  if (name === 'roll') continue; // deck move, not a sound
  const out = await render(chainWith((c) => c.set(name, { on: true, amount: 0.8 })));
  const d = diff(out[0], dry[0], w0, w1) / dryLevel;
  const level = rms(out[0], w0, w1) / dryLevel;
  check(`${name} changes the sound`, finite(out[0]) && finite(out[1]) && d > 0.08, `difference ${(100 * d).toFixed(1)}% of dry, finite ${finite(out[0])}`);
  // An effect at 80% shouldn't more than double the level: that just slams the limiter.
  check(`${name} keeps the level sane`, level < 2, `level ${(100 * level).toFixed(0)}% of dry`);
}

// The phaser's wet path on its own (dry muted): silent means its feedback loop got muted.
{
  const out = await render(chainWith((c) => {
    c.set('phaser', { on: true, amount: 1 });
    c.phDry.gain.cancelScheduledValues(0);
    c.phDry.gain.value = 0;
  }));
  const lvl = rms(out[0], w0, w1) / dryLevel;
  check('phaser wet path is audible', lvl > 0.2, `wet alone ${(100 * lvl).toFixed(1)}% of dry`);
}

// The gate actually chops: compare the level on the step with the level between steps.
{
  const out = await render(chainWith((c) => c.set('gate', { on: true, amount: 1, div: 2 })));
  const step = BEAT / 2, open = [], shut = [];
  for (let k = 4; k < 14; k++) {
    const t = k * step;
    open.push(rms(out[0], Math.round((t + step * 0.1) * SR), Math.round((t + step * 0.35) * SR)));
    shut.push(rms(out[0], Math.round((t + step * 0.6) * SR), Math.round((t + step * 0.9) * SR)));
  }
  const o = open.reduce((a, b) => a + b) / open.length, s = shut.reduce((a, b) => a + b) / shut.length;
  check('gate opens on the step and closes between', o > 4 * s, `open ${o.toFixed(3)} vs shut ${s.toFixed(3)}`);
}

// Echo off again: the send closes, so after the tail the output is the dry signal again.
{
  const out = await render(async (ctx, shared) => {
    const c = await chainWith((x) => x.set('echo', { on: true, amount: 0.5 }))(ctx, shared);
    ctx.suspend(0.6).then(() => { c.set('echo', { on: false }); ctx.resume(); });
    return c;
  });
  const late = diff(out[0], dry[0], SR * 3.5, SR * 4) / dryLevel;
  check('echo rings out after switching off', late < 0.5, `difference at the end ${(100 * late).toFixed(1)}%`);
}

// Colour FX: each type, both sides of the knob, changes the sound and stays finite.
for (const type of ['filter', 'space', 'dubecho', 'noise', 'crush']) {
  for (const x of [-0.8, 0.8]) {
    const out = await render(async (ctx, shared) => {
      const c = new ColorFx(ctx, deck, shared);
      c.setType(type);
      c.set(x);
      return c;
    });
    const d = diff(out[0], dry[0], w0, w1) / dryLevel;
    check(`colour ${type} ${x < 0 ? 'left' : 'right'}`, finite(out[0]) && d > 0.08, `difference ${(100 * d).toFixed(1)}%`);
  }
}
// Colour FX at the centre is off.
{
  const out = await render(async (ctx, shared) => { const c = new ColorFx(ctx, deck, shared); c.set(0); return c; });
  const d = diff(out[0], dry[0], w0, w1) / dryLevel;
  check('colour knob centred is transparent', d < 0.05, `difference ${(100 * d).toFixed(1)}%`);
}

console.log('BEATFX ' + JSON.stringify(results));
