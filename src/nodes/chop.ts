// CHOP pack (/ch, "Motion FX"): nodes produce sampled channel clips; chop("path/chan") reads them from parameter expressions.
import { noise3 } from '../core/expr.ts';
import { defineNode, exprExtensions, P, type CookContext, type Node, type NodeDef, type Scene } from '../core/scene.ts';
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
  type: 'null', label: 'Null', category: 'Utility', icon: 'null', ...one, parms: [],
  help: 'Passes its input through; a stable name to reference from chop() expressions.',
  cook: ([c]) => c,
});
chop({
  type: 'output', label: 'Output', category: 'Utility', icon: 'output', ...one, parms: [P.int('outputidx', 'Output Index', 0)],
  help: 'Marks the output of a CHOP network.',
  cook: ([c]) => c,
});

// ------------------------------------------------------------------------------- expressions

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
