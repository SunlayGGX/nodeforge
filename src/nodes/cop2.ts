// COP pack, round 2 (Copernicus-style): SDF shapes, color tools, blend modes, alpha compositing, filters, transforms,
// keying, geometry rasterizing and file output. Per-pixel nodes run through pixel() (GPU in the browser, else CPU).
import { examples } from '../core/examples.ts';
import { Geometry } from '../core/geometry.ts';
import { evalRamp, P, type Node, type Scene } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';
import { BLEND_MODES, gammaPos, hsv2rgb, lutAt, rgb2hsv, sdBox, sdStar } from '../cop/fn.ts';
import { blurImage, build, clamp, frac, isImage, lum, newImage, resample, sampler, wrapIndex, WRAP_LABELS, WRAPS, type Image } from '../cop/image.ts';
import { pixel } from '../cop/pixel.ts';
import { AB, cop, gen, imageHooks, one, RES, resOf } from './cop.ts';

const rad = (deg: number) => (deg * Math.PI) / 180;
const unpre = 'float a = A.a; vec3 c = a > 0.0 ? A.rgb / a : A.rgb;\n'; // GLSL: un-premultiplied color c, alpha a
const repre = 'return vec4(c * (a > 0.0 ? a : 1.0), a);';

registerIcon('cop_sdf', '<circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="7" stroke-opacity=".55"/><circle cx="12" cy="12" r="10" stroke-opacity=".3"/>', '#ff8fd0');
registerIcon('cop_levels', '<path d="M4 20h16M6 20V12M10 20V6M14 20V9M18 20V14"/>', '#ff8fd0');
registerIcon('cop_curves', '<rect x="4" y="4" width="16" height="16" stroke-opacity=".4"/><path d="M4 20C10 19 12 6 20 4"/>', '#ff8fd0');
registerIcon('cop_key', '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 16l8-8" stroke="#6f6"/>', '#9df0a6');
registerIcon('cop_crop', '<path d="M7 3v14h14M3 7h14v14"/>', '#ffd27a');
registerIcon('cop_tile', '<rect x="4" y="4" width="7" height="7"/><rect x="13" y="4" width="7" height="7"/><rect x="4" y="13" width="7" height="7"/><rect x="13" y="13" width="7" height="7"/>', '#ffd27a');
registerIcon('cop_flip', '<path d="M12 3v18M9 6L4 12l5 6zM15 6l5 6-5 6z"/>', '#ffd27a');
registerIcon('cop_distort', '<path d="M4 6c4 3 12-3 16 0M4 12c4 3 12-3 16 0M4 18c4 3 12-3 16 0"/>', '#ffd27a');
registerIcon('cop_raster', '<path d="M4 18L12 5l8 13z"/><path d="M8 14h8M10 11h4" stroke-opacity=".6"/>', '#8fc4ff');
registerIcon('cop_bloom', '<circle cx="12" cy="12" r="3" fill="#ff8fd0"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2 2M16.4 16.4l2 2M5.6 18.4l2-2M16.4 7.6l2-2"/>', '#ff8fd0');
registerIcon('cop_channels', '<circle cx="9" cy="9" r="5" stroke="#f77"/><circle cx="15" cy="9" r="5" stroke="#7f7"/><circle cx="12" cy="15" r="5" stroke="#77f"/>', '#ccc');

// ------------------------------------------------------------------------------- SDF

const SDF_SHAPES = ['circle', 'box', 'rounded', 'polygon', 'star'];
const roundish = (p: Record<string, any>) => p.shape === 'box' || p.shape === 'rounded';
cop({
  type: 'sdfshape', label: 'SDF Shape', category: 'SDF', inputs: 0, icon: 'cop_sdf',
  parms: [
    RES, P.menu('shape', 'Shape', SDF_SHAPES, { menuLabels: ['Circle', 'Box', 'Rounded Box', 'Polygon', 'Star'] }),
    P.vec2('center', 'Center', [0.5, 0.5], { help: '0..1 image coordinates' }),
    P.float('radius', 'Radius', 0.3, { hideWhen: roundish, help: 'Image-height units (the outer radius of stars and polygons)' }),
    P.vec2('size', 'Size', [0.6, 0.4], { hideWhen: (p) => !roundish(p), help: 'Image-height units' }),
    P.float('corner', 'Corner Radius', 0.08, { hideWhen: (p) => p.shape !== 'rounded' }),
    P.int('sides', 'Sides', 6, { hideWhen: (p) => p.shape !== 'polygon', min: 3, max: 24 }),
    P.int('points', 'Points', 5, { hideWhen: (p) => p.shape !== 'star', min: 2, max: 24 }),
    P.float('inner', 'Inner Radius', 0.45, { hideWhen: (p) => p.shape !== 'star', help: 'Fraction of the outer radius' }),
    P.float('rotate', 'Rotate', 0, { help: 'Degrees, counter-clockwise' }),
  ],
  help: 'Signed distance field of a circle, box, rounded box, regular polygon or star: each pixel holds the exact distance to the outline in image-height units, negative inside (in R, G and B; alpha 1). Combine fields with Blend (Minimum = union, Maximum = intersection), then turn them into masks or outlines with SDF to Mono.',
  cook(_, p) {
    const [w, h] = resOf(p), [cx, cy] = p.center, ca = Math.cos(rad(p.rotate)), sa = Math.sin(rad(p.rotate)), R = Math.max(1e-6, p.radius);
    const n = p.shape === 'polygon' ? Math.max(3, p.sides) : Math.max(2, p.points), ri = p.shape === 'polygon' ? R * Math.cos(Math.PI / n) : R * clamp(p.inner, 0, 1);
    const bx = Math.max(0, p.size[0] / 2), by = Math.max(0, p.size[1] / 2), cr = p.shape === 'rounded' ? clamp(p.corner, 0, Math.min(bx, by)) : 0;
    const [glsl, f]: [string, (x: number, y: number) => number] =
      p.shape === 'circle' ? ['length(q) - R', (x, y) => Math.hypot(x, y) - R]
      : roundish(p) ? ['sdBox(q, bs, cr)', (x, y) => sdBox(x, y, bx, by, cr)]
      : ['sdStar(q, R, n, ri)', (x, y) => sdStar(x, y, R, n, ri)];
    return gen(p, {
      glsl: `vec2 X = vec2((uv.x - center.x) * res.x / res.y, uv.y - center.y), q = vec2(cs.x * X.x + cs.y * X.y, -cs.y * X.x + cs.x * X.y);\nfloat d = ${glsl};\nreturn vec4(d, d, d, 1.0);`,
      u: { center: p.center, cs: [ca, sa], R, bs: [bx, by], cr, n, ri },
      cpu: () => (d, k, u, v) => {
        const X = (u - cx) * (w / h), Y = v - cy;
        d[k] = d[k + 1] = d[k + 2] = f(ca * X + sa * Y, -sa * X + ca * Y);
        d[k + 3] = 1;
      },
    });
  },
});

const SDF_MONO: Record<string, [string, (d: number, e: number, wd: number, rg: number) => number]> = {
  fill: ['clamp(0.5 - d / e, 0.0, 1.0)', (d, e) => clamp(0.5 - d / e, 0, 1)],
  outline: ['clamp(0.5 - (abs(d) - wd * 0.5) / e, 0.0, 1.0)', (d, e, wd) => clamp(0.5 - (Math.abs(d) - wd * 0.5) / e, 0, 1)],
  falloff: ['clamp(1.0 - max(d, 0.0) / rg, 0.0, 1.0)', (d, _e, _w, rg) => clamp(1 - Math.max(d, 0) / rg, 0, 1)],
};
cop({
  type: 'sdftomono', label: 'SDF to Mono', category: 'SDF', icon: 'cop_sdf', ...one('SDF'),
  parms: [
    P.menu('mode', 'Mode', Object.keys(SDF_MONO), { menuLabels: ['Fill', 'Outline', 'Falloff'] }),
    P.float('width', 'Outline Width', 0.02, { hideWhen: (p) => p.mode !== 'outline', help: 'Image-height units' }),
    P.float('range', 'Falloff Distance', 0.1, { hideWhen: (p) => p.mode !== 'falloff', help: 'Distance outside the shape where the value reaches 0' }),
    P.float('softness', 'Edge Softness', 0, { help: 'Image-height units; never less than one pixel, which anti-aliases the edge' }),
    P.float('offset', 'Offset', 0, { help: 'Grows (positive) or shrinks (negative) the shape' }),
    P.toggle('invert', 'Invert', false),
    P.menu('output', 'Output', ['mono', 'mask'], { menuLabels: ['Mono (opaque)', 'Mask (alpha)'] }),
  ],
  help: 'Turns a signed distance field (red channel, negative inside, image-height units, as made by SDF Shape) into a mono image: the filled shape, an outline centered on the edge, or a falloff that fades out over a distance outside the shape. Edges are anti-aliased over Edge Softness (at least one pixel). Mask output also puts the value in alpha (premultiplied white), ready for Inside, Outside or Over.',
  cook([src], p) {
    const e = Math.max(p.softness, 1 / src.height), wd = p.width, rg = Math.max(p.range, 1e-6), off = p.offset, inv = +p.invert, mask = p.output === 'mask';
    const [glsl, f] = SDF_MONO[p.mode] ?? SDF_MONO.fill;
    return pixel([src], {
      glsl: `float d = A.r - off, v = ${glsl};\nif (inv > 0.5) v = 1.0 - v;\nreturn vec4(v, v, v, ${mask ? 'v' : '1.0'});`,
      u: { e, wd, rg, off, inv },
      cpu: ([s]) => (d, k) => {
        let v = f(s![k] - off, e, wd, rg);
        if (inv) v = 1 - v;
        d[k] = d[k + 1] = d[k + 2] = v;
        d[k + 3] = mask ? v : 1;
      },
    });
  },
});

// ------------------------------------------------------------------------------- color

cop({
  type: 'levels', label: 'Levels', category: 'Color', icon: 'cop_levels', ...one(),
  parms: [
    P.float('inblack', 'In Black', 0), P.float('inwhite', 'In White', 1), P.float('gamma', 'Gamma', 1, { min: 0.1, max: 4, help: 'Above 1 brightens the mid-tones' }),
    P.float('outblack', 'Out Black', 0), P.float('outwhite', 'Out White', 1), P.toggle('clampin', 'Clamp Input', true),
  ],
  help: 'Remaps un-premultiplied color like an image editor: In Black..In White becomes 0..1 (clamped unless Clamp Input is off), then gamma, then 0..1 becomes Out Black..Out White. Alpha is kept.',
  cook([src], p) {
    const iw = p.inwhite - p.inblack || 1e-6, ig = 1 / (p.gamma || 1e-6), cl = +p.clampin, { inblack: inb, outblack: outb, outwhite: outw } = p;
    return pixel([src], {
      glsl: unpre + 'vec3 t = (c - inb) / iw;\nif (cl > 0.5) t = clamp(t, 0.0, 1.0);\nc = outb + gammaPos(t, ig) * (outw - outb);\n' + repre,
      u: { inb, iw, cl, ig, outb, outw },
      cpu: ([s]) => (d, k) => {
        const a = s![k + 3], m = a > 0 ? a : 1;
        for (let c = 0; c < 3; c++) {
          let t = (s![k + c] / m - inb) / iw;
          if (cl) t = clamp(t, 0, 1);
          d[k + c] = (outb + gammaPos(t, ig) * (outw - outb)) * m;
        }
        d[k + 3] = a;
      },
    });
  },
});

cop({
  type: 'curves', label: 'Curves', category: 'Color', icon: 'cop_curves', ...one(),
  parms: [P.ramp('master', 'Master'), P.ramp('red', 'Red'), P.ramp('green', 'Green'), P.ramp('blue', 'Blue')],
  help: 'Ramp lookup on un-premultiplied color: each channel goes through the Master curve, then through its own channel curve. The curves map 0..1 to 0..1; values outside 0..1 take the curve ends. Alpha is kept.',
  cook([src], p) {
    const N = 1024, lut = new Float32Array((N + 1) * 4), chans = [p.red, p.green, p.blue];
    for (let i = 0; i <= N; i++) {
      const m = evalRamp(p.master, i / N) as number;
      for (let c = 0; c < 3; c++) lut[i * 4 + c] = evalRamp(chans[c], m) as number;
      lut[i * 4 + 3] = 1;
    }
    return pixel([src], {
      glsl: unpre + 'c = vec3(lutAt(lut0, c.r).r, lutAt(lut0, c.g).g, lutAt(lut0, c.b).b);\n' + repre, luts: [lut],
      cpu: ([s]) => (d, k) => {
        const a = s![k + 3], m = a > 0 ? a : 1;
        for (let c = 0; c < 3; c++) d[k + c] = lutAt(lut, s![k + c] / m, c) * m;
        d[k + 3] = a;
      },
    });
  },
});

cop({
  type: 'hsvadjust', label: 'HSV Adjust', category: 'Color', icon: 'color', ...one(),
  parms: [P.float('hue', 'Hue Shift', 0, { help: 'Degrees' }), P.float('sat', 'Saturation', 1, { help: 'Multiplier' }), P.float('val', 'Value', 1, { help: 'Multiplier' })],
  help: 'Shifts the hue (degrees around the color wheel) and scales saturation and value of the un-premultiplied color. Alpha is kept.',
  cook([src], p) {
    const { hue, sat, val } = p;
    return pixel([src], {
      glsl: unpre + 'vec3 h = rgb2hsv(c);\nc = hsv2rgb(vec3(fract(h.x + hue / 360.0), max(0.0, h.y * sat), h.z * val));\n' + repre,
      u: { hue, sat, val },
      cpu: ([s]) => (d, k) => {
        const a = s![k + 3], m = a > 0 ? a : 1, [hh, ss, vv] = rgb2hsv(s![k] / m, s![k + 1] / m, s![k + 2] / m), c = hsv2rgb(frac(hh + hue / 360), Math.max(0, ss * sat), vv * val);
        for (let i = 0; i < 3; i++) d[k + i] = c[i] * m;
        d[k + 3] = a;
      },
    });
  },
});

cop({
  type: 'clamp', label: 'Clamp', category: 'Color', ...one(),
  parms: [P.float('lo', 'Minimum', 0), P.float('hi', 'Maximum', 1), P.toggle('alpha', 'Clamp Alpha', true)],
  help: 'Limits the stored (premultiplied) values to Minimum..Maximum, e.g. to remove negative or super-white pixels before saving. Alpha is clamped too unless turned off.',
  cook([src], p) {
    const lo = p.lo, hi = Math.max(p.lo, p.hi), ca = +p.alpha;
    return pixel([src], {
      glsl: 'return vec4(clamp(A.rgb, lo, hi), ca > 0.5 ? clamp(A.a, lo, hi) : A.a);', u: { lo, hi, ca },
      cpu: ([s]) => (d, k) => {
        for (let c = 0; c < 3; c++) d[k + c] = clamp(s![k + c], lo, hi);
        d[k + 3] = ca ? clamp(s![k + 3], lo, hi) : s![k + 3];
      },
    });
  },
});

cop({
  type: 'remap', label: 'Remap', category: 'Color', ...one(),
  parms: [
    P.float('inlo', 'Input Min', 0), P.float('inhi', 'Input Max', 1), P.float('outlo', 'Output Min', 0), P.float('outhi', 'Output Max', 1),
    P.toggle('clamp', 'Clamp', false), P.toggle('alpha', 'Remap Alpha', false),
  ],
  help: 'Linearly maps the stored values from Input Min..Max to Output Min..Max (like fit()), optionally clamped to the output range. Alpha is remapped only when Remap Alpha is on.',
  cook([src], p) {
    const { inlo, outlo, outhi } = p, iw = p.inhi - p.inlo || 1e-6, cl = +p.clamp, ra = +p.alpha;
    const f = (v: number) => { let t = (v - inlo) / iw; if (cl) t = clamp(t, 0, 1); return outlo + t * (outhi - outlo); };
    return pixel([src], {
      glsl: 'vec4 t = (A - inlo) / iw;\nif (cl > 0.5) t = clamp(t, 0.0, 1.0);\nvec4 o = outlo + t * (outhi - outlo);\nreturn vec4(o.rgb, ra > 0.5 ? o.a : A.a);',
      u: { inlo, iw, outlo, outhi, cl, ra },
      cpu: ([s]) => (d, k) => {
        for (let c = 0; c < 3; c++) d[k + c] = f(s![k + c]);
        d[k + 3] = ra ? f(s![k + 3]) : s![k + 3];
      },
    });
  },
});

// ------------------------------------------------------------------------------- channels

const RGBA = ['r', 'g', 'b', 'a'];
cop({
  type: 'channelsplit', label: 'Channel Split', category: 'Channels', icon: 'cop_channels', ...one(), outputs: 4, outputLabels: ['Red', 'Green', 'Blue', 'Alpha'],
  parms: [],
  help: 'Splits an image into four mono images, one per output: red, green, blue and alpha, each as opaque grey. Channel Join puts channels back together.',
  cook: ([src]) => RGBA.map((ch, c) => pixel([src], {
    glsl: `return vec4(vec3(A.${ch}), 1.0);`,
    cpu: ([s]) => (d, k) => { d[k] = d[k + 1] = d[k + 2] = s![k + c]; d[k + 3] = 1; },
  })),
});

cop({
  type: 'channeljoin', label: 'Channel Join', category: 'Channels', icon: 'cop_channels', inputs: 4, inputLabels: ['Red', 'Green', 'Blue', 'Alpha'],
  parms: [P.vec4('value', 'Unconnected Values', [0, 0, 0, 1], { help: 'R, G, B, A used where an input is not connected' })],
  help: 'Builds an RGBA image from up to four mono images: the red channel of each input becomes the R, G, B or A of the output. Inputs are resized to the first connected one; unconnected channels take the constant values. Channels are used as they are, so join premultiplied color.',
  cook(ins, p) {
    const s4 = [0, 1, 2, 3].map((i) => ins[i] ?? null), val = p.value;
    if (!s4.some((i) => i)) throw new Error('Connect at least one input');
    return pixel(s4, {
      glsl: 'return mix(val, vec4(A.r, B.r, C.r, D.r), has);', u: { val, has: s4.map((i) => (i ? 1 : 0)) },
      cpu: (s) => (d, k) => { for (let c = 0; c < 4; c++) d[k + c] = s[c] ? s[c]![k] : val[c]; },
    });
  },
});

// ------------------------------------------------------------------------------- compositing

const MODES = Object.keys(BLEND_MODES);
cop({
  type: 'blend', label: 'Blend', category: 'Composite', icon: 'merge', ...AB,
  parms: [
    P.menu('mode', 'Mode', MODES, { menuLabels: ['Normal', 'Add', 'Subtract', 'Multiply', 'Screen', 'Overlay', 'Soft Light', 'Difference', 'Minimum (Darken)', 'Maximum (Lighten)'] }),
    P.float('opacity', 'Opacity', 1, { min: 0, max: 1 }),
  ],
  help: 'Layers A (foreground) on B (background) with a blend mode, compositing with alpha as in the W3C compositing spec: where both are opaque the result is the blend function of the un-premultiplied colors, elsewhere it falls back to A over B. Opacity fades the foreground. Normal is plain A over B; Add and Multiply etc. work on linear values. B is resized to A.',
  cook([a, b], p) {
    if (!b) return a;
    const [glsl, f] = BLEND_MODES[p.mode] ?? BLEND_MODES.normal, op = p.opacity;
    return pixel([a, b], {
      glsl: `vec4 S = A * opacity; vec3 s = S.a > 0.0 ? S.rgb / S.a : vec3(0.0), b = B.a > 0.0 ? B.rgb / B.a : vec3(0.0);
return vec4(S.rgb * (1.0 - B.a) + B.rgb * (1.0 - S.a) + S.a * B.a * (${glsl}), S.a + B.a * (1.0 - S.a));`,
      u: { opacity: op },
      cpu: ([s, t]) => (d, k) => {
        const sa = s![k + 3] * op, ba = t![k + 3];
        for (let c = 0; c < 3; c++) {
          const cs = s![k + c] * op, cb = t![k + c];
          d[k + c] = cs * (1 - ba) + cb * (1 - sa) + sa * ba * f(ba > 0 ? cb / ba : 0, sa > 0 ? cs / sa : 0);
        }
        d[k + 3] = sa + ba * (1 - sa);
      },
    }, a.width, a.height);
  },
});

/** Premultiplied alpha operators; f gets a channel of A and B plus their alphas. */
function alphaOp(type: string, label: string, labels: string[], glsl: string, f: (a: number, aa: number, b: number, ba: number) => number, help: string): void {
  cop({
    type, label, category: 'Composite', icon: 'merge', inputs: 2, minInputs: 1, inputLabels: labels, parms: [], help,
    cook: ([a, b]) => (b ? pixel([a, b], {
      glsl, cpu: ([s, t]) => (d, k) => { for (let c = 0; c < 4; c++) d[k + c] = f(s![k + c], s![k + 3], t![k + c], t![k + 3]); },
    }, a.width, a.height) : a),
  });
}
alphaOp('under', 'Under', ['Under (A)', 'Over (B)'], 'return B + A * (1.0 - B.a);', (a, _aa, b, ba) => b + a * (1 - ba),
  'Composites the first input (A) under the second (B): B + A * (1 - B.alpha), the same as B over A. B is resized to A.');
alphaOp('inside', 'Inside', ['Image (A)', 'Matte (B)'], 'return A * B.a;', (a, _aa, _b, ba) => a * ba,
  'Keeps the first input (A) only inside the matte (second input): A * B.alpha. Useful with SDF to Mono or Chroma Key mattes. B is resized to A.');
alphaOp('outside', 'Outside', ['Image (A)', 'Matte (B)'], 'return A * (1.0 - B.a);', (a, _aa, _b, ba) => a * (1 - ba),
  'Keeps the first input (A) only outside the matte (second input): A * (1 - B.alpha). B is resized to A.');

cop({
  type: 'chromakey', label: 'Chroma Key', category: 'Composite', icon: 'cop_key', ...one(),
  parms: [
    P.color('key', 'Key Color', [0.1, 0.7, 0.15]), P.float('tol', 'Tolerance', 0.1, { help: 'Chroma distance keyed out completely' }),
    P.float('soft', 'Softness', 0.15, { help: 'Chroma distance over which the matte ramps back to opaque' }), P.float('despill', 'Despill', 1, { min: 0, max: 1 }),
  ],
  help: 'Keys out a backing color (green or blue screen). Pixels whose chroma (color minus luminance: red and blue difference) is within Tolerance of the key color become transparent, ramping back to opaque over Softness. Despill pulls the key color\'s dominant channel down to the larger of the other two, removing colored fringes. The output is premultiplied by the new matte.',
  cook([src], p) {
    const key = p.key, ky = lum(key[0], key[1], key[2]), kc = [key[0] - ky, key[2] - ky], tol = p.tol, soft = Math.max(p.soft, 1e-5), ds = p.despill;
    const dom = key.indexOf(Math.max(...key)), o1 = (dom + 1) % 3, o2 = (dom + 2) % 3;
    return pixel([src], {
      glsl: unpre + `float m = clamp((length(vec2(c.r, c.b) - lum(c) - kc) - tol) / soft, 0.0, 1.0);
int i = int(dom);
c[i] = mix(c[i], min(c[i], max(c[(i + 1) % 3], c[(i + 2) % 3])), ds);
return vec4(c * m * a, a * m);`,
      u: { kc, tol, soft, ds, dom },
      cpu: ([s]) => (d, k) => {
        const a = s![k + 3], m0 = a > 0 ? a : 1, c = [s![k] / m0, s![k + 1] / m0, s![k + 2] / m0], y = lum(c[0], c[1], c[2]);
        const m = clamp((Math.hypot(c[0] - y - kc[0], c[2] - y - kc[1]) - tol) / soft, 0, 1);
        c[dom] = c[dom] * (1 - ds) + Math.min(c[dom], Math.max(c[o1], c[o2])) * ds;
        for (let i = 0; i < 3; i++) d[k + i] = c[i] * m * a;
        d[k + 3] = a * m;
      },
    });
  },
});

// ------------------------------------------------------------------------------- filters (CPU)
// shortcut: neighborhood filters and transforms run on the CPU only; give them GPU passes (texture inputs) if large images get slow

cop({
  type: 'sharpen', label: 'Sharpen', category: 'Filters', ...one(),
  parms: [P.float('amount', 'Amount', 1), P.float('size', 'Size', 2, { help: 'Radius in pixels of the blur that is subtracted' })],
  help: 'Unsharp masking: adds Amount times the difference between the image and a Gaussian-blurred copy (radius Size, in pixels). Larger sizes sharpen broader detail.',
  cook([src], p) {
    const s = src.data, b = blurImage(src, p.size).data, out = newImage(src.width, src.height);
    for (let i = 0; i < s.length; i++) out.data[i] = s[i] + p.amount * (s[i] - b[i]);
    return out;
  },
});

cop({
  type: 'median', label: 'Median', category: 'Filters', ...one(),
  parms: [P.int('radius', 'Radius', 1, { min: 1, max: 5 })],
  help: 'Replaces each channel of every pixel by the median of its (2 Radius + 1) squared neighborhood. Removes speckles and salt-and-pepper noise while keeping edges sharp. Radius is limited to 5.',
  cook([src], p) {
    // shortcut: sorts every window (O(r² log r) per pixel), so radius is capped at 5; use a sliding histogram for big radii
    const r = clamp(Math.round(p.radius), 0, 5);
    if (r < 1) return src;
    const { width: w, height: h, data } = src, win = new Float32Array((2 * r + 1) ** 2), mid = win.length >> 1;
    return build(w, h, (x, y, o, k) => {
      for (let c = 0; c < 4; c++) {
        let n = 0;
        for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) win[n++] = data[(clamp(y + j, 0, h - 1) * w + clamp(x + i, 0, w - 1)) * 4 + c];
        o[k + c] = win.sort()[mid];
      }
    });
  },
});

cop({
  type: 'bloom', label: 'Bloom', category: 'Filters', icon: 'cop_bloom', ...one(),
  parms: [
    P.float('threshold', 'Threshold', 0.8, { help: 'Luminance where the glow starts' }), P.float('knee', 'Soft Knee', 0.2, { help: 'Width of the soft transition around the threshold' }),
    P.float('size', 'Size', 16, { help: 'Glow radius in pixels' }), P.float('intensity', 'Intensity', 1), P.color('tint', 'Tint', [1, 1, 1]),
  ],
  help: 'Glow around bright areas: the parts of the image brighter than Threshold (by luminance, with a soft knee) are blurred with a Gaussian of radius Size and added back, tinted and scaled by Intensity. Works best on HDR images; alpha is kept.',
  cook([src], p) {
    const { width: w, height: h, data } = src, bright = newImage(w, h), t = p.threshold, kn = Math.max(p.knee, 1e-5);
    for (let k = 0; k < data.length; k += 4) {
      const L = lum(data[k], data[k + 1], data[k + 2]), q = clamp(L - t + kn, 0, 2 * kn), f = Math.max(L - t, (q * q) / (4 * kn)) / Math.max(L, 1e-6);
      for (let c = 0; c < 3; c++) bright.data[k + c] = data[k + c] * f;
    }
    const g = blurImage(bright, p.size).data, out = newImage(w, h);
    for (let k = 0; k < data.length; k += 4) {
      for (let c = 0; c < 3; c++) out.data[k + c] = data[k + c] + g[k + c] * p.intensity * p.tint[c];
      out.data[k + 3] = data[k + 3];
    }
    return out;
  },
});

cop({
  type: 'emboss', label: 'Emboss', category: 'Filters', ...one(),
  parms: [P.float('angle', 'Light Angle', 135, { help: 'Degrees, counter-clockwise from +X' }), P.float('strength', 'Strength', 2), P.toggle('mono', 'Monochrome', true)],
  help: 'Relief effect: the difference between the image one pixel towards the light and one pixel away from it, times Strength, around mid grey (0.5). Monochrome uses luminance; otherwise each channel is embossed. The output is opaque.',
  cook([src], p) {
    const dx = Math.cos(rad(p.angle)), dy = -Math.sin(rad(p.angle)), at = sampler(src), t0 = new Float32Array(4), t1 = new Float32Array(4);
    return build(src.width, src.height, (x, y, o, k) => {
      at(x + dx, y + dy, t0, 0);
      at(x - dx, y - dy, t1, 0);
      if (p.mono) o[k] = o[k + 1] = o[k + 2] = 0.5 + p.strength * (lum(t0[0], t0[1], t0[2]) - lum(t1[0], t1[1], t1[2]));
      else for (let c = 0; c < 3; c++) o[k + c] = 0.5 + p.strength * (t0[c] - t1[c]);
      o[k + 3] = 1;
    });
  },
});

cop({
  type: 'normalfromheight', label: 'Normal from Height', category: 'Filters', icon: 'normal', ...one('Height'),
  parms: [
    P.float('scale', 'Height Scale', 0.2, { help: 'How tall a height of 1 is, in image heights: larger values give steeper normals' }),
    P.menu('source', 'Height From', ['lum', 'r', 'a'], { menuLabels: ['Luminance', 'Red', 'Alpha'] }),
    P.toggle('flipy', 'Flip Green (DirectX)', false),
    P.menu('output', 'Output', ['encoded', 'raw'], { menuLabels: ['Normal Map (0..1)', 'Raw Vector (-1..1)'] }),
  ],
  help: 'Builds a tangent-space normal map from a height image using central differences. Height Scale is how tall a height of 1 is, measured in image heights. The Normal Map output maps -1..1 to 0..1 (a flat area is (0.5, 0.5, 1)), the OpenGL convention with green up; Flip Green gives the DirectX convention. The output is opaque.',
  cook([src], p) {
    const { width: w, height: h, data } = src, s = (p.scale * h) / 2, enc = p.output !== 'raw', fy = p.flipy ? -1 : 1;
    const H = (x: number, y: number) => {
      const k = (clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)) * 4;
      return p.source === 'r' ? data[k] : p.source === 'a' ? data[k + 3] : lum(data[k], data[k + 1], data[k + 2]);
    };
    return build(w, h, (x, y, o, k) => {
      const gx = (H(x + 1, y) - H(x - 1, y)) * s, gy = (H(x, y - 1) - H(x, y + 1)) * s, l = Math.hypot(gx, gy, 1); // gy: +Y is up
      const n = [-gx / l, (-gy / l) * fy, 1 / l];
      for (let c = 0; c < 3; c++) o[k + c] = enc ? n[c] * 0.5 + 0.5 : n[c];
      o[k + 3] = 1;
    });
  },
});

// ------------------------------------------------------------------------------- transforms (CPU)

cop({
  type: 'crop', label: 'Crop', category: 'Transform', icon: 'cop_crop', ...one(),
  parms: [
    P.int('left', 'Left', 0), P.int('right', 'Right', 0), P.int('bottom', 'Bottom', 0), P.int('top', 'Top', 0),
    P.menu('wrap', 'Padding', WRAPS, { menuLabels: WRAP_LABELS, help: 'What fills the border added by negative values' }),
  ],
  help: 'Cuts the given number of pixels off each side, changing the resolution. Negative values pad instead: the added border is transparent, repeats the edge pixels, tiles or mirrors the image (Padding).',
  cook([src], p) {
    const { width: sw, height: sh, data } = src, w = sw - p.left - p.right, h = sh - p.top - p.bottom;
    if (w < 1 || h < 1) throw new Error('Nothing is left after cropping');
    if (w > 8192 || h > 8192) throw new Error('Padded image is larger than 8192 pixels');
    return build(w, h, (x, y, o, k) => {
      const sx = wrapIndex(x + p.left, sw, p.wrap), sy = wrapIndex(y + p.top, sh, p.wrap);
      if (sx >= 0 && sy >= 0) for (let c = 0, s = (sy * sw + sx) * 4; c < 4; c++) o[k + c] = data[s + c];
    });
  },
});

cop({
  type: 'tile', label: 'Tile', category: 'Transform', icon: 'cop_tile', ...one(),
  parms: [P.vec2('count', 'Tiles', [2, 2], { help: 'Copies across and down' }), P.toggle('mirrorx', 'Mirror Alternate Columns', false), P.toggle('mirrory', 'Mirror Alternate Rows', false)],
  help: 'Repeats the image in a grid of Tiles at the same resolution (each copy scaled down with bilinear filtering). Mirroring alternate columns or rows hides the seams of images that do not tile.',
  cook([src], p) {
    // shortcut: bilinear minification aliases for large tile counts; prefilter (Blur) first if that shows
    const { width: w, height: h } = src, nx = Math.max(1e-3, p.count[0]), ny = Math.max(1e-3, p.count[1]), at = sampler(src);
    const local = (t: number, mirror: boolean) => { const i = Math.floor(t), f = t - i; return mirror && i % 2 ? 1 - f : f; };
    return build(w, h, (x, y, o, k) => at(local(((x + 0.5) * nx) / w, p.mirrorx) * w - 0.5, local(((y + 0.5) * ny) / h, p.mirrory) * h - 0.5, o, k));
  },
});

cop({
  type: 'flip', label: 'Flip', category: 'Transform', icon: 'cop_flip', ...one(),
  parms: [P.toggle('horizontal', 'Flip Horizontal', true), P.toggle('vertical', 'Flip Vertical', false), P.toggle('transpose', 'Transpose', false, { help: 'Swaps rows and columns; with one flip this rotates by 90 degrees' })],
  help: 'Mirrors the image left-right and/or top-bottom, then optionally transposes it (swapping width and height). Transpose plus one flip rotates by 90 degrees. Pixels are copied exactly.',
  cook([src], p) {
    const { width: sw, height: sh, data } = src, tr = p.transpose;
    return build(tr ? sh : sw, tr ? sw : sh, (x, y, o, k) => {
      let sx = tr ? y : x, sy = tr ? x : y;
      if (p.horizontal) sx = sw - 1 - sx;
      if (p.vertical) sy = sh - 1 - sy;
      for (let c = 0, s = (sy * sw + sx) * 4; c < 4; c++) o[k + c] = data[s + c];
    });
  },
});

cop({
  type: 'distort', label: 'Distort', category: 'Transform', icon: 'cop_distort', inputs: 2, minInputs: 2, inputLabels: ['Image', 'Vector Field'],
  parms: [
    P.menu('mode', 'Mode', ['offset', 'uv'], { menuLabels: ['Offset (displacement)', 'UV Map (absolute)'] }),
    P.float('scale', 'Scale', 10, { hideWhen: (p) => p.mode === 'uv', help: 'Pixels per unit of the vector field' }),
    P.toggle('centered', 'Centered (0.5 = no offset)', true, { hideWhen: (p) => p.mode === 'uv' }),
    P.menu('wrap', 'Outside', WRAPS, { menuLabels: WRAP_LABELS, default: 'clamp' }),
  ],
  help: 'Moves pixels by a vector field (second input, resized to the image). Offset mode: each output pixel samples the image at its position plus the field\'s red and green times Scale pixels (+green is up); Centered treats 0.5 as no movement, so noise and normal maps work directly. UV Map mode reads red and green as absolute 0..1 texture coordinates (an ST map). Bilinear filtering.',
  cook([src, vec], p) {
    const { width: w, height: h } = src, V = resample(vec, w, h).data, at = sampler(src, p.wrap), c0 = p.centered ? 0.5 : 0, uvm = p.mode === 'uv';
    return build(w, h, (x, y, o, k) => (uvm ? at(V[k] * w - 0.5, (1 - V[k + 1]) * h - 0.5, o, k) : at(x + (V[k] - c0) * p.scale, y - (V[k + 1] - c0) * p.scale, o, k)));
  },
});

// ------------------------------------------------------------------------------- geometry and output

const VIEWS: Record<string, (x: number, y: number, z: number) => [number, number]> = { front: (x, y) => [x, y], top: (x, _y, z) => [x, -z], side: (_x, y, z) => [-z, y] };
type RasterState = { key: string; img: Image };

/** Draws the polygons of `geo` into a w×h image, colored by `attrib` (see rasterizegeo). */
export function rasterize(geo: Geometry, w: number, h: number, p: Record<string, any>): Image {
  const img = newImage(w, h), D = img.data, ba = p.bgalpha, bg = p.bg.map((c: number) => c * ba);
  for (let k = 0; k < D.length; k += 4) D.set([bg[0], bg[1], bg[2], ba], k);
  const P3 = geo.P, offs = geo.vertexOffsets(), uvOf = p.space === 'uv' ? geo.vertexOrPoint(p.uvattrib) : null;
  if (p.space === 'uv' && !uvOf) throw new Error(`No "${p.uvattrib}" point or vertex attribute`);
  const view = VIEWS[p.space] ?? VIEWS.front;
  let [x0, y0, x1, y1] = [p.min[0], p.min[1], p.max[0], p.max[1]];
  if (!uvOf && p.fit) {
    [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < P3.length; i += 3) {
      const [sx, sy] = view(P3[i], P3[i + 1], P3[i + 2]);
      [x0, y0, x1, y1] = [Math.min(x0, sx), Math.min(y0, sy), Math.max(x1, sx), Math.max(y1, sy)];
    }
    const s = Math.max((x1 - x0) / w, (y1 - y0) / h) || 1, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2; // keep the aspect ratio
    [x0, x1, y0, y1] = [cx - (s * w) / 2, cx + (s * w) / 2, cy - (s * h) / 2, cy + (s * h) / 2];
  }
  const toPx = (pt: number, v: number): [number, number] => {
    if (uvOf) { const t = uvOf(pt, v); return [t[0] * w, (1 - t[1]) * h]; }
    const [sx, sy] = view(P3[pt * 3], P3[pt * 3 + 1], P3[pt * 3 + 2]);
    return [((sx - x0) / (x1 - x0 || 1)) * w, (1 - (sy - y0) / (y1 - y0 || 1)) * h];
  };
  const pc = geo.vertexOrPoint(p.attrib), pa = geo.primAttribs[p.attrib];
  const rgba = (t: number[]): number[] => (t.length >= 3 ? [t[0], t[1], t[2], t.length > 3 ? t[3] : 1] : t.length === 2 ? [t[0], t[1], 0, 1] : [t[0], t[0], t[0], 1]);
  geo.prims.forEach((prim, pi) => {
    const n = prim.pts.length;
    if (n < 3 || !prim.closed || prim.packed) return;
    const primC = pa && pa.type !== 'string' ? rgba(pa.data.slice(pi * pa.size, pi * pa.size + pa.size)) : null;
    const xy = prim.pts.map((pt, j) => toPx(pt, offs[pi] + j));
    const col = prim.pts.map((pt, j) => primC ?? (pc ? rgba(pc(pt, offs[pi] + j)) : [1, 1, 1, 1]));
    // shortcut: fan triangulation (exact for convex polygons) and one sample per pixel (no anti-aliasing); add ear clipping / supersampling if needed
    for (let j = 1; j + 1 < n; j++) {
      const [a, b, c] = [xy[0], xy[j], xy[j + 1]], area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      if (!area) continue;
      const lx = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), hx = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const ly = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), hy = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = ly; y <= hy; y++)
        for (let x = lx; x <= hx; x++) {
          const px = x + 0.5, py = y + 0.5;
          const w0 = ((b[0] - px) * (c[1] - py) - (c[0] - px) * (b[1] - py)) / area, w1 = ((c[0] - px) * (a[1] - py) - (a[0] - px) * (c[1] - py)) / area, w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const k = (y * w + x) * 4, al = w0 * col[0][3] + w1 * col[j][3] + w2 * col[j + 1][3];
          for (let ch = 0; ch < 3; ch++) D[k + ch] = (w0 * col[0][ch] + w1 * col[j][ch] + w2 * col[j + 1][ch]) * al;
          D[k + 3] = al;
        }
    }
  });
  return img;
}

cop({
  type: 'rasterizegeo', label: 'Rasterize Geometry', category: 'Generators', icon: 'cop_raster', inputs: 0, noCache: true,
  parms: [
    RES, P.path('soppath', 'SOP Path', '', { help: 'A SOP node, or a geometry object (its display SOP)' }),
    P.menu('space', 'Space', ['uv', 'front', 'top', 'side'], { menuLabels: ['UV (texture bake)', 'Front (XY)', 'Top (XZ)', 'Side (ZY)'] }),
    P.string('uvattrib', 'UV Attribute', 'uv', { hideWhen: (p) => p.space !== 'uv' }),
    P.string('attrib', 'Color Attribute', 'Cd', { help: 'Point, vertex or primitive attribute with 1 to 4 values; white where it is missing' }),
    P.toggle('fit', 'Fit to Bounding Box', true, { hideWhen: (p) => p.space === 'uv' }),
    P.vec2('min', 'Window Min', [-1, -1], { hideWhen: (p) => p.space === 'uv' || p.fit }), P.vec2('max', 'Window Max', [1, 1], { hideWhen: (p) => p.space === 'uv' || p.fit }),
    P.color('bg', 'Background', [0, 0, 0]), P.float('bgalpha', 'Background Alpha', 0, { min: 0, max: 1 }),
  ],
  help: 'Draws the polygons of a SOP flat into the image, colored by an attribute interpolated across each polygon: in UV space, which bakes the attribute into a texture (e.g. Cd painted on a mesh), or projected along an axis (Front, Top or Side), fitted to the bounding box with its aspect ratio kept, or to a fixed window. Later primitives draw over earlier ones; a fourth attribute value (or 1) becomes alpha.',
  cook(_, p, ctx) {
    const n = ctx.scene.node(p.soppath, ctx.node);
    if (!n) throw new Error(p.soppath ? `No node "${p.soppath}"` : 'Set the SOP Path');
    const geo = n.context === 'obj' ? ctx.scene.objectGeometry(n, ctx.frame) : ctx.scene.cook(n, ctx.frame);
    if (!(geo instanceof Geometry)) throw new Error(`${n.path()} has no geometry`);
    const key = JSON.stringify(p) + '|' + geo.uid, st = ctx.node.state as RasterState | undefined;
    if (st?.key === key) return st.img; // same object, so downstream caches stay valid
    const img = rasterize(geo, ...resOf(p), p);
    ctx.node.state = { key, img } satisfies RasterState;
    return img;
  },
});

const MAX_FRAMES = 240;
function frames(scene: Scene, node: Node): number[] {
  if (!scene.parm(node, 'trange')) return [scene.frame];
  const [a, b, inc] = scene.parm(node, 'f') as number[], out: number[] = [];
  for (let f = a; f <= b; f += Math.max(1e-3, inc)) if (out.push(f) > MAX_FRAMES) throw new Error(`Frame range too long (max ${MAX_FRAMES} frames)`);
  return out;
}

cop({
  type: 'fileoutput', label: 'File Output', category: 'Output', icon: 'rop', ...one(),
  parms: [
    P.button('execute', 'Save to Disk'),
    P.string('filename', 'Output Picture', '$OS.$F4.png', { help: 'PNG file name; $F4 is the zero-padded frame. The browser downloads the files.' }),
    P.toggle('trange', 'Frame Range', false), P.vec3('f', 'Start/End/Inc', [1, 24, 1], { hideWhen: (p) => !p.trange }),
  ],
  buttons: {
    async execute(node, scene) {
      const save = imageHooks.savePNG;
      if (!save) throw new Error('Saving images needs the browser');
      for (const f of frames(scene, node)) {
        const img = scene.cook(node, f);
        if (node.error) throw new Error(`${node.name}: ${node.error}`);
        if (!isImage(img)) throw new Error('Nothing to save: connect an image');
        await save(String(scene.parm(node, 'filename', f)).split(/[\\/]/).pop() || 'image.png', img);
      }
    },
  },
  help: 'Writes its input to PNG files that the browser downloads (8-bit sRGB with straight alpha): the current frame, or every frame of the frame range, cooked at that frame. $F4 in the file name becomes the zero-padded frame number. The image passes through unchanged, so the node can end a chain as its display node.',
  cook: ([src]) => src,
});

// ------------------------------------------------------------------------------- example

examples['Procedural texture'] = (s) => {
  const img = s.mgr('img'), add = (type: string, name: string, x: number, y: number, parms = {}) => img.add(type, { name, x, y, parms });
  const noise = add('noise', 'height_noise', 0, 0, { type: 'fbm', freq: 5, octaves: 6, roughness: 0.55 });
  const levels = add('levels', 'levels1', 0, 80, { inblack: 0.2, inwhite: 0.85, outblack: 0.2 });
  const normal = add('normalfromheight', 'normalfromheight1', 0, 160, { scale: 0.15 });
  const split = add('channelsplit', 'channelsplit1', 0, 240);
  const color = add('constant', 'stone_color', 220, 80, { color: [0.5, 0.38, 0.26] }); // below 0.5, so overlay is a pure 2x light
  const tint = add('blend', 'multiply_height', 220, 160, { mode: 'multiply' });
  const light = add('blend', 'overlay_lighting', 110, 320, { mode: 'overlay' });
  const out = add('fileoutput', 'OUT', 110, 400, { filename: 'stone.$F4.png' });
  img.connect(noise, levels, 0);
  img.connect(levels, normal, 0);
  img.connect(normal, split, 0);
  img.connect(levels, tint, 0);
  img.connect(color, tint, 1);
  img.connect(split, light, 0, 1); // the normal's green channel: lit from above
  img.connect(tint, light, 1);
  img.connect(light, out, 0);
  img.setDisplay(out);
  imageHooks.showComposite?.();
};
