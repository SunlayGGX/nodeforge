// CHOP pack (/ch, "Motion FX"): nodes produce sampled channel clips; chop("path/chan") reads them from parameter
// expressions, and Export CHOPs write such expressions into the parameters they drive.
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { buildObject, examples } from '../core/examples.ts';
import { evalExpr, noise3, rng } from '../core/expr.ts';
import { fileBytes } from '../core/fileio.ts';
import { channelNames, composeSRT, defineNode, exprExtensions, P, type CookContext, type Key, type Node, type NodeDef, type ParmDef, type ParmValue, type Scene } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';

/** Channel clip. `start`/`end` are frames (inclusive), `rate` is samples per frame: sample i is at frame start + i / rate. */
export type Clip = { start: number; end: number; rate: number; channels: Record<string, Float32Array> };

/** Linear interpolation between samples; holds the first/last value outside the range. */
export function sampleClip(c: Clip, name: string, frame: number): number {
  const a = c.channels[name];
  if (!a) throw new Error(`No channel "${name}"`);
  const x = Math.min(a.length - 1, Math.max(0, (frame - c.start) * c.rate)), i = Math.floor(x), f = x - i;
  return f ? a[i] + (a[i + 1] - a[i]) * f : a[i];
}

const F = 'Channel';
const RANGE = [
  P.float('start', 'Start Frame', '$FSTART', { folder: F }), P.float('end', 'End Frame', '$FEND', { folder: F }),
  P.float('rate', 'Samples per Frame', 1, { folder: F }),
];
const names = (s: string) => s.split(/[\s,]+/).filter(Boolean);
const samples = (c: Clip) => Object.values(c.channels)[0]?.length ?? 0;
/** Seconds between two samples. */
const dtOf = (c: Clip, fps: number) => 1 / (c.rate * fps);

/** Builds a clip over the node's range: f(channelIndex, frame, channelName). */
function makeClip(p: Record<string, any>, chans: string[], f: (k: number, frame: number, name: string) => number): Clip {
  const rate = Math.max(1e-3, p.rate), n = Math.max(1, Math.round((p.end - p.start) * rate) + 1), channels: Record<string, Float32Array> = {};
  chans.forEach((name, k) => {
    const a = (channels[name] = new Float32Array(n));
    for (let i = 0; i < n; i++) a[i] = f(k, p.start + i / rate, name);
  });
  return { start: p.start, end: p.start + (n - 1) / rate, rate, channels };
}

function chop(d: Omit<NodeDef, 'context'>): void {
  defineNode({ icon: 'chop', ...d, context: 'chop' });
}
const one = { inputs: 1, minInputs: 1, inputLabels: ['Channels'] };

registerIcon('wave', '<path d="M3 12c2-7 5-7 7 0s5 7 7 0 3-5 4-4"/><path d="M3 20h18" stroke-opacity=".4"/>', '#9df0a6');
registerIcon('fetch', '<path d="M4 12h10M10 8l4 4-4 4"/><rect x="15" y="6" width="5" height="12"/>', '#9df0a6');
registerIcon('audio', '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9a4 4 0 010 6M18.5 6.5a8 8 0 010 11"/>', '#9df0a6');
registerIcon('spectrum', '<path d="M5 20v-6M9 20V8M13 20v-9M17 20V5M21 20v-4M3 20h19"/>', '#9df0a6');
registerIcon('spring', '<path d="M12 2v3l-5 2 10 3-10 3 10 3-5 2v3"/>', '#9df0a6');
registerIcon('export', '<rect x="3" y="6" width="9" height="12" rx="1"/><path d="M12 12h9M17 8l4 4-4 4"/>', '#ffb35c');

// ------------------------------------------------------------------------------- generators

const WAVES: Record<string, (x: number) => number> = {
  sine: (x) => Math.sin(2 * Math.PI * x),
  square: (x) => (x - Math.floor(x) < 0.5 ? 1 : -1),
  triangle: (x) => 1 - 4 * Math.abs(((x + 0.25) % 1 + 1) % 1 - 0.5),
  sawtooth: (x) => 2 * (((x + 0.5) % 1 + 1) % 1) - 1,
};

chop({
  type: 'wave', label: 'Wave', category: 'Generators', icon: 'wave', inputs: 0,
  parms: [
    P.string('channel', 'Channel Names', 'chan0', { help: 'Space-separated; each gets the same wave' }),
    P.menu('wavetype', 'Wave Type', Object.keys(WAVES), { menuLabels: ['Sine', 'Square', 'Triangle', 'Sawtooth'] }),
    P.float('period', 'Period', 1, { help: 'Seconds per cycle' }), P.float('phase', 'Phase', 0, { help: 'Cycles' }),
    P.float('amp', 'Amplitude', 1), P.float('offset', 'Offset', 0), ...RANGE,
  ],
  help: 'Periodic waveform (sine, square, triangle, sawtooth): offset + amplitude * wave(time / period + phase), with time in seconds ($T). All shapes start at 0 and rise, like sine.',
  cook(_, p, ctx) {
    const w = WAVES[p.wavetype] ?? WAVES.sine, per = p.period || 1e-6;
    return makeClip(p, names(p.channel), (_k, f) => p.offset + p.amp * w((f - 1) / ctx.fps / per + p.phase));
  },
});

chop({
  type: 'noise', label: 'Noise', category: 'Generators', inputs: 0,
  parms: [
    P.string('channel', 'Channel Names', 'chan0'), P.int('seed', 'Seed', 0), P.float('period', 'Period', 1, { help: 'Seconds between noise features' }),
    P.float('amp', 'Amplitude', 1), P.float('offset', 'Offset', 0), P.int('octaves', 'Octaves', 2), P.float('roughness', 'Roughness', 0.5), ...RANGE,
  ],
  help: 'Smooth fractal noise per channel (each channel and seed gives a different curve). Period is the feature size in seconds; Octaves add finer detail scaled by Roughness.',
  cook(_, p, ctx) {
    const per = p.period || 1e-6;
    return makeClip(p, names(p.channel), (k, f) => {
      let v = 0, a = 1, s = 1;
      for (let o = 0; o < Math.max(1, p.octaves); o++, a *= p.roughness, s *= 2) v += a * noise3(((f - 1) / ctx.fps / per) * s, p.seed * 13.7 + k * 7.31, 0.5 + o * 3.1);
      return p.offset + p.amp * v;
    });
  },
});

chop({
  type: 'constant', label: 'Constant', category: 'Generators', inputs: 0,
  parms: [P.string('values', 'Channels', 'chan0=1', { help: 'name=value pairs, e.g. "tx=1 ty=2"' }), ...RANGE],
  help: 'Constant channels from name=value pairs such as "tx=1 ty=2 tz=0", held over the frame range.',
  cook(_, p) {
    const pairs = names(p.values).map((s: string) => {
      const [n, v] = s.split('=');
      if (!n || v === undefined || !Number.isFinite(Number(v))) throw new Error(`Bad channel "${s}": use name=value`);
      return [n, Number(v)] as const;
    });
    return makeClip(p, pairs.map((x) => x[0]), (k) => pairs[k][1]);
  },
});

chop({
  type: 'fetch', label: 'Fetch Channels', category: 'Generators', icon: 'fetch', inputs: 0, noCache: true,
  parms: [P.path('node', 'Node', '', { help: 'Node to read, e.g. /obj/geo1' }), P.string('parms', 'Parameters', 'tx ty tz', { help: 'Parameter or channel names (tx, sizey …)' }), ...RANGE],
  help: 'Samples parameters of another node over the frame range (evaluating their keyframes and expressions at every sample), one channel per parameter.',
  cook(_, p, ctx) {
    if (!p.node) throw new Error('Set the Node to fetch from');
    const target = ctx.scene.node(p.node, ctx.node);
    if (!target) throw new Error(`No node "${p.node}"`);
    return makeClip(p, names(p.parms), (_k, f, name) => ctx.scene.ch(ctx.node, `${target.path()}/${name}`, f, 1));
  },
});

const SRT = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz', 'sx', 'sy', 'sz'];
/** Matrix → [t, r (degrees, the Rx Ry Rz order of composeSRT), s]; angles are unwrapped to stay near `prev`. */
function decompose(m: Matrix4, prev: number[] | null): number[] {
  const t = new Vector3(), q = new Quaternion(), s = new Vector3();
  m.decompose(t, q, s);
  const e = new Euler().setFromQuaternion(q, 'ZYX');
  const r = [e.x, e.y, e.z].map((v, k) => {
    const d = (v * 180) / Math.PI;
    return prev ? d + 360 * Math.round((prev[3 + k] - d) / 360) : d;
  });
  return [t.x, t.y, t.z, ...r, s.x, s.y, s.z];
}

chop({
  type: 'object', label: 'Object', category: 'Generators', inputs: 0, noCache: true,
  parms: [
    P.path('targetpath', 'Target Object', '/obj/geo1'), P.path('refpath', 'Reference Object', '', { help: 'Optional: the target is measured relative to this object' }),
    P.menu('compute', 'Compute', ['srt', 'position'], { menuLabels: ['Translate, Rotate and Scale', 'Position Only'] }), ...RANGE,
  ],
  help: "Samples an object's world transform (parents included) at every frame of the range as channels tx ty tz rx ry rz sx sy sz; rotations are in degrees (Rx Ry Rz order) and unwrapped so they stay continuous. With a Reference Object the transform is relative to it.",
  cook(_, p, ctx) {
    const obj = ctx.scene.node(p.targetpath, ctx.node), ref = p.refpath ? ctx.scene.node(p.refpath, ctx.node) : null;
    if (obj?.context !== 'obj') throw new Error(`No object at "${p.targetpath}"`);
    if (p.refpath && ref?.context !== 'obj') throw new Error(`No object at "${p.refpath}"`);
    const byFrame = new Map<number, number[]>();
    let prev: number[] | null = null;
    // makeClip walks the frames in order for the first channel, so the unwrapping sees them in order too
    return makeClip(p, p.compute === 'position' ? SRT.slice(0, 3) : SRT, (k, f) => {
      let v = byFrame.get(f);
      if (!v) {
        const m = ctx.scene.worldTransform(obj, f);
        if (ref) m.premultiply(ctx.scene.worldTransform(ref, f).invert());
        byFrame.set(f, (v = prev = decompose(m, prev)));
      }
      return v[k];
    });
  },
});

// ------------------------------------------------------------------------------- audio

/** Decoded PCM audio: one Float32Array per channel, values in -1..1. */
export type Audio = { rate: number; channels: Float32Array[] };

/** Reads a RIFF WAVE file: integer PCM (8, 16, 24, 32 bit) or float (32, 64 bit). */
export function decodeWAV(b: Uint8Array): Audio {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
  let fmt = 0, nch = 0, rate = 0, bits = 0, data: [number, number] | null = null;
  for (let o = 12; o + 8 <= b.length;) {
    const id = tag(o), size = dv.getUint32(o + 4, true), body = o + 8;
    if (id === 'fmt ') {
      [fmt, nch, rate, bits] = [dv.getUint16(body, true), dv.getUint16(body + 2, true), dv.getUint32(body + 4, true), dv.getUint16(body + 14, true)];
      if (fmt === 0xfffe && size >= 26) fmt = dv.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE: the sub-format GUID starts with the real code
    } else if (id === 'data') data = [body, Math.min(size, b.length - body)];
    o = body + size + (size & 1);
  }
  if (!data || !nch || !rate) throw new Error('WAV file has no fmt or data chunk');
  const read = fmt === 3 ? (bits === 64 ? (o: number) => dv.getFloat64(o, true) : bits === 32 ? (o: number) => dv.getFloat32(o, true) : null)
    : fmt !== 1 ? null
    : bits === 8 ? (o: number) => (b[o] - 128) / 128
    : bits === 16 ? (o: number) => dv.getInt16(o, true) / 32768
    : bits === 24 ? (o: number) => (((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) << 8) >> 8) / 8388608
    : bits === 32 ? (o: number) => dv.getInt32(o, true) / 2147483648 : null;
  if (!read) throw new Error(`Unsupported WAV encoding (format ${fmt}, ${bits} bit): use PCM or float`);
  const bps = bits / 8, n = Math.floor(data[1] / (bps * nch)), channels = Array.from({ length: nch }, () => new Float32Array(n));
  for (let i = 0, o = data[0]; i < n; i++) for (let k = 0; k < nch; k++, o += bps) channels[k][i] = read(o);
  return { rate, channels };
}

/** 16-bit PCM WAV file bytes. */
export function encodeWAV(channels: Float32Array[], rate: number): Uint8Array {
  const nch = channels.length, n = channels[0]?.length ?? 0, size = n * nch * 2, b = new Uint8Array(44 + size), dv = new DataView(b.buffer);
  const str = (o: number, s: string) => { for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'), dv.setUint32(4, 36 + size, true), str(8, 'WAVE'), str(12, 'fmt '), dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true), dv.setUint16(22, nch, true), dv.setUint32(24, rate, true), dv.setUint32(28, rate * nch * 2, true);
  dv.setUint16(32, nch * 2, true), dv.setUint16(34, 16, true), str(36, 'data'), dv.setUint32(40, size, true);
  for (let i = 0, o = 44; i < n; i++) for (let k = 0; k < nch; k++, o += 2) dv.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(channels[k][i] * 32767))), true);
  return b;
}

/** Bytes → data URL (what file parms store for binary files). */
export function dataURL(b: Uint8Array, type: string): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(s)}`;
}

/** Set by the UI: called when something finished in the background (browser audio decoding) so views recook. */
export const chopHooks: { refresh?: () => void } = {};

/** Non-WAV audio goes through the browser's decoder (async); the node shows a warning until it is done. */
function decodeInBrowser(ctx: CookContext, url: string, bytes: Uint8Array): Clip {
  const AC = (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (!AC) throw new Error('Only WAV files can be decoded here; other formats need the browser');
  const node = ctx.node;
  if (node.state?.pending !== url) {
    node.state = { pending: url };
    // decodeAudioData resamples to the context rate; 48 kHz keeps common files at (or near) their own rate
    new AC(1, 1, 48000).decodeAudioData(bytes.slice().buffer)
      .then((buf) => (node.state = { url, audio: { rate: buf.sampleRate, channels: Array.from({ length: buf.numberOfChannels }, (_, k) => buf.getChannelData(k)) } }))
      .catch((e: unknown) => (node.state = { url, error: `Could not decode the audio file: ${e instanceof Error ? e.message : e}` }))
      .finally(() => { node.sig = undefined; chopHooks.refresh?.(); });
  }
  ctx.warn('Decoding audio…');
  return { start: 1, end: 1, rate: 1, channels: {} };
}

chop({
  type: 'audiofilein', label: 'Audio File In', category: 'Audio', icon: 'audio', inputs: 0,
  parms: [
    P.file('file', 'Audio File', '', { help: 'Stored in the scene. WAV is decoded here; MP3, OGG and others by the browser' }),
    P.float('start', 'Start Frame', 1, { help: 'Frame where the sound begins' }), P.float('gain', 'Gain', 1), P.toggle('mono', 'Mix to Mono', false),
  ],
  help: "Reads an audio file stored in the scene as one channel per audio channel (chan0, chan1 …) at the file's sample rate, so Samples per Frame = sample rate / FPS. WAV files (PCM or float) are decoded directly; MP3, OGG and other formats go through the browser's audio decoder (a warning shows while it works). Feed it to Spectrum, Envelope or Beat Detect to drive animation.",
  cook(_, p, ctx) {
    if (!p.file) throw new Error('Load an audio file (WAV, MP3, OGG …)');
    const st = ctx.node.state;
    if (st?.url === p.file && st.error) throw new Error(st.error);
    let audio: Audio | undefined = st?.url === p.file ? st.audio : undefined;
    if (!audio) {
      const bytes = fileBytes(p.file);
      if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF') return decodeInBrowser(ctx, p.file, bytes);
      ctx.node.state = { url: p.file, audio: (audio = decodeWAV(bytes)) };
    }
    let chans = audio.channels;
    if (!chans[0]?.length) throw new Error('The audio file has no samples');
    if (p.mono && chans.length > 1) {
      const m = new Float32Array(chans[0].length);
      for (const a of chans) for (let i = 0; i < m.length; i++) m[i] += a[i] / chans.length;
      chans = [m];
    }
    const rate = audio.rate / ctx.fps;
    return { start: p.start, end: p.start + (chans[0].length - 1) / rate, rate, channels: Object.fromEntries(chans.map((a, k) => [`chan${k}`, p.gain === 1 ? a : a.map((v) => v * p.gain)])) };
  },
});

/** FFT magnitudes |X[k]| for k = 0 … n/2 of a real signal whose length n is a power of two. */
export function fftMag(x: ArrayLike<number>): Float32Array {
  const n = x.length, re = Float64Array.from(x), im = new Float64Array(n);
  if (!n || n & (n - 1)) throw new Error('FFT size must be a power of two');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      for (let a = k; a < n; a += len) {
        const b = a + half, tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
        (re[b] = re[a] - tr), (im[b] = im[a] - ti), (re[a] += tr), (im[a] += ti);
      }
    }
  }
  return Float32Array.from({ length: n / 2 + 1 }, (_, k) => Math.hypot(re[k], im[k]));
}

/** Average of several channels (stereo → mono). */
const mixDown = (list: Float32Array[]): Float32Array => (list.length === 1 ? list[0] : list[0].map((_, i) => list.reduce((s, a) => s + a[i], 0) / list.length));

chop({
  type: 'spectrum', label: 'Spectrum', category: 'Audio', icon: 'spectrum', ...one,
  parms: [
    P.menu('mode', 'Output', ['bands', 'spectrum'], { menuLabels: ['Band Levels over Time', 'Spectrum at Current Frame'] }),
    P.menu('window', 'FFT Size', ['256', '512', '1024', '2048', '4096', '8192'], { default: '2048', help: 'Samples per analysis window (more = finer frequencies, blurrier timing)' }),
    P.int('bands', 'Bands', 8, { min: 1, max: 64, hideWhen: (p) => p.mode !== 'bands' }),
    P.float('minfreq', 'Low Frequency', 40, { help: 'Hz', hideWhen: (p) => p.mode !== 'bands' }),
    P.float('maxfreq', 'High Frequency', 8000, { help: 'Hz (capped at half the sample rate)', hideWhen: (p) => p.mode !== 'bands' }),
  ],
  timeDependent: (p) => p.mode === 'spectrum',
  help: 'Frequency analysis (FFT with a Hann window; all input channels are mixed). Band Levels over Time outputs one channel per band (band0 = lowest), one sample per frame: the peak amplitude in that band of the audio around the frame, with bands spaced evenly in pitch from Low to High Frequency; a sine of amplitude A reads about A. Spectrum at Current Frame outputs the magnitude of every FFT bin (channel mag) around the current frame; its sample positions are frequencies in Hz.',
  cook([c]: Clip[], p, ctx) {
    const list = Object.values(c.channels);
    if (!list.length) return { ...c, channels: {} };
    const n = +p.window, sr = c.rate * ctx.fps, mono = mixDown(list), win = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
    const norm = 2 / win.reduce((s, v) => s + v, 0), buf = new Float64Array(n);
    const mags = (center: number) => {
      for (let i = 0, j0 = Math.round(center) - n / 2; i < n; i++) buf[i] = j0 + i >= 0 && j0 + i < mono.length ? mono[j0 + i] * win[i] : 0;
      return fftMag(buf).map((v) => v * norm);
    };
    if (p.mode === 'spectrum') return { start: 0, end: sr / 2, rate: n / sr, channels: { mag: mags((ctx.frame - c.start) * c.rate) } };
    const nb = Math.max(1, p.bands), lo = Math.max(1, p.minfreq), hi = Math.max(lo * 1.01, Math.min(p.maxfreq, sr / 2));
    const edge = (b: number) => (lo * (hi / lo) ** (b / nb) * n) / sr; // band edge as a fractional FFT bin
    const f0 = Math.ceil(c.start), frames = Math.max(1, Math.floor(c.end) - f0 + 1), out = Array.from({ length: nb }, () => new Float32Array(frames));
    for (let f = 0; f < frames; f++) {
      const m = mags((f0 + f - c.start) * c.rate);
      for (let b = 0; b < nb; b++) {
        let v = 0;
        for (let k = Math.max(1, Math.floor(edge(b))); k <= Math.min(n / 2, Math.ceil(edge(b + 1))); k++) v = Math.max(v, m[k]);
        out[b][f] = v;
      }
    }
    return { start: f0, end: f0 + frames - 1, rate: 1, channels: Object.fromEntries(out.map((a, b) => [`band${b}`, a])) };
  },
});

chop({
  type: 'beat', label: 'Beat Detect', category: 'Audio', icon: 'audio', ...one,
  parms: [
    P.float('sensitivity', 'Sensitivity', 1.5, { help: 'An onset needs an energy jump this many times the local average jump' }),
    P.float('window', 'Average Window', 1, { help: 'Seconds of context for the local average' }),
    P.float('mingap', 'Minimum Gap', 0.15, { help: 'Seconds between onsets' }), P.float('decay', 'Pulse Decay', 0.15, { help: 'Seconds for the onset pulse to fall to 37%' }),
  ],
  help: 'Finds onsets (beats) in audio. It measures the energy (RMS) of each frame, looks for frames where the energy rises by more than Sensitivity × the average rise in the surrounding window, and outputs three channels, one sample per frame: onset (jumps to 1 at each onset, then decays), energy, and bpm (the tempo from the median gap between onsets, 0 with fewer than two onsets).',
  cook([c]: Clip[], p, ctx) {
    const list = Object.values(c.channels), len = samples(c), f0 = Math.ceil(c.start), n = Math.max(1, Math.floor(c.end) - f0 + 1);
    const energy = new Float32Array(n), flux = new Float64Array(n), onset = new Float32Array(n), pre = new Float64Array(n + 1), hits: number[] = [];
    for (let f = 0; f < n; f++) {
      const a = Math.max(0, Math.ceil((f0 + f - 0.5 - c.start) * c.rate)), b = Math.min(len - 1, Math.max(a, Math.ceil((f0 + f + 0.5 - c.start) * c.rate) - 1));
      let s = 0;
      for (const ch of list) for (let i = a; i <= b; i++) s += ch[i] * ch[i];
      energy[f] = Math.sqrt(s / Math.max(1, (b - a + 1) * list.length));
      if (f) flux[f] = Math.max(0, energy[f] - energy[f - 1]);
      pre[f + 1] = pre[f] + flux[f];
    }
    const W = Math.max(1, Math.round((p.window * ctx.fps) / 2)), fall = Math.exp(-1 / Math.max(1e-3, p.decay * ctx.fps));
    for (let f = 0; f < n; f++) {
      const lo = Math.max(0, f - W), hi = Math.min(n, f + W + 1), mean = (pre[hi] - pre[lo]) / (hi - lo);
      const peak = flux[f] > p.sensitivity * mean + 1e-6 && flux[f] >= (flux[f - 1] ?? 0) && flux[f] >= (flux[f + 1] ?? 0);
      if (peak && (!hits.length || f - hits[hits.length - 1] >= p.mingap * ctx.fps)) hits.push(f);
      onset[f] = hits[hits.length - 1] === f ? 1 : f ? onset[f - 1] * fall : 0;
    }
    const gaps = hits.slice(1).map((h, i) => h - hits[i]).sort((x, y) => x - y), med = gaps[gaps.length >> 1];
    return { start: f0, end: f0 + n - 1, rate: 1, channels: { onset, energy, bpm: new Float32Array(n).fill(med ? (60 * ctx.fps) / med : 0) } };
  },
});

// ------------------------------------------------------------------------------- filters

/** Maps every channel of `c` sample by sample (same range). */
function mapClip(c: Clip, f: (a: Float32Array, name: string) => Float32Array): Clip {
  return { ...c, channels: Object.fromEntries(Object.entries(c.channels).map(([n, a]) => [n, f(a, n)])) };
}

const COMBINE: Record<string, (a: number, b: number) => number> = {
  add: (a, b) => a + b, sub: (a, b) => a - b, mult: (a, b) => a * b, max: Math.max, min: Math.min,
};
chop({
  type: 'math', label: 'Math', category: 'Filters', inputs: Infinity, minInputs: 1,
  parms: [
    P.menu('combine', 'Combine Channels', [...Object.keys(COMBINE), 'avg'], { menuLabels: ['Add', 'Subtract', 'Multiply', 'Maximum', 'Minimum', 'Average'] }),
    P.float('preadd', 'Pre-Add', 0), P.float('mult', 'Multiply', 1), P.float('postadd', 'Post-Add', 0),
  ],
  help: 'Combines channels with the same name across all inputs (add, subtract, multiply, max, min, average), after adding Pre-Add to every value; the result is multiplied and Post-Add is added. The first input sets the range and channel names.',
  cook(inputs: Clip[], p) {
    const [first, ...rest] = inputs, op = COMBINE[p.combine] ?? COMBINE.add;
    return mapClip(first, (a, name) => a.map((v, i) => {
      const f = first.start + i / first.rate;
      let acc = v + p.preadd;
      for (const c of rest) if (c.channels[name]) acc = (p.combine === 'avg' ? COMBINE.add : op)(acc, sampleClip(c, name, f) + p.preadd);
      if (p.combine === 'avg') acc /= 1 + rest.filter((c) => c.channels[name]).length;
      return acc * p.mult + p.postadd;
    }));
  },
});

chop({
  type: 'filter', label: 'Filter', category: 'Filters', ...one,
  parms: [P.float('width', 'Filter Width', 0.5, { help: 'Seconds' }), P.int('passes', 'Number of Passes', 1)],
  help: 'Smooths channels with a moving-average (box) filter of the given width in seconds; more passes approach a Gaussian. The ends hold their values.',
  cook([c]: Clip[], p, ctx: CookContext) {
    const r = Math.round((p.width * ctx.fps * c.rate) / 2);
    if (r < 1) return c;
    return mapClip(c, (a) => {
      for (let pass = 0; pass < Math.max(1, p.passes); pass++) {
        const out = new Float32Array(a.length), n = a.length;
        for (let i = 0; i < n; i++) {
          let s = 0;
          for (let j = -r; j <= r; j++) s += a[Math.min(n - 1, Math.max(0, i + j))];
          out[i] = s / (2 * r + 1);
        }
        a = out;
      }
      return a;
    });
  },
});

chop({
  type: 'shift', label: 'Shift', category: 'Filters', ...one,
  parms: [P.float('shift', 'Shift', 0, { help: 'Frames; positive values delay the motion' })],
  help: 'Moves the channels in time by the given number of frames without changing their values (a time offset).',
  cook: ([c]: Clip[], p) => ({ ...c, start: c.start + p.shift, end: c.end + p.shift }),
});

chop({
  type: 'lag', label: 'Lag', category: 'Filters', ...one,
  parms: [P.float('lag1', 'Lag Up', 0.2, { help: 'Seconds; time constant while the input rises' }), P.float('lag2', 'Lag Down', 0.2, { help: 'Seconds; time constant while the input falls' })],
  help: 'First-order lag: the output follows the input exponentially, so a step reaches 63% of its height after one time constant. Rising values use Lag Up and falling values Lag Down, e.g. a fast attack and slow release for audio levels.',
  cook([c]: Clip[], p, ctx) {
    const dt = dtOf(c, ctx.fps), k = (s: number) => (s > 0 ? 1 - Math.exp(-dt / s) : 1), up = k(p.lag1), down = k(p.lag2);
    return mapClip(c, (a) => {
      const o = new Float32Array(a.length);
      for (let i = 0, y = a[0]; i < a.length; i++) o[i] = y += (a[i] - y) * (a[i] > y ? up : down);
      return o;
    });
  },
});

/** Damped spring: x'' = (k (input - x) - d x') / m, or with `force` the input is a force on a spring anchored at 0. */
function springFollow(a: Float32Array, dt: number, k: number, d: number, m: number, force = false): Float32Array {
  const o = new Float32Array(a.length), n = Math.max(1, Math.ceil(dt * Math.max(500, 4 * Math.sqrt(Math.abs(k) / m)))), h = dt / n;
  let x = force ? 0 : a[0], v = 0;
  for (let i = 0; i < a.length; i++) {
    for (let s = 0; s < n; s++) {
      v += (h * ((force ? a[i] - k * x : k * (a[i] - x)) - d * v)) / m;
      x += h * v;
    }
    o[i] = x;
  }
  return o;
}

chop({
  type: 'spring', label: 'Spring', category: 'Filters', icon: 'spring', ...one,
  parms: [
    P.float('springk', 'Spring Constant', 100), P.float('mass', 'Mass', 1, { min: 0.001 }), P.float('dampingk', 'Damping Constant', 2),
    P.menu('input', 'Input Effect', ['position', 'force'], { menuLabels: ['Input is Position', 'Input is Force'] }),
  ],
  help: 'Simulates a mass on a damped spring per channel (x" = (k·(input − x) − d·x′) / m). As position, the input pulls the mass, so steps overshoot and wobble before settling; as force, the input pushes a mass held at 0. Low damping rings longer.',
  cook: ([c]: Clip[], p, ctx) => mapClip(c, (a) => springFollow(a, dtOf(c, ctx.fps), p.springk, p.dampingk, Math.max(1e-3, p.mass), p.input === 'force')),
});

chop({
  type: 'jiggle', label: 'Jiggle', category: 'Filters', icon: 'spring', ...one,
  parms: [
    P.float('freq', 'Frequency', 2, { help: 'Wobbles per second' }), P.float('damping', 'Damping Ratio', 0.15, { help: '0 = wobbles forever, 1 = no overshoot' }),
    P.float('amount', 'Jiggle Amount', 1, { help: '0 = the input unchanged' }),
  ],
  help: 'Secondary motion: each channel lags behind and overshoots its input like a jelly on a spring, wobbling at Frequency and settling according to the Damping Ratio. Jiggle Amount blends between the input (0) and the full jiggle (1).',
  cook([c]: Clip[], p, ctx) {
    const w = 2 * Math.PI * Math.max(1e-3, p.freq);
    return mapClip(c, (a) => {
      const s = springFollow(a, dtOf(c, ctx.fps), w * w, 2 * Math.max(0, p.damping) * w, 1);
      return a.map((v, i) => v + (s[i] - v) * p.amount);
    });
  },
});

chop({
  type: 'trigger', label: 'Trigger', category: 'Filters', ...one,
  parms: [
    P.float('threshold', 'Trigger Threshold', 0.5), P.float('release', 'Release Threshold', 0.5),
    P.float('attack', 'Attack Length', 0.05, { help: 'Seconds' }), P.float('decay', 'Decay Length', 0.2, { help: 'Seconds' }),
    P.float('sustain', 'Sustain Level', 0.6, { help: 'Fraction of the peak' }), P.float('releaselen', 'Release Length', 0.3, { help: 'Seconds' }),
    P.float('peak', 'Peak', 1),
  ],
  help: 'Turns each rise of the input above the Trigger Threshold into an attack-decay-sustain-release envelope: it ramps to Peak over the attack, falls to Sustain Level × Peak over the decay, holds while the input stays above the Release Threshold, then ramps to 0 over the release.',
  cook([c]: Clip[], p, ctx) {
    const dt = dtOf(c, ctx.fps);
    return mapClip(c, (a) => {
      const o = new Float32Array(a.length);
      let stage = 0, t = 0, from = 0, y = 0, prev = -Infinity; // stage 0 off, 1 attack, 2 decay, 3 sustain, 4 release
      const u = (len: number) => (len > 0 ? Math.min(1, t / len) : 1);
      for (let i = 0; i < a.length; i++, t += dt) {
        if (a[i] >= p.threshold && prev < p.threshold && (stage === 0 || stage === 4)) (stage = 1), (t = 0), (from = y);
        else if (stage >= 1 && stage <= 3 && a[i] < p.release) (stage = 4), (t = 0), (from = y);
        prev = a[i];
        if (stage === 1) {
          y = from + (p.peak - from) * u(p.attack);
          if (t >= p.attack) (stage = 2), (t = 0);
        } else if (stage === 2) {
          y = p.peak + (p.sustain - 1) * p.peak * u(p.decay);
          if (t >= p.decay) (stage = 3), (t = 0);
        } else if (stage === 3) y = p.sustain * p.peak;
        else if (stage === 4) {
          y = from * (1 - u(p.releaselen));
          if (t >= p.releaselen) (stage = 0), (y = 0);
        }
        o[i] = y;
      }
      return o;
    });
  },
});

/** Largest |a[j]| for j within r samples of each i (monotonic deque, O(n)). */
function slidingMax(a: Float32Array, r: number): Float32Array {
  const n = a.length, o = new Float32Array(n), q = new Int32Array(n);
  let h = 0, t = 0;
  for (let j = 0; j - r < n; j++) {
    if (j < n) {
      const v = Math.abs(a[j]);
      while (t > h && Math.abs(a[q[t - 1]]) <= v) t--;
      q[t++] = j;
    }
    const i = j - r;
    if (i < 0) continue;
    while (q[h] < i - r) h++;
    o[i] = Math.abs(a[q[h]]);
  }
  return o;
}

chop({
  type: 'envelope', label: 'Envelope', category: 'Audio', ...one,
  parms: [P.float('width', 'Window Width', 0.1, { help: 'Seconds' })],
  help: 'Outputs, for every sample, the largest absolute value of the channel within the window around it: the amplitude envelope of audio (or of any oscillating motion).',
  cook: ([c]: Clip[], p, ctx) => mapClip(c, (a) => slidingMax(a, Math.max(0, Math.round((p.width * ctx.fps * c.rate) / 2)))),
});

chop({
  type: 'count', label: 'Count', category: 'Filters', ...one,
  parms: [P.float('threshold', 'Threshold', 0.5), P.float('step', 'Step', 1), P.float('offset', 'Start Value', 0), P.int('limit', 'Wrap After', 0, { help: '0 = keep counting; N = count 0 … N-1 and wrap' })],
  help: 'Counts how often each channel rises above the Threshold: the output starts at Start Value and goes up by Step at every crossing (optionally wrapping after a number of counts).',
  cook: ([c]: Clip[], p) => mapClip(c, (a) => {
    const o = new Float32Array(a.length);
    for (let i = 0, n = 0; i < a.length; i++) {
      if (i && a[i] >= p.threshold && a[i - 1] < p.threshold) n = p.limit > 0 ? (n + 1) % p.limit : n + 1;
      o[i] = p.offset + n * p.step;
    }
    return o;
  }),
});

chop({
  type: 'lookup', label: 'Lookup', category: 'Filters', inputs: 2, minInputs: 2, inputLabels: ['Index', 'Lookup Table'],
  parms: [P.vec2('indexrange', 'Index Range', [0, 1], { help: 'Index values that map to the first and last frame of the table' })],
  help: "Uses every channel of the first input as an index into the lookup table (second input): index values in Index Range map across the table's frames. A one-channel table serves every channel; otherwise channel N reads table channel N.",
  cook([c, table]: Clip[], p) {
    const tn = Object.keys(table.channels), cn = Object.keys(c.channels), [lo, hi] = p.indexrange, span = table.end - table.start;
    if (!tn.length) throw new Error('The lookup table has no channels');
    return mapClip(c, (a, name) => {
      const k = cn.indexOf(name), t = tn[tn.length > 1 && k < tn.length ? k : 0];
      return a.map((v) => sampleClip(table, t, table.start + ((v - lo) / (hi - lo || 1)) * span));
    });
  },
});

chop({
  type: 'expression', label: 'Expression', category: 'Filters', inputs: 1, inputLabels: ['Channels'],
  parms: [
    P.code('expr', 'Expression', '$V', { help: '$V value, $C channel index, $I sample index, $F frame, $T seconds, $NC channel count, @name another channel at this sample, ch("path") a parameter' }),
    P.string('channel', 'Channel Names', 'chan0', { folder: F, help: 'Without an input: the channels to create over the range below' }), ...RANGE,
  ],
  help: 'Computes every sample of every channel with an expression: $V is the input value, $C the channel index, $I the sample index, $F and $T the frame and time (seconds) of the sample, $NC the number of channels; @name reads channel name of the input at the same sample and ch("…") reads a parameter at that frame. Example: $V * 2 + sin($T * 6). Without an input it generates the Channel Names over its range ($V = 0).',
  cook([c]: (Clip | null)[], p, ctx) {
    const src = c ?? makeClip(p, names(p.channel), () => 0), list = Object.keys(src.channels);
    const js = String(p.expr).replace(/@([A-Za-z_]\w*)/g, (_, n) => `$CH(${JSON.stringify(n)})`);
    const v: Record<string, any> = { $V: 0, $C: 0, $I: 0, $F: 0, $T: 0, $NC: list.length, $FPS: ctx.fps };
    v.$CH = (n: string) => {
      if (!src.channels[n]) throw new Error(`No channel "${n}"`);
      return src.channels[n][v.$I];
    };
    const fns = { ch: (path: string) => ctx.scene.ch(ctx.node, path, v.$F, 1) };
    // shortcut: one expression call per sample (about a second per million samples); compile a whole-channel loop if audio-rate expressions get slow.
    return mapClip(src, (a, name) => {
      const o = new Float32Array(a.length);
      v.$C = list.indexOf(name);
      for (let i = 0; i < a.length; i++) {
        (v.$V = a[i]), (v.$I = i), (v.$F = src.start + i / src.rate), (v.$T = (v.$F - 1) / ctx.fps);
        const r = Number(evalExpr(js, v, fns));
        if (!Number.isFinite(r)) throw new Error(`"${p.expr}" did not give a number (channel ${name}, sample ${i})`);
        o[i] = r;
      }
      return o;
    });
  },
});

chop({
  type: 'resample', label: 'Resample', category: 'Filters', ...one,
  parms: [P.float('rate', 'Samples per Frame', 1, { help: 'E.g. 1 turns audio into one value per frame' })],
  help: 'Changes the sample rate over the same frame range. Lowering the rate averages the input samples that fall into each new sample (so audio is not aliased; take its Envelope first to keep the loudness); raising it interpolates linearly.',
  cook([c]: Clip[], p) {
    const rate = Math.max(1e-3, p.rate), n = Math.floor((c.end - c.start) * rate + 1e-6) + 1, len = samples(c), hw = (0.5 * c.rate) / rate;
    return {
      start: c.start, end: c.start + (n - 1) / rate, rate,
      channels: Object.fromEntries(Object.entries(c.channels).map(([name, a]) => {
        const o = new Float32Array(n);
        if (rate >= c.rate) for (let i = 0; i < n; i++) o[i] = sampleClip(c, name, c.start + i / rate);
        else {
          const pre = new Float64Array(len + 1);
          for (let i = 0; i < len; i++) pre[i + 1] = pre[i] + a[i];
          for (let i = 0; i < n; i++) {
            const x = (i * c.rate) / rate, lo = Math.min(len - 1, Math.max(0, Math.ceil(x - hw - 1e-9))), hi = Math.min(len - 1, Math.max(lo, Math.floor(x + hw + 1e-9)));
            o[i] = (pre[hi + 1] - pre[lo]) / (hi - lo + 1);
          }
        }
        return [name, o];
      })),
    };
  },
});

/** The samples of `c` between two frames (rate unchanged). */
function trimClip(c: Clip, start: number, end: number): Clip {
  const i0 = Math.max(0, Math.ceil((start - c.start) * c.rate - 1e-6)), i1 = Math.min(samples(c) - 1, Math.floor((end - c.start) * c.rate + 1e-6));
  if (i1 < i0) throw new Error(`The channels (frames ${+c.start.toFixed(3)} to ${+c.end.toFixed(3)}) do not overlap ${start} to ${end}`);
  return { start: c.start + i0 / c.rate, end: c.start + i1 / c.rate, rate: c.rate, channels: Object.fromEntries(Object.entries(c.channels).map(([n, a]) => [n, a.slice(i0, i1 + 1)])) };
}

chop({
  type: 'trim', label: 'Trim', category: 'Filters', ...one,
  parms: [P.float('start', 'Start Frame', 1), P.float('end', 'End Frame', 48)],
  help: 'Cuts the channels down to the frames from Start to End; the sample rate stays the same.',
  cook: ([c]: Clip[], p) => trimClip(c, p.start, p.end),
});

const EXTEND = ['hold', 'cycle', 'mirror', 'slope'], EXTEND_LABELS = ['Hold', 'Cycle', 'Mirror', 'Slope'];
chop({
  type: 'extend', label: 'Extend / Cycle', category: 'Filters', ...one,
  parms: [
    P.menu('left', 'Before Range', EXTEND, { menuLabels: EXTEND_LABELS }), P.menu('right', 'After Range', EXTEND, { default: 'cycle', menuLabels: EXTEND_LABELS }),
    P.float('start', 'Start Frame', '$FSTART'), P.float('end', 'End Frame', '$FEND'),
  ],
  help: "Re-samples the channels over Start to End, extending them where the input has no samples: Hold keeps the end value, Cycle repeats the clip, Mirror plays it back and forth, Slope continues the end's slope. Use it to loop a short clip (an audio loop, a walk cycle) over the whole shot.",
  cook([c]: Clip[], p) {
    const len = samples(c), n = Math.max(1, Math.round((p.end - p.start) * c.rate) + 1), swing = Math.max(1, 2 * (len - 1));
    const mod = (x: number, m: number) => ((x % m) + m) % m;
    return {
      start: p.start, end: p.start + (n - 1) / c.rate, rate: c.rate,
      channels: Object.fromEntries(Object.entries(c.channels).map(([name, a]) => [name, Float32Array.from({ length: n }, (_, i) => {
        const x = (p.start + i / c.rate - c.start) * c.rate, mode = x < 0 ? p.left : x > len - 1 ? p.right : 'hold';
        if (mode === 'slope' && len > 1) return x < 0 ? a[0] + x * (a[1] - a[0]) : a[len - 1] + (x - len + 1) * (a[len - 1] - a[len - 2]);
        const m = mod(x, swing), y = mode === 'cycle' ? mod(x, len) : mode === 'mirror' ? (m <= len - 1 ? m : swing - m) : x;
        return sampleClip(c, name, c.start + y / c.rate);
      })])),
    };
  },
});

chop({
  type: 'blend', label: 'Blend', category: 'Filters', icon: 'merge', inputs: Infinity, minInputs: 2,
  parms: [P.float('weight', 'Blend', 0.5, { help: '0 = first input, 1 = second, 2 = third …; may be animated' })],
  help: "Crossfades between its inputs: Blend 0 gives the first input, 1 the second, 1.5 halfway between the second and third. The blend value may be animated; it is evaluated at every frame of the clip. The first input sets the range and channel names; an input without a channel uses the first input's.",
  cook(inputs: Clip[], p, ctx) {
    const [first] = inputs, last = inputs.length - 1, perFrame = new Map<number, number>();
    const at = (f: number) => perFrame.get(f) ?? perFrame.set(f, ctx.parm('weight', f)).get(f)!;
    const wAt = (f: number) => (ctx.node.timeDep ? at(Math.floor(f)) + (at(Math.floor(f) + 1) - at(Math.floor(f))) * (f - Math.floor(f)) : p.weight);
    return mapClip(first, (a, name) => a.map((v, i) => {
      const f = first.start + i / first.rate, w = Math.min(last, Math.max(0, wAt(f))), i0 = Math.floor(w), t = w - i0;
      const val = (c: Clip) => (c.channels[name] ? sampleClip(c, name, f) : v);
      return t ? val(inputs[i0]) * (1 - t) + val(inputs[Math.min(last, i0 + 1)]) * t : val(inputs[i0]);
    }));
  },
});

chop({
  type: 'transform', label: 'Transform', category: 'Filters', icon: 'xform', ...one,
  parms: [
    P.vec3('t', 'Translate', [0, 0, 0]), P.vec3('r', 'Rotate', [0, 0, 0]), P.vec3('s', 'Scale', [1, 1, 1]),
    P.menu('order', 'Apply', ['post', 'pre'], { menuLabels: ['After the Input (parent space)', 'Before the Input (local space)'] }),
    P.menu('output', 'Rotation Output', ['euler', 'quaternion'], { menuLabels: ['Euler Angles (rx ry rz)', 'Quaternion (qx qy qz qw)'] }),
  ],
  help: 'Treats the tx ty tz / rx ry rz / sx sy sz channels as one transform per sample (missing ones count as 0, or 1 for scale), combines it with the transform in the parameters and writes the result back as channels, optionally converting the rotation to quaternion channels qx qy qz qw. Other channels pass through.',
  cook([c]: Clip[], p) {
    const M = composeSRT(p.t, p.r, p.s), n = samples(c), quat = p.output === 'quaternion';
    const outNames = quat ? ['tx', 'ty', 'tz', 'qx', 'qy', 'qz', 'qw', 'sx', 'sy', 'sz'] : SRT, out = outNames.map(() => new Float32Array(n));
    const t = new Vector3(), q = new Quaternion(), s = new Vector3();
    let prev: number[] | null = null;
    for (let i = 0; i < n; i++) {
      const v = SRT.map((k, j) => c.channels[k]?.[i] ?? (j >= 6 ? 1 : 0)), m = composeSRT(v.slice(0, 3), v.slice(3, 6), v.slice(6));
      const r = p.order === 'post' ? M.clone().multiply(m) : m.multiply(M);
      const vals = quat ? (r.decompose(t, q, s), [t.x, t.y, t.z, q.x, q.y, q.z, q.w, s.x, s.y, s.z]) : (prev = decompose(r, prev));
      vals.forEach((x, k) => (out[k][i] = x));
    }
    const rest = Object.entries(c.channels).filter(([k]) => !SRT.includes(k));
    return { ...c, channels: { ...Object.fromEntries(rest), ...Object.fromEntries(outNames.map((k, j) => [k, out[j]])) } };
  },
});

chop({
  type: 'merge', label: 'Merge', category: 'Utility', icon: 'merge', inputs: Infinity, minInputs: 1, parms: [],
  help: 'Combines the channels of all inputs into one clip that covers all their frame ranges, at the sample rate of the first input. A channel whose name is already taken gets the input number appended (tx → tx2).',
  cook(inputs: Clip[]) {
    const rate = inputs[0].rate, start = Math.min(...inputs.map((c) => c.start)), end = Math.max(...inputs.map((c) => c.end));
    const n = Math.max(1, Math.round((end - start) * rate) + 1), out: Record<string, Float32Array> = {};
    inputs.forEach((c, k) => {
      for (const [name, a] of Object.entries(c.channels))
        out[name in out ? name + (k + 1) : name] = c.rate === rate && c.start === start && a.length === n ? a : Float32Array.from({ length: n }, (_, i) => sampleClip(c, name, start + i / rate));
    });
    return { start, end: start + (n - 1) / rate, rate, channels: out };
  },
});

// ------------------------------------------------------------------------------- utility

const fromB64 = (s: string) => new Float32Array(Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0)).buffer);
const toB64 = (a: Float32Array) => dataURL(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), '').slice('data:;base64,'.length);

chop({
  type: 'stash', label: 'Stash / Record', category: 'Utility', ...one, minInputs: 0,
  parms: [
    P.button('stash', 'Stash Input'), P.button('clear', 'Clear Stash'),
    P.float('start', 'Start Frame', '$FSTART', { help: 'Range to bake' }), P.float('end', 'End Frame', '$FEND'),
    P.code('data', 'Stashed Channels', '', { hideWhen: () => true }),
  ],
  help: 'Bakes (records) its input over Start to End into the node when you press Stash Input. From then on it outputs the stashed channels, which are saved with the scene and stay fixed while the input changes: a frozen copy of slow inputs (Fetch, Object, audio analysis). Clear Stash goes back to passing the input through.',
  cook([c]: (Clip | null)[], p, ctx) {
    if (!p.data) {
      if (!c) throw new Error('Nothing stashed: connect channels and press Stash Input');
      ctx.warn('Nothing stashed yet: passing the input through');
      return c;
    }
    if (ctx.node.state?.data !== p.data) {
      const j = JSON.parse(p.data), channels: Record<string, Float32Array> = {};
      for (const [n, s] of Object.entries(j.channels as Record<string, string>)) channels[n] = fromB64(s);
      ctx.node.state = { data: p.data, clip: { start: j.start, end: j.start + ((Object.values(channels)[0]?.length ?? 1) - 1) / j.rate, rate: j.rate, channels } };
    }
    return ctx.node.state.clip;
  },
  buttons: {
    stash(node, scene) {
      const conn = node.inputConn(0);
      if (!conn) throw new Error('Connect the channels to stash');
      const c = scene.cook(conn.node, scene.frame, conn.out) as Clip | null;
      if (!c?.channels) throw new Error(`${conn.node.name} has no channels${conn.node.error ? ': ' + conn.node.error : ''}`);
      const t = trimClip(c, scene.parm(node, 'start'), scene.parm(node, 'end'));
      scene.setParm(node, 'data', JSON.stringify({ start: t.start, rate: t.rate, channels: Object.fromEntries(Object.entries(t.channels).map(([n, a]) => [n, toB64(a)])) }));
    },
    clear: (node, scene) => scene.setParm(node, 'data', ''),
  },
});

chop({
  type: 'null', label: 'Null', category: 'Utility', icon: 'null', ...one, parms: [],
  help: 'Passes its input through; a stable name to reference from chop() expressions.',
  cook: ([c]) => c,
});
chop({
  type: 'output', label: 'Output', category: 'Utility', icon: 'output', ...one, parms: [P.int('outputidx', 'Output Index', 0)],
  help: 'Marks the output of a CHOP network.',
  cook: ([c]) => c,
});

// ------------------------------------------------------------------------------- expressions and export

/** Cooks the CHOP at `path` and samples a channel at `frame`. The channel may be the last path element; default is the first channel. */
export function chopValue(scene: Scene, from: Node | undefined, path: string, chan: string | undefined, frame: number): number {
  let node = scene.node(path, from);
  if (!node || node.context !== 'chop') {
    const i = path.lastIndexOf('/');
    node = i > 0 ? scene.node(path.slice(0, i), from) : null;
    chan = path.slice(i + 1);
  }
  if (!node || node.context !== 'chop') throw new Error(`chop(): no CHOP node in "${path}"`);
  const c = scene.cook(node, frame) as Clip | null;
  if (!c) throw new Error(`chop(): ${node.path()} failed to cook${node.error ? ': ' + node.error : ''}`);
  return sampleClip(c, chan ?? Object.keys(c.channels)[0], frame);
}

exprExtensions.chop = (scene, node, frame) => (path: string, chan?: string) => chopValue(scene, node, String(path), chan, frame);

/** Target parm components for a name: "t" → t[0..2], "ty" → t[1], "scale" → scale (component -1 = scalar parm). */
function targetComps(n: Node, name: string): [ParmDef, number][] {
  const d = n.parmDef(name);
  if (d) return channelNames(d).map((_, k, all): [ParmDef, number] => [d, all.length > 1 ? k : -1]);
  for (const pd of n.allParms()) {
    const all = channelNames(pd), k = all.indexOf(name);
    if (k >= 0) return [[pd, all.length > 1 ? k : -1]];
  }
  return [];
}
const rawComp = (n: Node, d: ParmDef, comp: number): ParmValue => {
  const raw = n.parms[d.name] ?? d.default;
  return comp < 0 || !Array.isArray(raw) ? raw : raw[comp];
};
function setComp(n: Node, d: ParmDef, comp: number, v: ParmValue): void {
  if (comp < 0) return void (n.parms[d.name] = v);
  const raw = n.parms[d.name] ?? d.default, arr = Array.isArray(raw) ? [...raw] : channelNames(d).map(() => raw as number | string);
  arr[comp] = v as number | string;
  n.parms[d.name] = arr;
}

/** Export bookkeeping kept in scene.extras.chopexport: what was replaced, to put back later. */
type Exported = { target: string; parm: string; comp: number; expr: string; orig: ParmValue; keys?: Key[] };

chop({
  type: 'export', label: 'Export', category: 'Utility', icon: 'export', color: '#c77d2e', ...one,
  parms: [
    P.toggle('export', 'Export', true, { help: 'Turn off to give the target parameters their own values back' }),
    P.path('node', 'Node', '', { help: 'Node whose parameters the channels drive, e.g. /obj/geo1/transform1' }),
    P.string('parms', 'Parameters', 'tx ty tz', { help: 'Parameter or channel names, in order: scale, ty, t (= tx ty tz) …' }),
    P.string('channels', 'Channels', '', { help: 'Channel for each parameter, in order (empty = all channels in order); the last one repeats' }),
  ],
  help: "Houdini's CHOP export: this node's channels drive parameters of another node. While Export is on, every target parameter holds a chop(\"…\") expression that reads the matching channel, so the target animates, renders and is saved with the scene like any expression. Turning Export off, deleting this node or changing the targets puts back the values and keyframes the parameters had before.",
  cook([c]: Clip[], p, ctx) {
    const target = p.node ? ctx.scene.node(p.node, ctx.node) : null;
    if (!p.node) ctx.warn('Set the Node to export to');
    else if (!target) ctx.warn(`No node "${p.node}"`);
    else for (const t of names(p.parms)) if (!targetComps(target, t).length) ctx.warn(`${target.path()} has no numeric parameter "${t}"`);
    return c;
  },
});

/**
 * Applies the Export CHOPs: while a node's Export toggle is on, each target parameter component holds a
 * chop("<export node>/<channel>") expression. Replaced values and keyframes are kept in scene.extras.chopexport and put
 * back when the export goes away. The UI calls this after every edit; returns true when it changed the scene.
 */
// shortcut: the written chop("…") text is HScript-style even on nodes set to another expression language; translate it when such nodes need exports.
export function syncExports(scene: Scene): boolean {
  const reg = (scene.extras.chopexport ?? {}) as Record<string, Exported>, want = new Map<string, Exported>();
  for (const n of scene.walk()) {
    if (n.type !== 'chop/export' || n.flags.bypass) continue;
    let p: Record<string, any>;
    try {
      p = scene.evalParms(n);
    } catch {
      continue; // a broken expression on the export node: its cook shows the error
    }
    const target = p.export && p.node ? scene.node(p.node, n) : null;
    if (!target) continue;
    const chans = names(p.channels).length ? names(p.channels) : Object.keys((scene.cook(n) as Clip | null)?.channels ?? {});
    names(p.parms).flatMap((t) => targetComps(target, t)).forEach(([d, comp], i) => {
      const chan = chans[Math.min(i, chans.length - 1)];
      if (chan && !target.lockedParms?.includes(d.name))
        want.set(`${target.id}:${d.name}:${comp}`, { target: target.id, parm: d.name, comp, expr: `chop(${JSON.stringify(`${n.path()}/${chan}`)})`, orig: 0 });
    });
  }
  let changed = false;
  for (const [k, e] of Object.entries(reg)) {
    if (want.get(k)?.expr === e.expr) continue;
    const t = scene.nodesById.get(e.target), d = t?.parmDef(e.parm);
    if (t && d && rawComp(t, d, e.comp) === e.expr) { // a value typed over the export since then stays
      setComp(t, d, e.comp, e.orig);
      if (e.keys) t.channels[channelNames(d)[Math.max(0, e.comp)]] = e.keys;
    }
    delete reg[k];
    changed = true;
  }
  for (const [k, w] of want) {
    const t = scene.nodesById.get(w.target)!, d = t.parmDef(w.parm)!, chan = channelNames(d)[Math.max(0, w.comp)];
    if (reg[k] && rawComp(t, d, w.comp) === w.expr) continue;
    if (!reg[k]) {
      w.orig = structuredClone(rawComp(t, d, w.comp));
      if (t.channels[chan]?.length) w.keys = t.channels[chan];
      reg[k] = w;
    }
    delete t.channels[chan]; // keyframes would win over the expression
    setComp(t, d, w.comp, w.expr);
    changed = true;
  }
  if (Object.keys(reg).length) scene.extras.chopexport = reg;
  else delete scene.extras.chopexport;
  if (changed) scene.touch();
  return changed;
}

// ------------------------------------------------------------------------------- example

/** 4 seconds of a 120 BPM loop: a pitch-dropping kick on the beat, a noise hi-hat between beats, a quiet chord. */
function demoLoop(rate = 8000, secs = 4): Float32Array {
  const a = new Float32Array(rate * secs), r = rng(7);
  for (let i = 0; i < a.length; i++) {
    const t = i / rate, kt = t % 0.5, ht = (t + 0.25) % 0.5;
    const kick = Math.sin(2 * Math.PI * (55 * kt + 3 * (1 - Math.exp(-20 * kt)))) * Math.exp(-9 * kt);
    const hat = (r() * 2 - 1) * Math.exp(-60 * ht) * 0.3;
    const chord = 0.06 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 277.18 * t) + Math.sin(2 * Math.PI * 329.63 * t));
    a[i] = 0.7 * kick + hat + chord;
  }
  return a;
}

examples['Audio driven'] = (s) => {
  buildObject(s, 'audio', {
    sphere1: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.6, 0.6, 0.6], rows: 24, cols: 48 } },
    xform1: { type: 'xform', x: 0, y: 70, inputs: ['sphere1'] },
    color1: { type: 'color', x: 0, y: 140, parms: { color: [1, 0.45, 0.15] }, inputs: ['xform1'] },
  });
  const ch = s.mgr('ch');
  let up: Node | null = null;
  for (const [i, [type, name, parms]] of ([
    ['audiofilein', 'drum_loop', { file: dataURL(encodeWAV([demoLoop()], 8000), 'audio/wav') }],
    ['spectrum', 'spectrum1', { window: '512', bands: 4, minfreq: 40, maxfreq: 4000 }], // short window: kicks are short
    ['lag', 'lag1', { lag1: 0.02, lag2: 0.12 }],
    ['extend', 'loop', { left: 'cycle', right: 'cycle' }],
    ['math', 'to_scale', { mult: 2.5, postadd: 0.8 }],
    ['export', 'export_scale', { node: '/obj/audio/xform1', parms: 'scale', channels: 'band0' }],
  ] as [string, string, Record<string, ParmValue>][]).entries()) {
    const n: Node = ch.add(type, { name, x: 0, y: i * 70, parms });
    if (up) ch.connect(up, n, 0);
    up = n;
  }
  ch.setDisplay(up!);
  syncExports(s);
};
