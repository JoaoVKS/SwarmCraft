/**
 * Audio analysis: microphone, system/tab audio (screen share), or a file.
 *
 * Each step turns a magnitude spectrum + waveform window into a few control
 * signals in 0..1:
 *
 *   level   overall loudness (RMS of the waveform)
 *   bass    30-150 Hz     mid  150-2000 Hz     treble  2-12 kHz
 *   beat    1 on a detected onset (bass spectral flux), decaying to 0
 *
 * Each band is normalised against its own slowly decaying peak (automatic
 * gain), so quiet and loud material both drive the full 0..1 range, then
 * smoothed with an attack/release envelope.
 *
 * `FeatureExtractor` holds that logic. Live input feeds it from a Web Audio
 * AnalyserNode; offline renders feed it from a decoded file at exact frame
 * times (`FileAnalyzer`), so a render is reproducible and in sync.
 */

export type AudioSourceKind = 'off' | 'mic' | 'system' | 'file';

export const AUDIO_SIGNALS = ['level', 'bass', 'mid', 'treble', 'beat'] as const;
export type AudioSignal = (typeof AUDIO_SIGNALS)[number];
export type AudioFeatures = Record<AudioSignal, number>;

export interface AnalysisSettings {
  gain: number;
  /** Envelope attack / release, seconds. */
  attack: number;
  release: number;
  /** 0..1: higher detects more (weaker) onsets. */
  beatSensitivity: number;
  /** Seconds for the beat pulse to fall to ~37%. */
  beatDecay: number;
}

const FFT_SIZE = 2048;
const BANDS: Record<'bass' | 'mid' | 'treble', [number, number]> = {
  bass: [30, 150],
  mid: [150, 2000],
  treble: [2000, 12000],
};
/** Peak memory for the automatic gain, seconds. */
const AGC_TIME = 6;
/** Below this the input counts as silence (no gain boost of the noise floor). */
const SILENCE = 2e-4;
const MIN_BEAT_INTERVAL = 0.12;

const zeroFeatures = (): AudioFeatures => ({ level: 0, bass: 0, mid: 0, treble: 0, beat: 0 });

/** Stateful spectrum -> features step (envelopes, automatic gain, onset detector). */
export class FeatureExtractor {
  readonly features: AudioFeatures = zeroFeatures();
  private readonly peaks: Record<string, number> = {};
  private prevSpectrum = new Float32Array(0);
  private fluxMean = 0;
  private fluxVar = 0;
  private sinceBeat = 1;

  reset(): void {
    Object.assign(this.features, zeroFeatures());
    for (const key of Object.keys(this.peaks)) delete this.peaks[key];
    this.prevSpectrum = new Float32Array(0);
    this.fluxMean = 0;
    this.fluxVar = 0;
    this.sinceBeat = 1;
  }

  /**
   * @param mags   linear magnitude per FFT bin (|X| / N, Blackman window, like AnalyserNode)
   * @param wave   the time-domain window
   * @param binHz  sampleRate / fftSize
   */
  process(mags: Float32Array, wave: Float32Array, binHz: number, dt: number, s: AnalysisSettings): AudioFeatures {
    const f = this.features;
    if (dt <= 0) return f;
    if (this.prevSpectrum.length !== mags.length) this.prevSpectrum = new Float32Array(mags.length);

    const bandRms = (lo: number, hi: number) => {
      const i0 = Math.max(1, Math.floor(lo / binHz));
      const i1 = Math.min(mags.length - 1, Math.ceil(hi / binHz));
      let sum = 0;
      for (let i = i0; i <= i1; i++) sum += mags[i] * mags[i];
      return Math.sqrt(sum / Math.max(1, i1 - i0 + 1));
    };
    let sq = 0;
    for (const v of wave) sq += v * v;

    const raw: Record<Exclude<AudioSignal, 'beat'>, number> = {
      level: Math.sqrt(sq / Math.max(1, wave.length)),
      bass: bandRms(...BANDS.bass),
      mid: bandRms(...BANDS.mid),
      treble: bandRms(...BANDS.treble),
    };

    const peakFall = Math.exp(-dt / AGC_TIME);
    const kA = 1 - Math.exp(-dt / Math.max(1e-3, s.attack));
    const kR = 1 - Math.exp(-dt / Math.max(1e-3, s.release));
    for (const key of Object.keys(raw) as (keyof typeof raw)[]) {
      const v = raw[key];
      const peak = Math.max(v, (this.peaks[key] ?? 0) * peakFall);
      this.peaks[key] = peak;
      const target = peak < SILENCE ? 0 : Math.min(1, (v / peak) * s.gain);
      f[key] += (target - f[key]) * (target > f[key] ? kA : kR);
    }

    // Onsets: positive spectral flux in the bass/low-mid range against an
    // adaptive threshold (running mean + k·std).
    const i0 = Math.max(1, Math.floor(30 / binHz));
    const i1 = Math.min(mags.length - 1, Math.ceil(300 / binHz));
    let flux = 0;
    for (let i = i0; i <= i1; i++) flux += Math.max(0, mags[i] - this.prevSpectrum[i]);
    this.prevSpectrum.set(mags);
    const kStat = 1 - Math.exp(-dt / 1.0);
    const d = flux - this.fluxMean;
    this.fluxMean += d * kStat;
    this.fluxVar += (d * d - this.fluxVar) * kStat;
    const k = 3 - 2.5 * Math.min(1, Math.max(0, s.beatSensitivity));
    this.sinceBeat += dt;
    f.beat *= Math.exp(-dt / Math.max(0.01, s.beatDecay));
    if (raw.level > SILENCE && flux > this.fluxMean + k * Math.sqrt(this.fluxVar) && this.sinceBeat > MIN_BEAT_INTERVAL) {
      f.beat = 1;
      this.sinceBeat = 0;
    }
    return f;
  }
}

// ── FFT (offline analysis) ──────────────────────────────────────────────────

const blackman = (() => {
  const w = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    const x = (2 * Math.PI * i) / FFT_SIZE;
    w[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
  }
  return w;
})();

/** In-place radix-2 complex FFT. */
function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Deterministic analysis of a decoded file at arbitrary times (offline renders). */
export class FileAnalyzer {
  readonly extractor = new FeatureExtractor();
  private readonly mono: Float32Array;
  private readonly re = new Float32Array(FFT_SIZE);
  private readonly im = new Float32Array(FFT_SIZE);
  private readonly mags = new Float32Array(FFT_SIZE / 2);
  private readonly wave = new Float32Array(FFT_SIZE);

  constructor(readonly buffer: AudioBuffer) {
    this.mono = mixdown(buffer);
  }

  /**
   * Features at `time` seconds into the file, after a step of `dt`. The
   * window is centred on `time`, so a sound shows up on the frame it starts
   * on instead of one frame later.
   */
  at(time: number, dt: number, s: AnalysisSettings): AudioFeatures {
    const start = Math.round(time * this.buffer.sampleRate) - FFT_SIZE / 2;
    for (let i = 0; i < FFT_SIZE; i++) {
      const j = start + i;
      const v = j >= 0 && j < this.mono.length ? this.mono[j] : 0;
      this.wave[i] = v;
      this.re[i] = v * blackman[i];
      this.im[i] = 0;
    }
    fft(this.re, this.im);
    for (let k = 0; k < this.mags.length; k++) this.mags[k] = Math.hypot(this.re[k], this.im[k]) / FFT_SIZE;
    return this.extractor.process(this.mags, this.wave, this.buffer.sampleRate / FFT_SIZE, dt, s);
  }
}

function mixdown(b: AudioBuffer): Float32Array {
  const out = new Float32Array(b.length);
  for (let c = 0; c < b.numberOfChannels; c++) {
    const ch = b.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / b.numberOfChannels;
  }
  return out;
}

const formatTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ── Live input ──────────────────────────────────────────────────────────────

export class AudioInput {
  kind: AudioSourceKind = 'off';
  /** Human-readable state for the UI. */
  status = 'Off';
  private readonly extractor = new FeatureExtractor();
  readonly features = this.extractor.features;
  /** The last loaded file, decoded (kept after stopping, for offline renders). */
  file?: { name: string; buffer: AudioBuffer };

  private ctx?: AudioContext;
  private analyser?: AnalyserNode;
  private source?: AudioNode;
  private stream?: MediaStream;
  private element?: HTMLAudioElement;
  private section?: { start: number; end: number };
  private spectrum = new Float32Array(0);
  private wave = new Float32Array(0);

  get active(): boolean {
    return this.kind !== 'off';
  }

  /** Playback position of the file, seconds (null when no file is playing). */
  get filePosition(): number | null {
    return this.element ? this.element.currentTime : null;
  }

  async useMicrophone(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    this.connectStream(stream, 'mic', 'Microphone');
  }

  /** Screen/tab share with audio. Chrome needs "Share audio" ticked in the picker. */
  async useSystemAudio(): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
    } as DisplayMediaStreamOptions);
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('No audio in the share: tick "Share system audio" (or "Share tab audio") in the picker.');
    }
    // Only the audio is used; the video track stays alive because ending it can end the share.
    stream.getVideoTracks().forEach((t) => (t.enabled = false));
    this.connectStream(stream, 'system', 'System audio');
  }

  async useFile(file: File): Promise<void> {
    const ctx = this.context();
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    this.stop();
    this.file = { name: file.name, buffer };
    const el = new Audio(URL.createObjectURL(file));
    el.loop = true;
    const node = ctx.createMediaElementSource(el);
    node.connect(ctx.destination); // you hear the file
    this.attach(node, 'file', `${file.name} (${formatTime(buffer.duration)})`);
    this.element = el;
    if (this.section) el.currentTime = this.section.start;
    await el.play();
  }

  /**
   * Live file playback loops [start, start + duration] (the section an
   * audio-synced render will use), or the whole file when `null`.
   */
  setSection(section: { start: number; duration: number } | null): void {
    const next = section ? { start: section.start, end: section.start + section.duration } : undefined;
    const moved = next?.start !== this.section?.start;
    this.section = next;
    if (this.element && next && moved) this.element.currentTime = next.start;
  }

  stop(): void {
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.element) {
      this.element.pause();
      URL.revokeObjectURL(this.element.src);
    }
    this.source = undefined;
    this.stream = undefined;
    this.element = undefined;
    this.kind = 'off';
    this.status = 'Off';
    this.extractor.reset();
  }

  /** Advances the analysis by `dt` seconds and returns the current features. */
  update(dt: number, s: AnalysisSettings): AudioFeatures {
    const a = this.analyser;
    if (!a || !this.active || dt <= 0) return this.features;
    const el = this.element;
    // A section starting past the end of the file would seek every frame: play it all.
    if (el && this.section && !(el.duration <= this.section.start)) {
      const { start, end } = this.section;
      if (el.currentTime >= end || el.currentTime < start - 0.05 || el.ended) {
        el.currentTime = start;
        if (el.paused) void el.play();
      }
    }
    a.getFloatFrequencyData(this.spectrum);
    a.getFloatTimeDomainData(this.wave);
    const mags = this.spectrum;
    for (let i = 0; i < mags.length; i++) mags[i] = mags[i] > -160 ? 10 ** (mags[i] / 20) : 0;
    return this.extractor.process(mags, this.wave, a.context.sampleRate / a.fftSize, dt, s);
  }

  private context(): AudioContext {
    this.ctx ??= new AudioContext();
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  private connectStream(stream: MediaStream, kind: AudioSourceKind, label: string): void {
    const ctx = this.context();
    this.stop();
    this.stream = stream;
    // A stream ending (share stopped from the browser bar, mic unplugged) turns audio off.
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.stream === stream) this.stop();
    });
    this.attach(ctx.createMediaStreamSource(stream), kind, label);
  }

  private attach(node: AudioNode, kind: AudioSourceKind, label: string): void {
    const ctx = this.context();
    if (!this.analyser) {
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = FFT_SIZE;
      this.analyser.smoothingTimeConstant = 0;
      this.spectrum = new Float32Array(this.analyser.frequencyBinCount);
      this.wave = new Float32Array(this.analyser.fftSize);
    }
    node.connect(this.analyser);
    this.source = node;
    this.kind = kind;
    this.status = label;
    this.extractor.reset();
  }
}

/** 16-bit PCM WAV of [start, start + duration] seconds of `b` (for muxing with the frames). */
export function encodeWav(b: AudioBuffer, start: number, duration: number): Uint8Array<ArrayBuffer> {
  const channels = Math.min(2, b.numberOfChannels);
  const rate = b.sampleRate;
  const s0 = Math.max(0, Math.round(start * rate));
  const n = Math.max(0, Math.round(duration * rate));
  const dataBytes = n * channels * 2;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const tag = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  tag(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  tag(36, 'data');
  v.setUint32(40, dataBytes, true);
  const data = Array.from({ length: channels }, (_, c) => b.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels; c++) {
      const j = s0 + i;
      const x = j < b.length ? data[c][j] : 0; // past the end of the file: silence
      v.setInt16(o, Math.max(-1, Math.min(1, x)) * 0x7fff, true);
      o += 2;
    }
  }
  return out;
}
