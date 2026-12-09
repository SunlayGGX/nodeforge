// COP pack (/img, Copernicus-style). Images are linear, premultiplied RGBA floats; row 0 is the top row.
import { noise3, rand } from '../core/expr.ts';
import { defineNode, evalRamp, P, type NodeDef, type ParmDef } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';

export type Image = { width: number; height: number; data: Float32Array };

export const newImage = (width: number, height: number): Image => ({ width, height, data: new Float32Array(width * height * 4) });

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const frac = (v: number) => v - Math.floor(v);

/** Bilinear sample at pixel coords (pixel centers on integers) into out[o..o+3]. Outside: clamp to edge, or transparent with `zero`. */
export function sample(img: Image, x: number, y: number, out: Float32Array, o: number, zero = false): void {
  const { width: w, height: h, data } = img;
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
  for (let j = 0; j < 2; j++)
    for (let i = 0; i < 2; i++) {
      const wt = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
      if (!wt) continue;
      let px = x0 + i, py = y0 + j;
      if (px < 0 || py < 0 || px >= w || py >= h) {
        if (zero) continue;
        px = clamp(px, 0, w - 1);
        py = clamp(py, 0, h - 1);
      }
      const k = (py * w + px) * 4;
      for (let c = 0; c < 4; c++) out[o + c] += data[k + c] * wt;
    }
}

/** Bilinear resize (returns `img` itself when the size already matches). */
export function resample(img: Image, w: number, h: number): Image {
  if (img.width === w && img.height === h) return img;
  // shortcut: plain bilinear, aliases when shrinking a lot; add a box prefilter if that matters
  const out = newImage(w, h), sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sample(img, (x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5, out.data, (y * w + x) * 4);
  return out;
}

const isImage = (v: unknown): v is Image => !!v && (v as Image).data instanceof Float32Array;

// ------------------------------------------------------------------------------- helpers

const RES = P.vec2('res', 'Resolution', [512, 512], { step: 1, help: 'Output size in pixels' });
const resOf = (p: Record<string, any>): [number, number] => [clamp(Math.round(p.res[0]) || 1, 1, 8192), clamp(Math.round(p.res[1]) || 1, 1, 8192)];

/** Fills a new image by calling f(u, v, out, o, w, h) per pixel; u,v in 0..1 with v pointing up. */
function generate(p: Record<string, any>, f: (u: number, v: number, out: Float32Array, o: number, w: number, h: number) => void): Image {
  const [w, h] = resOf(p);
  const img = newImage(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f((x + 0.5) / w, 1 - (y + 0.5) / h, img.data, (y * w + x) * 4, w, h);
  return img;
}

/** Per-pixel filter: f(src, k, dst) reads src[k..k+3] and writes dst[k..k+3]. */
function mapPixels(src: Image, f: (s: Float32Array, k: number, d: Float32Array) => void): Image {
  const out = newImage(src.width, src.height);
  for (let k = 0; k < src.data.length; k += 4) f(src.data, k, out.data);
  return out;
}

function cop(d: Omit<NodeDef, 'context'>): void {
  defineNode({ icon: 'cop', ...d, context: 'cop' });
}
const one = (label = 'Image'): Pick<NodeDef, 'inputs' | 'minInputs' | 'inputLabels'> => ({ inputs: 1, minInputs: 1, inputLabels: [label] });

registerIcon('ramp', '<rect x="4" y="6" width="16" height="12"/><path d="M8 6v12M12 6v12M16 6v12" stroke-opacity=".5"/>', '#ff8fd0');
registerIcon('noise', '<rect x="4" y="4" width="16" height="16"/><path d="M7 9h2M13 7h3M8 14h4M15 13h2M10 17h4"/>', '#ff8fd0');
registerIcon('blur', '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="6" stroke-opacity=".5"/><circle cx="12" cy="12" r="9" stroke-opacity=".25"/>', '#ff8fd0');
registerIcon('invert', '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="#ff8fd0"/>', '#ff8fd0');
registerIcon('flow', '<path d="M4 8c4-4 8 4 12 0s4 0 4 0M4 14c4-4 8 4 12 0M4 19c3-3 6 2 9 0"/>', '#ff9d6b');

// ------------------------------------------------------------------------------- generators

cop({
  type: 'constant', label: 'Constant', category: 'Generators', inputs: 0,
  parms: [RES, P.color('color', 'Color', [0.5, 0.5, 0.5]), P.float('alpha', 'Alpha', 1)],
  help: 'Fills an image of the given resolution with one color. The color is premultiplied by Alpha, so a half-transparent red is (0.5, 0, 0, 0.5).',
  cook(_, p) {
    const [r, g, b] = p.color, a = p.alpha;
    return generate(p, (_u, _v, d, o) => { d[o] = r * a; d[o + 1] = g * a; d[o + 2] = b * a; d[o + 3] = a; });
  },
});

cop({
  type: 'ramp', label: 'Ramp', category: 'Generators', inputs: 0, icon: 'ramp',
  parms: [
    RES, P.menu('type', 'Ramp Type', ['linear', 'radial'], { menuLabels: ['Linear', 'Radial'] }),
    P.float('angle', 'Angle', 0, { hideWhen: (p) => p.type !== 'linear', help: 'Direction in degrees; 0 runs left to right' }),
    P.vec2('center', 'Center', [0.5, 0.5], { hideWhen: (p) => p.type !== 'radial' }),
    P.float('radius', 'Radius', 0.5, { hideWhen: (p) => p.type !== 'radial' }),
    P.ramp('ramp', 'Ramp', true),
  ],
  help: 'A color gradient from the Ramp parameter, either linear (along Angle, left to right by default) or radial (distance from Center divided by Radius, in image-height units).',
  cook(_, p) {
    const N = 1024, lut = Array.from({ length: N + 1 }, (_, i) => { const v = evalRamp(p.ramp, i / N); return typeof v === 'number' ? [v, v, v] : v; });
    const ca = Math.cos((p.angle * Math.PI) / 180), sa = Math.sin((p.angle * Math.PI) / 180);
    return generate(p, (u, v, d, o, w, h) => {
      const t = p.type === 'radial' ? Math.hypot((u - p.center[0]) * (w / h), v - p.center[1]) / (p.radius || 1e-6) : (u - 0.5) * ca + (v - 0.5) * sa + 0.5;
      const c = lut[Math.round(clamp(t, 0, 1) * N)];
      d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 1;
    });
  },
});

/** Worley F1 distance (2D cells; feature points wobble with z for animation). */
function worley(x: number, y: number, z: number, seed: number): number {
  const cx = Math.floor(x), cy = Math.floor(y);
  let best = 9;
  for (let j = -1; j <= 1; j++)
    for (let i = -1; i <= 1; i++) {
      const gx = cx + i, gy = cy + j, h = gx * 157.31 + gy * 311.7 + seed * 71.3;
      const fx = gx + 0.5 + 0.45 * Math.sin(z + 6.2832 * rand(h)), fy = gy + 0.5 + 0.45 * Math.sin(z + 6.2832 * rand(h + 19.19));
      best = Math.min(best, Math.hypot(x - fx, y - fy));
    }
  return best;
}

cop({
  type: 'noise', label: 'Noise', category: 'Generators', inputs: 0, icon: 'noise',
  parms: [
    RES, P.menu('type', 'Noise Type', ['perlin', 'fbm', 'worley'], { menuLabels: ['Perlin', 'Fractal (fBm)', 'Worley (cellular)'] }),
    P.float('freq', 'Frequency', 6, { help: 'Features across the image height' }),
    P.vec3('offset', 'Offset', [0, 0, 0], { help: 'Z moves through the noise; set it to $T to animate' }),
    P.int('octaves', 'Octaves', 4, { hideWhen: (p) => p.type !== 'fbm' }),
    P.float('roughness', 'Roughness', 0.5, { hideWhen: (p) => p.type !== 'fbm' }),
    P.float('amp', 'Amplitude', 1), P.int('seed', 'Seed', 0),
  ],
  help: 'Grey noise pattern: Perlin, fractal Perlin (fBm) or cellular Worley distance. Perlin and fBm are centered on 0.5. Animate it by putting an expression such as $T in the Z offset.',
  cook(_, p) {
    const [ox, oy, oz] = p.offset, z0 = oz + p.seed * 17.17;
    return generate(p, (u, v, d, o, w, h) => {
      const x = u * p.freq * (w / h) + ox, y = v * p.freq + oy;
      let n: number;
      if (p.type === 'worley') n = worley(x, y, oz, p.seed) * p.amp;
      else {
        let sum = 0, a = 1, f = 1;
        for (let k = 0; k < (p.type === 'fbm' ? Math.max(1, p.octaves) : 1); k++, a *= p.roughness, f *= 2) sum += a * noise3(x * f, y * f, z0 + k * 3.7);
        n = 0.5 + 0.5 * sum * p.amp;
      }
      d[o] = d[o + 1] = d[o + 2] = n; d[o + 3] = 1;
    });
  },
});

cop({
  type: 'shape', label: 'Shape', category: 'Generators', inputs: 0, icon: 'circle',
  parms: [
    RES, P.menu('shape', 'Shape', ['circle', 'rectangle', 'star'], { menuLabels: ['Circle', 'Rectangle', 'Star'] }),
    P.vec2('center', 'Center', [0.5, 0.5]), P.vec2('size', 'Size', [0.5, 0.5], { help: 'In image-height units' }), P.float('rotate', 'Rotate', 0),
    P.int('points', 'Star Points', 5, { hideWhen: (p) => p.shape !== 'star' }), P.float('inner', 'Inner Radius', 0.45, { hideWhen: (p) => p.shape !== 'star' }),
    P.float('softness', 'Soft Edge', 0.01), P.color('color', 'Color', [1, 1, 1]),
  ],
  help: 'Draws an anti-aliased circle (ellipse), rectangle or star with a soft edge on a transparent background. Center is in 0..1 image coordinates, Size in image-height units.',
  cook(_, p) {
    const [r, g, b] = p.color, hx = Math.max(1e-6, p.size[0] / 2), hy = Math.max(1e-6, p.size[1] / 2), m = Math.min(hx, hy);
    const ca = Math.cos((p.rotate * Math.PI) / 180), sa = Math.sin((p.rotate * Math.PI) / 180), n = Math.max(2, p.points);
    return generate(p, (u, v, d, o, w, h) => {
      const X = (u - p.center[0]) * (w / h), Y = v - p.center[1];
      const rx = ca * X + sa * Y, ry = -sa * X + ca * Y;
      let dist: number;
      if (p.shape === 'rectangle') dist = Math.max(Math.abs(rx) - hx, Math.abs(ry) - hy);
      else if (p.shape === 'circle') dist = (Math.hypot(rx / hx, ry / hy) - 1) * m;
      else {
        const a = frac(((Math.atan2(ry / hy, rx / hx) - Math.PI / 2) / (2 * Math.PI)) * n);
        dist = (Math.hypot(rx / hx, ry / hy) - (p.inner + (1 - p.inner) * Math.abs(2 * a - 1))) * m;
      }
      const cov = clamp(0.5 - dist / Math.max(p.softness, 1 / h), 0, 1);
      d[o] = r * cov; d[o + 1] = g * cov; d[o + 2] = b * cov; d[o + 3] = cov;
    });
  },
});

/** File COP decoding is supplied by the browser UI (compview.ts); under Node there is none. */
export const imageHooks: { decode: ((dataUrl: string) => Promise<Image>) | null; onLoad: (() => void) | null } = { decode: null, onLoad: null };
const decoded = new Map<string, Image | Error | 'pending'>();
const PENDING = newImage(1, 1);

cop({
  type: 'file', label: 'File', category: 'Generators', inputs: 0, icon: 'file', noCache: true,
  parms: [P.file('file', 'Image File', '', { help: 'PNG/JPEG/WebP loaded with the Load button (stored in the scene)' })],
  help: 'Loads an image embedded in the scene (Load button). It is decoded in the browser and converted from sRGB to linear premultiplied color; until decoding finishes the node outputs a 1x1 transparent image.',
  cook(_, p, ctx) {
    if (!p.file) throw new Error('No image loaded: use the Load button');
    const hit = decoded.get(p.file);
    if (hit instanceof Error) throw hit;
    if (hit && hit !== 'pending') return hit;
    if (!imageHooks.decode) throw new Error('Image decoding needs the browser');
    if (!hit) {
      decoded.set(p.file, 'pending');
      imageHooks.decode(p.file)
        .then((img) => decoded.set(p.file, img), (e) => decoded.set(p.file, new Error(`Could not decode image: ${e?.message ?? e}`)))
        .finally(() => imageHooks.onLoad?.());
    }
    ctx.warn('Decoding image…');
    return PENDING;
  },
});

// ------------------------------------------------------------------------------- filters

function gaussian1D(src: Float32Array, w: number, h: number, k: Float32Array, horiz: boolean): Float32Array {
  const out = new Float32Array(src.length), r = (k.length - 1) / 2;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
      for (let i = -r; i <= r; i++) {
        const s = (horiz ? y * w + clamp(x + i, 0, w - 1) : clamp(y + i, 0, h - 1) * w + x) * 4, wt = k[i + r];
        a0 += src[s] * wt; a1 += src[s + 1] * wt; a2 += src[s + 2] * wt; a3 += src[s + 3] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = a0; out[o + 1] = a1; out[o + 2] = a2; out[o + 3] = a3;
    }
  return out;
}

cop({
  type: 'blur', label: 'Blur', category: 'Filters', icon: 'blur', ...one(),
  parms: [P.float('size', 'Size', 4, { help: 'Blur radius in pixels (3 sigma)' }), P.toggle('horizontal', 'Horizontal', true), P.toggle('vertical', 'Vertical', true)],
  help: 'Gaussian blur, run as two separable passes. Size is the kernel radius in pixels (sigma = Size / 3); pixels past the edge repeat the border.',
  cook([src], p) {
    const r = Math.ceil(p.size);
    if (r < 1) return src;
    // shortcut: direct convolution, O(radius) per pixel; switch to repeated box blurs if large radii get slow
    const sigma = p.size / 3, k = new Float32Array(2 * r + 1);
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
    k.forEach((v, i) => (k[i] = v / sum));
    let d = src.data;
    if (p.horizontal) d = gaussian1D(d, src.width, src.height, k, true);
    if (p.vertical) d = gaussian1D(d, src.width, src.height, k, false);
    return { width: src.width, height: src.height, data: d === src.data ? d.slice() : d };
  },
});

cop({
  type: 'transform', label: 'Transform', category: 'Transform', icon: 'xform', ...one(),
  parms: [P.vec2('t', 'Translate', [0, 0], { help: 'Pixels, +Y up' }), P.float('r', 'Rotate', 0, { help: 'Degrees, counter-clockwise' }), P.vec2('s', 'Scale', [1, 1]), P.vec2('pivot', 'Pivot', [0, 0], { help: 'Pixels from the image center' })],
  help: 'Moves, rotates and scales the image around the pivot (image center by default) with bilinear sampling. Areas uncovered by the transform become transparent.',
  cook([src], p) {
    const { width: w, height: h } = src, out = newImage(w, h);
    const cx = w / 2 + p.pivot[0], cy = h / 2 - p.pivot[1];
    const c = Math.cos((p.r * Math.PI) / 180), s = Math.sin((p.r * Math.PI) / 180), sx = p.s[0] || 1e-9, sy = p.s[1] || 1e-9;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const X = x + 0.5 - cx - p.t[0], Y = cy - (y + 0.5) - p.t[1]; // inverse map in y-up pixel space
        const u = (c * X + s * Y) / sx, v = (-s * X + c * Y) / sy;
        sample(src, u + cx - 0.5, cy - v - 0.5, out.data, (y * w + x) * 4, true);
      }
    return out;
  },
});

const BLEND = ['over', 'add', 'multiply', 'screen', 'difference', 'max', 'min'];
const blendFns: Record<string, (a: number, b: number, aa: number) => number> = {
  over: (a, b, aa) => a + b * (1 - aa), add: (a, b) => a + b, multiply: (a, b) => a * b, screen: (a, b) => a + b - a * b,
  difference: (a, b) => Math.abs(a - b), max: (a, b) => Math.max(a, b), min: (a, b) => Math.min(a, b),
};

/** Blends A (foreground) with B (background, resized to A); `mix` fades from B to the result. */
export function blend(A: Image, B: Image | null, op: string, mix: number): Image {
  if (!B) return A;
  const b = resample(B, A.width, A.height).data, f = blendFns[op] ?? blendFns.over;
  const alphaOp = op === 'multiply' || op === 'min' ? f : blendFns.screen; // screen(a, b) is the over-alpha
  return mapPixels(A, (a, k, d) => {
    const aa = a[k + 3];
    for (let c = 0; c < 3; c++) d[k + c] = b[k + c] + (f(a[k + c], b[k + c], aa) - b[k + c]) * mix;
    d[k + 3] = b[k + 3] + (alphaOp(aa, b[k + 3], aa) - b[k + 3]) * mix;
  });
}

const AB = { inputs: 2, minInputs: 1, inputLabels: ['Foreground (A)', 'Background (B)'] };
cop({
  type: 'over', label: 'Over', category: 'Composite', icon: 'merge', ...AB,
  parms: [P.float('mix', 'Mix', 1, { min: 0, max: 1 })],
  help: 'Composites the first input (A) over the second (B) using premultiplied alpha: A + B * (1 - A.alpha). B is resized to the resolution of A.',
  cook: ([a, b], p) => blend(a, b, 'over', p.mix),
});

cop({
  type: 'composite', label: 'Composite', category: 'Composite', icon: 'merge', ...AB,
  parms: [P.menu('op', 'Operation', BLEND, { menuLabels: ['A Over B', 'Add', 'Multiply', 'Screen', 'Difference', 'Maximum', 'Minimum'] }), P.float('mix', 'Mix', 1, { min: 0, max: 1 })],
  help: 'Combines A (first input) with B (second input) per channel: over, add, multiply, screen, difference, max or min. Mix fades between B and the result. B is resized to the resolution of A.',
  cook: ([a, b], p) => blend(a, b, p.op, p.mix),
});

function rgb2hsv(r: number, g: number, b: number): number[] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const h = d <= 0 ? 0 : mx === r ? frac((g - b) / d / 6) : mx === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6;
  return [h, mx > 0 ? d / mx : 0, mx];
}
function hsv2rgb(h: number, s: number, v: number): number[] {
  const f = (n: number) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}

const LV = 'Levels';
cop({
  type: 'colorcorrect', label: 'Color Correct', category: 'Color', icon: 'color', ...one(),
  parms: [
    P.float('hue', 'Hue Shift', 0, { help: 'Degrees' }), P.float('sat', 'Saturation', 1), P.float('val', 'Value', 1),
    P.color('gain', 'Gain', [1, 1, 1]), P.float('gamma', 'Gamma', 1), P.float('contrast', 'Contrast', 1), P.float('pivot', 'Contrast Pivot', 0.18),
    P.float('inblack', 'In Black', 0, { folder: LV }), P.float('inwhite', 'In White', 1, { folder: LV }),
    P.float('outblack', 'Out Black', 0, { folder: LV }), P.float('outwhite', 'Out White', 1, { folder: LV }),
  ],
  help: 'Adjusts un-premultiplied color in this order: input levels, gain, contrast around the pivot, gamma, HSV (hue shift, saturation, value), output levels. Alpha is kept.',
  cook([src], p) {
    const ig = 1 / (p.gamma || 1e-6), iw = p.inwhite - p.inblack || 1e-6;
    return mapPixels(src, (s, k, d) => {
      const a = s[k + 3], inv = a > 0 ? 1 / a : 1;
      let c = [0, 1, 2].map((i) => {
        let v = ((s[k + i] * inv - p.inblack) / iw) * p.gain[i];
        v = (v - p.pivot) * p.contrast + p.pivot;
        return v > 0 ? v ** ig : v;
      });
      if (p.hue || p.sat !== 1 || p.val !== 1) {
        const [h, sa, v] = rgb2hsv(c[0], c[1], c[2]);
        c = hsv2rgb(frac(h + p.hue / 360), Math.max(0, sa * p.sat), v * p.val);
      }
      for (let i = 0; i < 3; i++) d[k + i] = (p.outblack + c[i] * (p.outwhite - p.outblack)) * (a > 0 ? a : 1);
      d[k + 3] = a;
    });
  },
});

cop({
  type: 'mono', label: 'Monochrome', category: 'Color', ...one(),
  parms: [],
  help: 'Converts to grey using Rec.709 luminance weights (0.2126 R + 0.7152 G + 0.0722 B). Alpha is kept.',
  cook: ([src]) => mapPixels(src, (s, k, d) => { d[k] = d[k + 1] = d[k + 2] = 0.2126 * s[k] + 0.7152 * s[k + 1] + 0.0722 * s[k + 2]; d[k + 3] = s[k + 3]; }),
});

cop({
  type: 'invert', label: 'Invert', category: 'Color', icon: 'invert', ...one(),
  parms: [P.toggle('alpha', 'Invert Alpha', false)],
  help: 'Inverts color as alpha - rgb, which is 1 - rgb for opaque pixels and stays valid for premultiplied images. Optionally inverts alpha too.',
  cook: ([src], p) => mapPixels(src, (s, k, d) => {
    for (let c = 0; c < 3; c++) d[k + c] = s[k + 3] - s[k + c];
    d[k + 3] = p.alpha ? 1 - s[k + 3] : s[k + 3];
  }),
});

const SRC = ['r', 'g', 'b', 'a', 'r2', 'g2', 'b2', 'a2', 'zero', 'one'];
const SRC_LABELS = ['Red', 'Green', 'Blue', 'Alpha', 'Red (input 2)', 'Green (input 2)', 'Blue (input 2)', 'Alpha (input 2)', '0', '1'];
const swz = (name: string, label: string, def: string): ParmDef => P.menu(name, label, SRC, { menuLabels: SRC_LABELS, default: def });
cop({
  type: 'channelcopy', label: 'Channel Copy', category: 'Color', inputs: 2, minInputs: 1, inputLabels: ['Image', 'Second image (optional)'],
  parms: [swz('red', 'Red From', 'r'), swz('green', 'Green From', 'g'), swz('blue', 'Blue From', 'b'), swz('alpha', 'Alpha From', 'a')],
  help: 'Rebuilds each output channel from any channel of the first or second input, or a constant 0 or 1 (swizzle). The second input is resized to the first.',
  cook([a, b], p, ctx) {
    const B = b ? resample(b, a.width, a.height).data : null;
    const pick = [p.red, p.green, p.blue, p.alpha].map((s: string) => SRC.indexOf(s));
    if (!B && pick.some((i) => i >= 4 && i < 8)) ctx.warn('Second input is not connected; using 0');
    return mapPixels(a, (s, k, d) => {
      for (let c = 0; c < 4; c++) {
        const i = pick[c];
        d[k + c] = i < 4 ? s[k + i] : i < 8 ? (B ? B[k + i - 4] : 0) : i === 9 ? 1 : 0;
      }
    });
  },
});

cop({
  type: 'edgedetect', label: 'Edge Detect', category: 'Filters', ...one(),
  parms: [P.float('strength', 'Strength', 1)],
  help: 'Sobel edge detection on each color channel: the output is the gradient magnitude times Strength, as an opaque image.',
  cook([src], p) {
    const { width: w, height: h, data } = src, out = newImage(w, h);
    const at = (x: number, y: number, c: number) => data[(clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)) * 4 + c];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) {
          const gx = at(x + 1, y - 1, c) + 2 * at(x + 1, y, c) + at(x + 1, y + 1, c) - at(x - 1, y - 1, c) - 2 * at(x - 1, y, c) - at(x - 1, y + 1, c);
          const gy = at(x - 1, y + 1, c) + 2 * at(x, y + 1, c) + at(x + 1, y + 1, c) - at(x - 1, y - 1, c) - 2 * at(x, y - 1, c) - at(x + 1, y - 1, c);
          out.data[o + c] = Math.hypot(gx, gy) * p.strength;
        }
        out.data[o + 3] = 1;
      }
    return out;
  },
});

// ------------------------------------------------------------------------------- simulation

cop({
  type: 'flowsolver', label: 'Flow Solver', category: 'Simulation', icon: 'flow', ...one('Source'),
  parms: [
    P.int('startframe', 'Start Frame', 1), P.float('speed', 'Velocity Scale', 3, { help: 'Pixels per frame' }),
    P.float('swirl', 'Swirl Frequency', 3), P.float('evolve', 'Evolution Rate', 0.05, { help: 'How fast the velocity field changes per frame' }),
    P.float('inject', 'Source Injection', 0, { min: 0, max: 1, help: 'Blend the source back in every frame' }), P.float('dissipation', 'Dissipation', 0, { min: 0, max: 1 }),
  ],
  timeDependent: () => true,
  help: 'A 2D image solver: advects the source image (semi-Lagrangian) through a divergence-free curl-noise velocity field that evolves over time. It starts from the source at Start Frame and steps forward one frame at a time; editing the scene restarts it.',
  cook([src], p, ctx) {
    const st = ctx.node.state, key = JSON.stringify(p) + ctx.scene.version;
    if (!st || st.key !== key || ctx.frame < st.frame || st.img.width !== src.width || st.img.height !== src.height)
      ctx.node.state = { key, frame: p.startframe, img: src };
    const s = ctx.node.state as { key: string; frame: number; img: Image };
    if (ctx.frame <= p.startframe) return src;
    const { width: w, height: h } = src, G = 32, gh = Math.max(2, Math.round((G * h) / w)), e = 1e-3;
    for (let f = s.frame + 1; f <= ctx.frame; f++) {
      // velocity = 2D curl of a Perlin stream function on a coarse grid, interpolated per pixel
      const vel = new Float32Array((G + 1) * (gh + 1) * 2), z = f * p.evolve;
      for (let j = 0; j <= gh; j++)
        for (let i = 0; i <= G; i++) {
          const x = (i / G) * p.swirl, y = (j / gh) * p.swirl * (h / w), k = (j * (G + 1) + i) * 2;
          vel[k] = (noise3(x, y + e, z) - noise3(x, y - e, z)) / (2 * e);
          vel[k + 1] = -(noise3(x + e, y, z) - noise3(x - e, y, z)) / (2 * e);
        }
      const cur = p.inject > 0 ? ctx.input(0, f) : null, inj = isImage(cur) ? resample(cur, w, h).data : src.data;
      const prev = s.img, out = newImage(w, h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const gx = (x / w) * G, gy = (y / h) * gh, i0 = Math.min(G - 1, Math.floor(gx)), j0 = Math.min(gh - 1, Math.floor(gy)), fx = gx - i0, fy = gy - j0;
          const v = (c: number) => {
            const k0 = (j0 * (G + 1) + i0) * 2 + c, k1 = k0 + (G + 1) * 2;
            return (vel[k0] + (vel[k0 + 2] - vel[k0]) * fx) * (1 - fy) + (vel[k1] + (vel[k1 + 2] - vel[k1]) * fx) * fy;
          };
          const o = (y * w + x) * 4;
          sample(prev, x - v(0) * p.speed, y - v(1) * p.speed, out.data, o);
          for (let c = 0; c < 4; c++) out.data[o + c] = out.data[o + c] * (1 - p.dissipation) * (1 - p.inject) + inj[o + c] * p.inject;
        }
      s.img = out;
      s.frame = f;
    }
    return s.img;
  },
});

// ------------------------------------------------------------------------------- utility

cop({
  type: 'null', label: 'Null', category: 'Utility', icon: 'null', ...one(), parms: [],
  help: 'Passes its input through unchanged; useful as a named reference point.',
  cook: ([src]) => src,
});
cop({
  type: 'output', label: 'Output', category: 'Utility', icon: 'output', ...one(), parms: [P.int('outputidx', 'Output Index', 0)],
  help: 'Marks the output image of a COP network.',
  cook: ([src]) => src,
});
