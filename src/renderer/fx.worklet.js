// Small audio-thread helpers for the effects and the recorder.
//  • 'crusher': bit depth and sample-rate reduction (the Crush beat FX and colour FX).
//  • 'recorder': hands the master out to the page in blocks, for recording the mix.

class Crusher extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      { name: 'hold', defaultValue: 1, minValue: 1, maxValue: 64, automationRate: 'k-rate' }, // samples each value is held (sample-rate reduction)
    ];
  }

  constructor() {
    super();
    this.held = [0, 0];
    this.count = 0;
  }

  process(inputs, outputs, params) {
    const input = inputs[0];
    const out = outputs[0];
    if (!input.length) return true; // nothing connected yet: stay alive, output silence
    const bits = params.bits[0];
    const hold = Math.max(1, Math.round(params.hold[0]));
    const steps = 2 ** (bits - 1);
    const n = out[0].length;
    for (let i = 0; i < n; i++) {
      if (this.count <= 0) {
        for (let c = 0; c < out.length; c++) {
          const x = input[Math.min(c, input.length - 1)][i];
          this.held[c] = bits >= 16 ? x : Math.round(x * steps) / steps;
        }
        this.count = hold;
      }
      this.count--;
      for (let c = 0; c < out.length; c++) out[c][i] = this.held[c] ?? 0;
    }
    return true;
  }
}

// Collects ~0.25 s of stereo audio, then posts it (transferred) to the page.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.size = Math.round(sampleRate / 4);
    this.fresh();
    this.port.onmessage = ({ data }) => {
      if (data === 'start') {
        this.fresh();
        this.on = true;
      } else if (data === 'stop') {
        this.flush();
        this.on = false;
        this.port.postMessage({ done: true });
      }
    };
  }

  fresh() {
    this.l = new Float32Array(this.size);
    this.r = new Float32Array(this.size);
    this.fill = 0;
  }

  flush() {
    if (!this.fill) return;
    const l = this.l.slice(0, this.fill);
    const r = this.r.slice(0, this.fill);
    this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
    this.fresh();
  }

  process(inputs, outputs) {
    const input = inputs[0];
    if (outputs[0]?.length) for (const ch of outputs[0]) ch.fill(0);
    if (!this.on || !input.length) return true;
    const L = input[0];
    const R = input[1] || input[0];
    for (let i = 0; i < L.length; i++) {
      this.l[this.fill] = L[i];
      this.r[this.fill] = R[i];
      if (++this.fill === this.size) this.flush();
    }
    return true;
  }
}

registerProcessor('crusher', Crusher);
registerProcessor('recorder', Recorder);
