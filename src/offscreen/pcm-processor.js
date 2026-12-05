// AudioWorkletProcessor: mix down to mono, anti-alias low-pass filter, downsample to 16kHz Float32, compute frame RMS & ZCR
class RvPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.phase = 0;
    this.lastSample = 0;
    // 1st-order anti-aliasing low-pass filter (~7.2kHz cutoff) when downsampling from >18kHz
    this.useLp = sampleRate > 18000;
    this.lpAlpha = this.useLp ? (1 - Math.exp((-2 * Math.PI * 7200) / sampleRate)) : 1;
    this.lpState = 0;
    this.outBuf = new Float32Array(1600); // 100ms at 16kHz
    this.outLen = 0;
    this.sumSq = 0;
    this.prevOut = 0;
    this.zcrCount = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0];
    if (!input || !input.length || !input[0] || !input[0].length) return true;
    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const n = ch0.length;
    const ratio = this.ratio;
    const useLp = this.useLp;
    const lpAlpha = this.lpAlpha;

    for (let i = 0; i < n; i++) {
      const raw = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      let s = raw;
      if (useLp) {
        this.lpState += lpAlpha * (raw - this.lpState);
        s = this.lpState;
      }
      while (this.phase < 1) {
        const interp = this.lastSample + (s - this.lastSample) * Math.max(0, this.phase);
        this.outBuf[this.outLen++] = interp;
        this.sumSq += interp * interp;
        if ((interp >= 0 && this.prevOut < 0) || (interp < 0 && this.prevOut >= 0)) {
          this.zcrCount += 1;
        }
        this.prevOut = interp;
        if (this.outLen >= this.outBuf.length) {
          const rms = Math.sqrt(this.sumSq / this.outBuf.length);
          const zcr = this.zcrCount / this.outBuf.length;
          const packet = this.outBuf;
          this.port.postMessage({ samples: packet, rms, zcr }, [packet.buffer]);
          this.outBuf = new Float32Array(1600);
          this.outLen = 0;
          this.sumSq = 0;
          this.zcrCount = 0;
        }
        this.phase += ratio;
      }
      this.phase -= 1;
      this.lastSample = s;
    }
    return true;
  }
}

registerProcessor('rv-pcm-processor', RvPcmProcessor);
