// COP pack (/img, Copernicus-style). Images are linear, premultiplied RGBA floats; row 0 is the top row.
// Per-pixel nodes go through pixel() (src/cop/pixel.ts): a fused WebGL2 shader in the browser, a JS loop as fallback.
import { noise3 } from '../core/expr.ts';
import { defineNode, evalRamp, P, type NodeDef, type ParmDef, type Ramp } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';
import { decodeFloatURL } from '../cop/decode.ts';
import { gammaPos, hsv2rgb, lutAt, rgb2hsv, worley } from '../cop/fn.ts';
import { blurImage, clamp, frac, isImage, newImage, resample, sampler, WRAP_LABELS, WRAPS, type Image } from '../cop/image.ts';
import { pixel, type PixelOp } from '../cop/pixel.ts';

export { newImage, resample, sample, type Image } from '../cop/image.ts';

// ------------------------------------------------------------------------------- helpers

export const RES = P.vec2('res', 'Resolution', [512, 512], { step: 1, help: 'Output size in pixels' });
export const resOf = (p: Record<string, any>): [number, number] => [clamp(Math.round(p.res[0]) || 1, 1, 8192), clamp(Math.round(p.res[1]) || 1, 1, 8192)];
/** A generator: a per-pixel op with no inputs at the Resolution parm's size. */
export const gen = (p: Record<string, any>, op: PixelOp): Image => pixel([], op, ...resOf(p));

export function cop(d: Omit<NodeDef, 'context'>): void {
  defineNode({ icon: 'cop', ...d, context: 'cop' });
}
export const one = (label = 'Image'): Pick<NodeDef, 'inputs' | 'minInputs' | 'inputLabels'> => ({ inputs: 1, minInputs: 1, inputLabels: [label] });
export const AB = { inputs: 2, minInputs: 1, inputLabels: ['Foreground (A)', 'Background (B)'] };
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Ramp sampled into an (n+1)×1 RGBA lookup table (float ramps fill RGB with the value). */
export function rampLut(r: Ramp, n = 1024): Float32Array {
  const lut = new Float32Array((n + 1) * 4);
  for (let i = 0; i <= n; i++) {
    const v = evalRamp(r, i / n), c = typeof v === 'number' ? [v, v, v] : v;
    lut.set([c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, 1], i * 4);
  }
  return lut;
}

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
    return gen(p, {
      glsl: 'return vec4(color * alpha, alpha);', u: { color: p.color, alpha: a },
      cpu: () => (d, k) => { d[k] = r * a; d[k + 1] = g * a; d[k + 2] = b * a; d[k + 3] = a; },
    });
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
    const lut = rampLut(p.ramp), radial = p.type === 'radial', [w, h] = resOf(p), [cx, cy] = p.center, r = p.radius || 1e-6;
    const ca = Math.cos(rad(p.angle)), sa = Math.sin(rad(p.angle));
    return gen(p, {
      glsl: radial ? 'return lutAt(lut0, length(vec2((uv.x - center.x) * res.x / res.y, uv.y - center.y)) / radius);' : 'return lutAt(lut0, dot(uv - 0.5, dir) + 0.5);',
      u: radial ? { center: p.center, radius: r } : { dir: [ca, sa] }, luts: [lut],
      cpu: () => (d, k, u, v) => {
        const t = radial ? Math.hypot((u - cx) * (w / h), v - cy) / r : (u - 0.5) * ca + (v - 0.5) * sa + 0.5;
        for (let c = 0; c < 4; c++) d[k + c] = lutAt(lut, t, c);
      },
    });
  },
});

cop({
  type: 'noise', label: 'Noise', category: 'Generators', inputs: 0, icon: 'noise',
  parms: [
    RES, P.menu('type', 'Noise Type', ['perlin', 'fbm', 'worley'], { menuLabels: ['Perlin', 'Fractal (fBm)', 'Worley (cellular)'] }),
    P.menu('dim', 'Dimension', ['3d', '2d'], { menuLabels: ['3D Slice', '2D'], help: '3D Slice cuts 3D noise at Z (Offset Z, plus time when animated); 2D is a fixed pattern per seed' }),
    P.float('freq', 'Frequency', 6, { help: 'Features across the image height' }),
    P.vec3('offset', 'Offset', [0, 0, 0], { help: 'X and Y pan the pattern; Z picks the 3D slice' }),
    P.int('octaves', 'Octaves', 4, { hideWhen: (p) => p.type !== 'fbm', min: 1, max: 12 }),
    P.float('roughness', 'Roughness', 0.5, { hideWhen: (p) => p.type !== 'fbm' }),
    P.float('amp', 'Amplitude', 1), P.int('seed', 'Seed', 0),
    P.toggle('animate', 'Animate', false, { hideWhen: (p) => p.dim === '2d', help: 'Moves the slice through the noise over time' }),
    P.float('speed', 'Speed', 1, { hideWhen: (p) => p.dim === '2d' || !p.animate, help: 'Slice units per second' }),
  ],
  timeDependent: (p) => p.animate && p.dim !== '2d',
  help: 'Grey noise pattern: Perlin, fractal Perlin (fBm) or cellular Worley distance. Perlin and fBm are centered on 0.5. In 3D Slice mode the image is a slice of 3D noise at Offset Z; Animate moves the slice with time (Speed units per second), so the pattern evolves rather than slides. Seed picks another pattern.',
  cook(_, p, ctx) {
    const [ox, oy] = p.offset, [w, h] = resOf(p), seed = p.seed;
    const zs = p.dim === '2d' ? 0 : p.offset[2] + (p.animate ? ctx.time * p.speed : 0), z = zs + seed * 17.17;
    const oct = p.type === 'fbm' ? clamp(p.octaves, 1, 16) : 1, rough = p.roughness, amp = p.amp, freq = p.freq;
    const pos = 'vec2 q = vec2(uv.x * freq * res.x / res.y + off.x, uv.y * freq + off.y);\n';
    if (p.type === 'worley')
      return gen(p, {
        glsl: pos + 'float n = worley(q, zs, int(seed)) * amp;\nreturn vec4(n, n, n, 1.0);', u: { freq, off: [ox, oy], zs, seed, amp },
        cpu: () => (d, k, u, v) => { d[k] = d[k + 1] = d[k + 2] = worley(u * freq * (w / h) + ox, v * freq + oy, zs, seed) * amp; d[k + 3] = 1; },
      });
    return gen(p, {
      glsl: pos + `float s = 0.0, a = 1.0, f = 1.0;
for (int k = 0; k < int(oct); k++) { s += a * noise3(vec3(q * f, z + float(k) * 3.7)); a *= rough; f *= 2.0; }
float n = 0.5 + 0.5 * s * amp;
return vec4(n, n, n, 1.0);`,
      u: { freq, off: [ox, oy], z, oct, rough, amp },
      cpu: () => (d, k, u, v) => {
        const x = u * freq * (w / h) + ox, y = v * freq + oy;
        let s = 0;
        for (let i = 0, a = 1, f = 1; i < oct; i++, a *= rough, f *= 2) s += a * noise3(x * f, y * f, z + i * 3.7);
        d[k] = d[k + 1] = d[k + 2] = 0.5 + 0.5 * s * amp;
        d[k + 3] = 1;
      },
    });
  },
});

const SHAPE_GLSL: Record<string, string> = {
  rectangle: 'max(abs(r.x) - hs.x, abs(r.y) - hs.y)',
  circle: '(length(r / hs) - 1.0) * min(hs.x, hs.y)',
  star: '(length(r / hs) - (inner + (1.0 - inner) * abs(2.0 * fract(((r == vec2(0.0) ? 0.0 : atan(r.y / hs.y, r.x / hs.x)) - 1.5707963267948966) / 6.283185307179586 * pts) - 1.0))) * min(hs.x, hs.y)',
};
cop({
  type: 'shape', label: 'Shape', category: 'Generators', inputs: 0, icon: 'circle',
  parms: [
    RES, P.menu('shape', 'Shape', ['circle', 'rectangle', 'star'], { menuLabels: ['Circle', 'Rectangle', 'Star'] }),
    P.vec2('center', 'Center', [0.5, 0.5]), P.vec2('size', 'Size', [0.5, 0.5], { help: 'In image-height units' }), P.float('rotate', 'Rotate', 0),
    P.int('points', 'Star Points', 5, { hideWhen: (p) => p.shape !== 'star' }), P.float('inner', 'Inner Radius', 0.45, { hideWhen: (p) => p.shape !== 'star' }),
    P.float('softness', 'Soft Edge', 0.01), P.color('color', 'Color', [1, 1, 1]),
  ],
  help: 'Draws an anti-aliased circle (ellipse), rectangle or star with a soft edge on a transparent background. Center is in 0..1 image coordinates, Size in image-height units. For exact distance fields use SDF Shape.',
  cook(_, p) {
    const [r, g, b] = p.color, hx = Math.max(1e-6, p.size[0] / 2), hy = Math.max(1e-6, p.size[1] / 2), m = Math.min(hx, hy), [w, h] = resOf(p);
    const ca = Math.cos(rad(p.rotate)), sa = Math.sin(rad(p.rotate)), n = Math.max(2, p.points), soft = Math.max(p.softness, 1 / h), [cx, cy] = p.center;
    return gen(p, {
      glsl: `vec2 X = vec2((uv.x - center.x) * res.x / res.y, uv.y - center.y), r = vec2(cs.x * X.x + cs.y * X.y, -cs.y * X.x + cs.x * X.y);
float cov = clamp(0.5 - ${SHAPE_GLSL[p.shape] ?? SHAPE_GLSL.circle} / soft, 0.0, 1.0);
return vec4(color * cov, cov);`,
      u: { center: p.center, cs: [ca, sa], hs: [hx, hy], inner: p.inner, pts: n, soft, color: p.color },
      cpu: () => (d, k, u, v) => {
        const X = (u - cx) * (w / h), Y = v - cy, rx = ca * X + sa * Y, ry = -sa * X + ca * Y;
        let dist: number;
        if (p.shape === 'rectangle') dist = Math.max(Math.abs(rx) - hx, Math.abs(ry) - hy);
        else if (p.shape === 'star') {
          const a = frac(((Math.atan2(ry / hy, rx / hx) - Math.PI / 2) / (2 * Math.PI)) * n);
          dist = (Math.hypot(rx / hx, ry / hy) - (p.inner + (1 - p.inner) * Math.abs(2 * a - 1))) * m;
        } else dist = (Math.hypot(rx / hx, ry / hy) - 1) * m;
        const cov = clamp(0.5 - dist / soft, 0, 1);
        d[k] = r * cov; d[k + 1] = g * cov; d[k + 2] = b * cov; d[k + 3] = cov;
      },
    });
  },
});

/** Browser-side services, set by src/ui/ext/cop.ts (node packs stay DOM-free). EXR/HDR decode without them. */
export const imageHooks: {
  /** PNG / JPEG / WebP data URL -> linear premultiplied image. */
  decode: ((dataUrl: string) => Promise<Image>) | null;
  onLoad: (() => void) | null;
  /** Downloads an image as an 8-bit sRGB PNG (File Output). */
  savePNG: ((name: string, img: Image) => Promise<void>) | null;
  /** Shows the Composite desktop once an example scene has loaded. */
  showComposite: (() => void) | null;
} = { decode: null, onLoad: null, savePNG: null, showComposite: null };
const decoded = new Map<string, Image | Error | 'pending'>();
const PENDING = newImage(1, 1);

cop({
  type: 'file', label: 'File', category: 'Generators', inputs: 0, icon: 'file', noCache: true,
  parms: [P.file('file', 'Image File', '', { help: 'PNG / JPEG / WebP / OpenEXR / Radiance HDR loaded with the Load button (stored in the scene)' })],
  help: 'Loads an image embedded in the scene (Load button). PNG, JPEG and WebP are decoded by the browser and converted from sRGB to linear premultiplied color; until decoding finishes the node outputs a 1x1 transparent image. OpenEXR and Radiance .hdr files are linear floats and decode right away; EXR alpha is taken as premultiplied.',
  cook(_, p, ctx) {
    if (!p.file) throw new Error('No image loaded: use the Load button');
    let hit = decoded.get(p.file);
    if (!hit) {
      try {
        const img = decodeFloatURL(p.file);
        if (img) decoded.set(p.file, (hit = img));
      } catch (e) {
        decoded.set(p.file, (hit = new Error(`Could not decode image: ${(e as Error).message}`)));
      }
    }
    if (hit instanceof Error) throw hit;
    if (hit && hit !== 'pending') return hit;
    if (!imageHooks.decode) throw new Error('PNG / JPEG decoding needs the browser');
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

cop({
  type: 'blur', label: 'Blur', category: 'Filters', icon: 'blur', ...one(),
  parms: [
    P.menu('type', 'Filter', ['gaussian', 'box'], { menuLabels: ['Gaussian', 'Box'] }),
    P.float('size', 'Size', 4, { help: 'Blur radius in pixels (Gaussian: 3 sigma)' }), P.toggle('horizontal', 'Horizontal', true), P.toggle('vertical', 'Vertical', true),
  ],
  help: 'Gaussian or box blur, run as two separable passes. Size is the kernel radius in pixels (Gaussian sigma = Size / 3); pixels past the edge repeat the border. Both filters keep the total energy of the image.',
  cook: ([src], p) => blurImage(src, p.size, p.type, p.horizontal, p.vertical),
});

cop({
  type: 'transform', label: 'Transform', category: 'Transform', icon: 'xform', ...one(),
  parms: [
    P.vec2('t', 'Translate', [0, 0], { help: 'Pixels, +Y up' }), P.float('r', 'Rotate', 0, { help: 'Degrees, counter-clockwise' }), P.vec2('s', 'Scale', [1, 1]),
    P.vec2('pivot', 'Pivot', [0, 0], { help: 'Pixels from the image center' }),
    P.menu('wrap', 'Outside', WRAPS, { menuLabels: WRAP_LABELS, help: 'What fills areas outside the source image' }),
  ],
  help: 'Moves, rotates and scales the image around the pivot (image center by default) with bilinear filtering. Areas outside the source become transparent, or repeat the edge, tile, or mirror-tile the image (Outside).',
  cook([src], p) {
    const { width: w, height: h } = src, out = newImage(w, h), at = sampler(src, p.wrap);
    const cx = w / 2 + p.pivot[0], cy = h / 2 - p.pivot[1];
    const c = Math.cos(rad(p.r)), s = Math.sin(rad(p.r)), sx = p.s[0] || 1e-9, sy = p.s[1] || 1e-9;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const X = x + 0.5 - cx - p.t[0], Y = cy - (y + 0.5) - p.t[1]; // inverse map in y-up pixel space
        const u = (c * X + s * Y) / sx, v = (-s * X + c * Y) / sy;
        at(u + cx - 0.5, cy - v - 0.5, out.data, (y * w + x) * 4);
      }
    return out;
  },
});

const BLEND = ['over', 'add', 'multiply', 'screen', 'difference', 'max', 'min'];
// [GLSL on vec3 or float a, b (aa = A.a), JS per channel]
const blendFns: Record<string, [string, (a: number, b: number, aa: number) => number]> = {
  over: ['a + b * (1.0 - aa)', (a, b, aa) => a + b * (1 - aa)], add: ['a + b', (a, b) => a + b], multiply: ['a * b', (a, b) => a * b],
  screen: ['a + b - a * b', (a, b) => a + b - a * b], difference: ['abs(a - b)', (a, b) => Math.abs(a - b)], max: ['max(a, b)', (a, b) => Math.max(a, b)], min: ['min(a, b)', (a, b) => Math.min(a, b)],
};

/** Blends A (foreground) with B (background, resized to A); `mix` fades from B to the result. */
export function blend(A: Image, B: Image | null, op: string, mix: number): Image {
  if (!B) return A;
  const [g, f] = blendFns[op] ?? blendFns.over, [ga, fa] = op === 'multiply' || op === 'min' ? [g, f] : blendFns.screen; // screen(a, b) is the over-alpha
  return pixel([A, B], {
    glsl: `float aa = A.a; vec3 c; float o;
{ vec3 a = A.rgb, b = B.rgb; c = b + (${g} - b) * amt; }
{ float a = A.a, b = B.a; o = b + (${ga} - b) * amt; }
return vec4(c, o);`,
    u: { amt: mix },
    cpu: ([a, b]) => (d, k) => {
      const aa = a![k + 3];
      for (let c = 0; c < 3; c++) d[k + c] = b![k + c] + (f(a![k + c], b![k + c], aa) - b![k + c]) * mix;
      d[k + 3] = b![k + 3] + (fa(aa, b![k + 3], aa) - b![k + 3]) * mix;
    },
  }, A.width, A.height);
}

cop({
  type: 'over', label: 'Over', category: 'Composite', icon: 'merge', ...AB,
  parms: [P.float('mix', 'Mix', 1, { min: 0, max: 1 })],
  help: 'Composites the first input (A) over the second (B) using premultiplied alpha: A + B * (1 - A.alpha). B is resized to the resolution of A. See also Under, Inside, Outside and Blend.',
  cook: ([a, b], p) => blend(a, b, 'over', p.mix),
});

cop({
  type: 'composite', label: 'Composite', category: 'Composite', icon: 'merge', ...AB,
  parms: [P.menu('op', 'Operation', BLEND, { menuLabels: ['A Over B', 'Add', 'Multiply', 'Screen', 'Difference', 'Maximum', 'Minimum'] }), P.float('mix', 'Mix', 1, { min: 0, max: 1 })],
  help: 'Combines A (first input) with B (second input) per channel on premultiplied values: over, add, multiply, screen, difference, max or min. Mix fades between B and the result. B is resized to the resolution of A. Blend has more modes with alpha-correct compositing.',
  cook: ([a, b], p) => blend(a, b, p.op, p.mix),
});

const LV = 'Levels';
cop({
  type: 'colorcorrect', label: 'Color Correct', category: 'Color', icon: 'color', ...one(),
  parms: [
    P.float('hue', 'Hue Shift', 0, { help: 'Degrees' }), P.float('sat', 'Saturation', 1), P.float('val', 'Value', 1),
    P.color('lift', 'Lift', [0, 0, 0], { help: 'Raises the blacks: lift + v * (1 - lift)' }),
    P.color('gain', 'Gain', [1, 1, 1]), P.float('gamma', 'Gamma', 1), P.float('contrast', 'Contrast', 1), P.float('pivot', 'Contrast Pivot', 0.18),
    P.float('inblack', 'In Black', 0, { folder: LV }), P.float('inwhite', 'In White', 1, { folder: LV }),
    P.float('outblack', 'Out Black', 0, { folder: LV }), P.float('outwhite', 'Out White', 1, { folder: LV }),
  ],
  help: 'Adjusts un-premultiplied color in this order: input levels, lift, gain, contrast around the pivot, gamma, HSV (hue shift, saturation, value), output levels. Alpha is kept.',
  cook([src], p) {
    const ig = 1 / (p.gamma || 1e-6), iw = p.inwhite - p.inblack || 1e-6, hsvOn = !!(p.hue || p.sat !== 1 || p.val !== 1);
    const { inblack, lift, gain, pivot, contrast, outblack, outwhite } = p;
    return pixel([src], {
      glsl: `float a = A.a, inv = a > 0.0 ? 1.0 / a : 1.0;
vec3 c = (lift + (A.rgb * inv - inblack) / iw * (1.0 - lift)) * gain;
c = gammaPos((c - pivot) * contrast + pivot, ig);
if (hsvOn > 0.5) { vec3 h = rgb2hsv(c); c = hsv2rgb(vec3(fract(h.x + hue / 360.0), max(0.0, h.y * sat), h.z * val)); }
return vec4((outblack + c * (outwhite - outblack)) * (a > 0.0 ? a : 1.0), a);`,
      u: { inblack, iw, lift, gain, pivot, contrast, ig, hsvOn: +hsvOn, hue: p.hue, sat: p.sat, val: p.val, outblack, outwhite },
      cpu: ([s]) => (d, k) => {
        const a = s![k + 3], inv = a > 0 ? 1 / a : 1;
        let c = [0, 0, 0];
        for (let i = 0; i < 3; i++) c[i] = gammaPos(((lift[i] + ((s![k + i] * inv - inblack) / iw) * (1 - lift[i])) * gain[i] - pivot) * contrast + pivot, ig);
        if (hsvOn) {
          const [h, sa, v] = rgb2hsv(c[0], c[1], c[2]);
          c = hsv2rgb(frac(h + p.hue / 360), Math.max(0, sa * p.sat), v * p.val);
        }
        for (let i = 0; i < 3; i++) d[k + i] = (outblack + c[i] * (outwhite - outblack)) * (a > 0 ? a : 1);
        d[k + 3] = a;
      },
    });
  },
});

cop({
  type: 'mono', label: 'Monochrome', category: 'Color', ...one(),
  parms: [],
  help: 'Converts to grey using Rec.709 luminance weights (0.2126 R + 0.7152 G + 0.0722 B). Alpha is kept.',
  cook: ([src]) => pixel([src], {
    glsl: 'return vec4(vec3(lum(A.rgb)), A.a);',
    cpu: ([s]) => (d, k) => { d[k] = d[k + 1] = d[k + 2] = 0.2126 * s![k] + 0.7152 * s![k + 1] + 0.0722 * s![k + 2]; d[k + 3] = s![k + 3]; },
  }),
});

cop({
  type: 'invert', label: 'Invert', category: 'Color', icon: 'invert', ...one(),
  parms: [P.toggle('alpha', 'Invert Alpha', false)],
  help: 'Inverts color as alpha - rgb, which is 1 - rgb for opaque pixels and stays valid for premultiplied images. Optionally inverts alpha too.',
  cook: ([src], p) => pixel([src], {
    glsl: 'return vec4(A.a - A.rgb, ia > 0.5 ? 1.0 - A.a : A.a);', u: { ia: +p.alpha },
    cpu: ([s]) => (d, k) => {
      for (let c = 0; c < 3; c++) d[k + c] = s![k + 3] - s![k + c];
      d[k + 3] = p.alpha ? 1 - s![k + 3] : s![k + 3];
    },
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
    const pick = [p.red, p.green, p.blue, p.alpha].map((s: string) => Math.max(0, SRC.indexOf(s)));
    if (!b && pick.some((i) => i >= 4 && i < 8)) ctx.warn('Second input is not connected; using 0');
    return pixel([a, b], {
      glsl: 'float s[10] = float[10](A.r, A.g, A.b, A.a, B.r, B.g, B.b, B.a, 0.0, 1.0);\nreturn vec4(s[int(pick.x)], s[int(pick.y)], s[int(pick.z)], s[int(pick.w)]);',
      u: { pick },
      cpu: ([s, t]) => (d, k) => {
        for (let c = 0; c < 4; c++) {
          const i = pick[c];
          d[k + c] = i < 4 ? s![k + i] : i < 8 ? (t ? t[k + i - 4] : 0) : i === 9 ? 1 : 0;
        }
      },
    }, a.width, a.height);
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
      const at = sampler(s.img), out = newImage(w, h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const gx = (x / w) * G, gy = (y / h) * gh, i0 = Math.min(G - 1, Math.floor(gx)), j0 = Math.min(gh - 1, Math.floor(gy)), fx = gx - i0, fy = gy - j0;
          const v = (c: number) => {
            const k0 = (j0 * (G + 1) + i0) * 2 + c, k1 = k0 + (G + 1) * 2;
            return (vel[k0] + (vel[k0 + 2] - vel[k0]) * fx) * (1 - fy) + (vel[k1] + (vel[k1 + 2] - vel[k1]) * fx) * fy;
          };
          const o = (y * w + x) * 4;
          at(x - v(0) * p.speed, y - v(1) * p.speed, out.data, o);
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
