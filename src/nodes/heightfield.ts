// HeightField SOPs (Terrain tab): heightfields are 2D volume layers on the XZ plane (convention in src/hf/hf.ts).
// Also the 'Eroded terrain' example and the Terrain FX shelf. Dense-grid VDB operations live in vdb2.ts.
import './vdb2.ts';
import { Geometry } from '../core/geometry.ts';
import { defineSop, evalRamp, P, type Ramp } from '../core/scene.ts';
import { rng } from '../core/expr.ts';
import { buildObject, examples } from '../core/examples.ts';
import { convolve, nameMatch } from '../vol/grid.ts';
import {
  applyMask, clamp01, ensureLayer, fractal, gradient, heightLayer, hfLayers, isLayer, laplacian, layer, makeLayer, maskOf, NOISE_LABELS, NOISE_MODES,
  rasterize, resample2, sample2, toPolygons,
} from '../hf/hf.ts';
import { hydraulic, thermal } from '../hf/erode.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, createSop, registerShelfTool } from '../ui/shelf_registry.ts';

const CAT = 'Terrain';
const IN = { inputs: 1, minInputs: 1, inputLabels: ['HeightField'] };
const LAYER = (def = 'height') => P.string('layer', 'Layer', def, { help: 'Heightfield layer to change (created on the height grid when missing)' });
const MASK = (def = 'mask') => P.string('masklayer', 'Mask Layer', def, { help: 'Blends the result by this layer. A missing or all-zero mask, or an empty name, means everywhere' });
const COMBINE = ['add', 'sub', 'mul', 'max', 'min', 'replace'];
const COMBINE_L = ['Add', 'Subtract', 'Multiply', 'Maximum', 'Minimum', 'Replace'];
const comb = (op: string, a: number, b: number) =>
  op === 'add' ? a + b : op === 'sub' ? a - b : op === 'mul' ? a * b : op === 'max' ? Math.max(a, b) : op === 'min' ? Math.min(a, b) : op === 'average' ? (a + b) / 2 : b;

/** Clone of the input with the target layer (on the height grid), a copy of its old values and the mask weights. */
function edit(src: Geometry, p: Record<string, any>) {
  const g = src.clone(), h = heightLayer(g), v = ensureLayer(g, p.layer || 'height', h);
  return { g, h, v, old: v.data.slice(), mask: maskOf(g, p.masklayer ?? '', h), nx: h.res[0], nz: h.res[2], hs: h.voxelSize[0] };
}

// ------------------------------------------------------------------------------------ create / noise

defineSop({
  type: 'heightfield', label: 'HeightField', category: CAT, icon: 'heightfield', inputs: 0,
  parms: [P.vec2('size', 'Size', [20, 20]), P.float('gridspacing', 'Grid Spacing', 0.1, { min: 0.001 }), P.vec2('t', 'Center (X, Z)', [0, 0]), P.float('initheight', 'Initial Height', 0), P.float('initmask', 'Initial Mask', 0)],
  help: 'Creates a flat heightfield: two 2D volumes, "height" (world-space heights) and "mask" (0..1), on the XZ plane with square cells of the grid spacing. Layers are volumes with one voxel in Y, so the spreadsheet and volume tools see them. Terrain nodes after it add noise, erode, mask and scatter.',
  cook(_, p) {
    const g = new Geometry();
    g.volumes = [makeLayer('height', p.size, p.gridspacing, p.t, p.initheight), makeLayer('mask', p.size, p.gridspacing, p.t, p.initmask)];
    return g;
  },
});

const noiseDef = (type: string, label: string, isMask: boolean) =>
  defineSop({
    type, label, category: CAT, icon: 'hfnoise', ...IN,
    parms: [
      LAYER(isMask ? 'mask' : 'height'), MASK(isMask ? '' : 'mask'),
      P.menu('mode', 'Noise Type', NOISE_MODES, { menuLabels: NOISE_LABELS }), P.menu('combine', 'Combine', COMBINE, { menuLabels: COMBINE_L, default: isMask ? 'mul' : 'add' }),
      P.float('amp', 'Amplitude', isMask ? 1 : 1.5), P.float('elementsize', 'Element Size', 6, { min: 0.001 }), P.int('octaves', 'Octaves', 5, { min: 1, max: 12 }),
      P.float('rough', 'Roughness', 0.5), P.float('lacunarity', 'Lacunarity', 2.01), P.vec3('offset', 'Offset', [0, 0, 0], { help: 'Moves the pattern; Y moves through the third noise dimension' }),
    ],
    help: isMask
      ? 'Combines fractal noise (mapped to 0..1, contrast from the amplitude) into the mask layer. On an empty mask, Multiply and Minimum start from 1.'
      : 'Adds fractal noise (Perlin fBm, ridged, billow or Worley cells) to the height layer. Element size is the size of the largest features in world units; roughness scales each finer octave. The result is blended by the mask.',
    cook([src], p) {
      const { g, v, old, mask, nx, nz, hs } = edit(src, p), e = Math.max(p.elementsize, 1e-4), [ox, oy, oz] = p.offset;
      const fromOne = isMask && !old.some((x) => x !== 0) && (p.combine === 'mul' || p.combine === 'min');
      for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
        const c = k * nx + i, n = fractal(p.mode, (v.min[0] + (i + 0.5) * hs + ox) / e, oy / e, (v.min[2] + (k + 0.5) * hs + oz) / e, p.octaves, p.rough, p.lacunarity);
        v.data[c] = isMask ? clamp01(comb(p.combine, fromOne ? 1 : old[c], clamp01(0.5 + 0.5 * n * p.amp))) : comb(p.combine, old[c], n * p.amp);
      }
      applyMask(v.data, old, mask);
      return g;
    },
  });
noiseDef('heightfield_noise', 'HeightField Noise', false);
noiseDef('heightfield_masknoise', 'HeightField Mask Noise', true);

// ------------------------------------------------------------------------------------ erosion

const F = (folder: string) => ({ folder });
defineSop({
  type: 'heightfield_erode', label: 'HeightField Erode', category: CAT, icon: 'hferode', ...IN,
  parms: [
    P.int('iterations', 'Iterations', 40, { min: 1 }), MASK(),
    P.toggle('hydro', 'Hydraulic Erosion', true, F('Hydraulic')), P.float('rain', 'Rain per Iteration', 0.01, F('Hydraulic')),
    P.float('capacity', 'Sediment Capacity', 3, F('Hydraulic')), P.float('erodability', 'Erodability', 0.5, F('Hydraulic')),
    P.float('deposition', 'Deposition Rate', 0.3, { max: 1, ...F('Hydraulic') }), P.float('evaporation', 'Evaporation', 0.05, { max: 1, ...F('Hydraulic') }),
    P.toggle('thermal', 'Thermal Erosion', true, F('Thermal')), P.float('talus', 'Talus Angle (deg)', 40, F('Thermal')), P.float('cutrate', 'Cut Rate', 0.3, { max: 1, ...F('Thermal') }),
  ],
  help: 'Erodes the height layer over a number of iterations. Hydraulic: rain collects and flows downhill, picking up sediment where it moves fast and dropping it where it slows, which carves gullies and fills valleys. Thermal (run after the hydraulic pass): slopes steeper than the talus angle crumble downhill. Material is only moved, so the total height is kept. Writes layers flow (0..1, where water ran), sediment (deposited by water), debris (deposited by slumping) and water (what is left). Erosion is scaled by the mask. Water never drains off the borders.',
  cook([src], p) {
    const { g, h, mask, nx, nz, hs } = edit(src, { ...p, layer: 'height' }), H = h.data;
    const set = (name: string, d: ArrayLike<number>) => ensureLayer(g, name, h).data.set(d);
    if (p.hydro) {
      const r = hydraulic(H, nx, nz, p.iterations, { rain: Math.max(0, p.rain), capacity: p.capacity, erode: clamp01(p.erodability), deposit: clamp01(p.deposition), evaporation: clamp01(p.evaporation) }, mask);
      set('flow', r.flow), set('water', r.water), set('sediment', r.change.map((x) => Math.max(0, x)));
    }
    if (p.thermal) set('debris', thermal(H, nx, nz, hs, p.iterations, p.talus, p.cutrate, mask).map((x) => Math.max(0, x)));
    return g;
  },
});

defineSop({
  type: 'heightfield_slump', label: 'HeightField Slump', category: CAT, icon: 'hferode', ...IN,
  parms: [MASK(), P.int('iterations', 'Iterations', 20, { min: 1 }), P.float('talus', 'Repose Angle (deg)', 35), P.float('cutrate', 'Slump Rate', 0.5, { max: 1 })],
  help: 'Lets material on slopes steeper than the repose angle slide downhill until it settles (thermal erosion only). Writes the settled material to the debris layer.',
  cook([src], p) {
    const { g, h, mask, nx, nz, hs } = edit(src, { ...p, layer: 'height' });
    ensureLayer(g, 'debris', h).data.set(thermal(h.data, nx, nz, hs, p.iterations, p.talus, p.cutrate, mask).map((x) => Math.max(0, x)));
    return g;
  },
});

// ------------------------------------------------------------------------------------ filters

defineSop({
  type: 'heightfield_terrace', label: 'HeightField Terrace', category: CAT, icon: 'hfterrace', ...IN,
  parms: [LAYER(), MASK(), P.float('step', 'Step Height', 0.4, { min: 0.001 }), P.float('sharpness', 'Sharpness', 0.7, { min: 0, max: 1 }), P.float('shift', 'Shift', 0)],
  help: 'Cuts the layer into terraces of the step height. Sharpness 0 leaves it unchanged; 1 gives flat steps with vertical walls.',
  cook([src], p) {
    const { g, v, old, mask } = edit(src, p), st = Math.max(p.step, 1e-4), s = Math.min(0.999, Math.max(0, p.sharpness));
    for (let c = 0; c < old.length; c++) {
      const t = (old[c] - p.shift) / st, fl = Math.floor(t);
      v.data[c] = (fl + Math.max(0, (t - fl - s) / (1 - s))) * st + p.shift;
    }
    applyMask(v.data, old, mask);
    return g;
  },
});

const blurDef = (type: string, label: string, isMask: boolean) =>
  defineSop({
    type, label, category: CAT, icon: 'hfblur', ...IN,
    parms: [LAYER(isMask ? 'mask' : 'height'), ...(isMask ? [] : [MASK()]), P.float('radius', 'Radius', 0.3, { min: 0 }), P.int('iterations', 'Iterations', 1, { min: 1 })],
    help: `Blurs the ${isMask ? 'mask' : 'chosen'} layer (three box passes, close to a gaussian of the given radius in world units).`,
    cook([src], p) {
      const { g, v, old, mask, hs } = edit(src, p), r = Math.max(1, Math.round(p.radius / hs));
      convolve(v, new Array(2 * r + 1).fill(1), 3 * Math.max(1, p.iterations));
      applyMask(v.data, old, mask);
      return g;
    },
  });
blurDef('heightfield_blur', 'HeightField Blur', false);
blurDef('heightfield_maskblur', 'HeightField Mask Blur', true);

defineSop({
  type: 'heightfield_clip', label: 'HeightField Clip', category: CAT, icon: 'hfterrace', ...IN,
  parms: [LAYER(), MASK(), P.toggle('clipmin', 'Clip Below', true, { joinNext: true }), P.float('min', 'Minimum', 0), P.toggle('clipmax', 'Clip Above', false, { joinNext: true }), P.float('max', 'Maximum', 1)],
  help: 'Clamps the layer to a minimum and/or maximum value.',
  cook([src], p) {
    const { g, v, old, mask } = edit(src, p);
    for (let c = 0; c < old.length; c++) v.data[c] = Math.min(p.clipmax ? p.max : Infinity, Math.max(p.clipmin ? p.min : -Infinity, old[c]));
    applyMask(v.data, old, mask);
    return g;
  },
});

defineSop({
  type: 'heightfield_remap', label: 'HeightField Remap', category: CAT, icon: 'hfterrace', ...IN,
  parms: [
    LAYER(), MASK(), P.toggle('autorange', 'Use Layer Range as Input', true), P.vec2('inrange', 'Input Range', [0, 1], { hideWhen: (p) => p.autorange }),
    P.vec2('outrange', 'Output Range', [0, 1]), P.ramp('ramp', 'Remap Ramp'),
  ],
  help: 'Maps the layer from the input range (by default its own min..max) through the ramp into the output range.',
  cook([src], p) {
    const { g, v, old, mask } = edit(src, p);
    let [a, b] = p.inrange as number[];
    if (p.autorange) (a = old.reduce((m, x) => Math.min(m, x), Infinity)), (b = old.reduce((m, x) => Math.max(m, x), -Infinity));
    const [o0, o1] = p.outrange as number[], span = b - a || 1;
    for (let c = 0; c < old.length; c++) v.data[c] = o0 + (evalRamp(p.ramp as Ramp, (old[c] - a) / span) as number) * (o1 - o0);
    applyMask(v.data, old, mask);
    return g;
  },
});

defineSop({
  type: 'heightfield_distort', label: 'HeightField Distort by Noise', category: CAT, icon: 'hfnoise', ...IN,
  parms: [
    P.string('layers', 'Layers', '*', { help: 'Layer names to distort (* wildcards)' }), P.float('amp', 'Distortion', 0.8), P.float('elementsize', 'Element Size', 4, { min: 0.001 }),
    P.int('octaves', 'Octaves', 3, { min: 1, max: 10 }), P.float('rough', 'Roughness', 0.5), P.vec3('offset', 'Offset', [0, 0, 0]),
  ],
  help: 'Pushes layers sideways by a noise vector field (distortion in world units), giving folded, swirly features.',
  cook([src], p) {
    const g = src.clone(), h = heightLayer(g), [nx, , nz] = h.res, hs = h.voxelSize[0], e = Math.max(p.elementsize, 1e-4), [ox, oy, oz] = p.offset;
    const X = new Float32Array(nx * nz), Z = new Float32Array(nx * nz);
    for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
      const x = h.min[0] + (i + 0.5) * hs, z = h.min[2] + (k + 0.5) * hs, u = (x + ox) / e, w = (z + oz) / e;
      X[k * nx + i] = x + p.amp * fractal('perlin', u, oy / e, w, p.octaves, p.rough, 2);
      Z[k * nx + i] = z + p.amp * fractal('perlin', u + 41.3, oy / e + 7.7, w - 23.9, p.octaves, p.rough, 2);
    }
    for (const v of hfLayers(g)) {
      if (!nameMatch(v.name, p.layers)) continue;
      const o = v.clone(), on = ensureLayer(g, v.name, h);
      for (let c = 0; c < X.length; c++) on.data[c] = sample2(o, X[c], Z[c]);
    }
    return g;
  },
});

// ------------------------------------------------------------------------------------ masks

/** 1 inside [lo, hi], smooth falloff of width `soft` outside it. */
function band(x: number, lo: number, hi: number, soft: number): number {
  if (soft <= 0) return x >= lo && x <= hi ? 1 : 0;
  const s = (t: number) => { t = clamp01(t); return t * t * (3 - 2 * t); };
  return s((x - lo + soft) / soft) * s((hi + soft - x) / soft);
}

const off = (name: string) => (p: Record<string, any>) => !p[name];
defineSop({
  type: 'heightfield_maskbyfeature', label: 'HeightField Mask by Feature', category: CAT, icon: 'hfmask', ...IN,
  parms: [
    P.string('layer', 'Output Layer', 'mask'), P.string('source', 'Source Layer', 'height'),
    P.menu('combine', 'Combine', ['replace', 'mul', 'add', 'max', 'min'], { menuLabels: ['Replace', 'Multiply', 'Add', 'Maximum', 'Minimum'] }),
    P.float('falloff', 'Falloff', 0.1, { min: 0, help: 'Soft edge outside each range, as a fraction of the range width' }),
    P.toggle('useslope', 'Mask by Slope', true), P.float('minslope', 'Min Slope (deg)', 30, { hideWhen: off('useslope') }), P.float('maxslope', 'Max Slope (deg)', 90, { hideWhen: off('useslope') }),
    P.toggle('useheight', 'Mask by Height', false), P.float('minheight', 'Min Height', 0, { hideWhen: off('useheight') }), P.float('maxheight', 'Max Height', 1, { hideWhen: off('useheight') }),
    P.toggle('usedir', 'Mask by Direction', false), P.float('dir', 'Goal Angle (deg)', 0, { hideWhen: off('usedir'), help: 'Downhill direction to select: 0 = slopes facing +X, 90 = facing +Z' }),
    P.float('spread', 'Spread (deg)', 45, { hideWhen: off('usedir') }),
    P.toggle('usecurv', 'Mask by Curvature', false), P.float('mincurv', 'Min Curvature', 0.5, { hideWhen: off('usecurv'), help: 'Laplacian of the height: positive in valleys and creases, negative on ridges' }),
    P.float('maxcurv', 'Max Curvature', 1000, { hideWhen: off('usecurv') }),
  ],
  help: 'Builds a mask from terrain features of the source layer: slope angle, height, facing direction (aspect) and curvature. Enabled features multiply together; the result is combined into the output layer (clamped to 0..1).',
  cook([src], p) {
    const g = src.clone(), h = heightLayer(g), s = layer(g, p.source || 'height');
    if (!s) throw new Error(`No layer "${p.source}"`);
    const sv = h.clone();
    sv.data = resample2(s, h) as Float32Array<ArrayBuffer>;
    const out = ensureLayer(g, p.layer || 'mask', h), old = out.data.slice(), f = Math.max(0, p.falloff);
    const [gx, gz] = p.useslope || p.usedir ? gradient(sv) : [null, null], lap = p.usecurv ? laplacian(sv) : null;
    for (let c = 0; c < old.length; c++) {
      let m = 1;
      if (gx && gz) {
        const gl = Math.hypot(gx[c], gz[c]);
        if (p.useslope) m *= band((Math.atan(gl) * 180) / Math.PI, p.minslope, p.maxslope, f * (p.maxslope - p.minslope));
        if (p.usedir) {
          const d = Math.abs(((((Math.atan2(-gz[c], -gx[c]) * 180) / Math.PI - p.dir) % 360) + 540) % 360 - 180);
          m *= gl < 1e-6 ? 0 : band(d, 0, p.spread, f * p.spread);
        }
      }
      if (p.useheight) m *= band(sv.data[c], p.minheight, p.maxheight, f * (p.maxheight - p.minheight));
      if (lap) m *= band(lap[c], p.mincurv, p.maxcurv, f * Math.min(p.maxcurv - p.mincurv, 10));
      out.data[c] = clamp01(comb(p.combine, old[c], m));
    }
    return g;
  },
});

const maskOp = (type: string, label: string, help: string, parms: ReturnType<typeof P.float>[], fn: (m: number, p: Record<string, any>) => number) =>
  defineSop({
    type, label, category: CAT, icon: 'hfmask', ...IN, parms: [LAYER('mask'), ...parms], help,
    cook([src], p) {
      const { g, v } = edit(src, p);
      for (let c = 0; c < v.data.length; c++) v.data[c] = fn(v.data[c], p);
      return g;
    },
  });
maskOp('heightfield_maskclear', 'HeightField Mask Clear', 'Sets every cell of the mask layer to a value (0 clears it).', [P.float('value', 'Value', 0)], (_, p) => p.value);
maskOp('heightfield_maskinvert', 'HeightField Mask Invert', 'Inverts the mask layer (1 - mask).', [], (m) => 1 - m);

// ------------------------------------------------------------------------------------ layers

defineSop({
  type: 'heightfield_layer', label: 'HeightField Layer', category: CAT, icon: 'hflayer', inputs: 2, minInputs: 2, inputLabels: ['HeightField A', 'HeightField B'],
  parms: [
    LAYER(), MASK(),
    P.menu('method', 'Method', ['replace', 'add', 'sub', 'mul', 'max', 'min', 'average'], { menuLabels: ['Replace (blend by mask)', 'Add', 'Subtract', 'Multiply', 'Maximum', 'Minimum', 'Average'] }),
  ],
  help: 'Combines a layer of the second heightfield into the first (resampled onto its grid), blended by the mask of the first. Replace with a mask blends B over A where the mask is set.',
  cook([a, b], p) {
    const { g, v, old, mask } = edit(a, p), bl = layer(b, p.layer || 'height');
    if (!bl) throw new Error(`Input 2 has no layer "${p.layer}"`);
    const bd = resample2(bl, v);
    for (let c = 0; c < old.length; c++) v.data[c] = comb(p.method, old[c], bd[c]);
    applyMask(v.data, old, mask);
    return g;
  },
});

defineSop({
  type: 'heightfield_copylayer', label: 'HeightField Copy Layer', category: CAT, icon: 'hflayer', inputs: 2, minInputs: 1, inputLabels: ['HeightField', 'Source HeightField (optional)'],
  parms: [P.string('src', 'Source Layer', 'height'), P.string('dst', 'Destination Layer', 'mask')],
  help: 'Copies a layer into another layer (created if missing). The source comes from the second input when it has that layer, else from the first.',
  cook([a, b], p) {
    const g = a.clone(), h = heightLayer(g), s = layer(b, p.src) ?? layer(g, p.src);
    if (!s) throw new Error(`No layer "${p.src}"`);
    ensureLayer(g, p.dst || 'mask', h).data.set(resample2(s, h));
    return g;
  },
});

defineSop({
  type: 'heightfield_project', label: 'HeightField Project', category: CAT, icon: 'hflayer', inputs: 2, minInputs: 2, inputLabels: ['HeightField', 'Geometry'],
  parms: [LAYER(), P.menu('method', 'Method', ['max', 'min', 'replace'], { menuLabels: ['Maximum', 'Minimum', 'Replace'] }), P.toggle('setmask', 'Write Coverage to Mask', true)],
  help: 'Rasterizes the second input onto the heightfield from above: per cell the highest (Minimum: lowest) surface over its center. Maximum keeps the higher of terrain and geometry, Minimum the lower, Replace takes the geometry. Point-only geometry is stamped into the nearest cells. Optionally writes the covered cells (1) into the mask.',
  cook([a, b], p) {
    const { g, h, v, old } = edit(a, p), r = rasterize(b, h, p.method === 'min');
    const cov = p.setmask ? ensureLayer(g, 'mask', h).data : null;
    for (let c = 0; c < old.length; c++) {
      const hit = !Number.isNaN(r[c]);
      if (cov) cov[c] = hit ? 1 : 0;
      if (hit) v.data[c] = comb(p.method, old[c], r[c]);
    }
    return g;
  },
});

// ------------------------------------------------------------------------------------ scatter / convert / visualize

defineSop({
  type: 'heightfield_scatter', label: 'HeightField Scatter', category: CAT, icon: 'hfscatter', ...IN,
  parms: [
    P.int('npts', 'Point Count', 500, { min: 0 }), P.int('seed', 'Seed', 0), MASK(),
    P.float('pscale', 'Scale', 0.2), P.float('scalevar', 'Scale Variance', 0.3, { min: 0, max: 1 }), P.toggle('alignnormal', 'Up Along Terrain Normal', false),
  ],
  help: 'Scatters points on the terrain surface, with density proportional to the mask (uniform without a mask). Points get pscale (randomized by the variance), up (world Y, or the terrain normal) and N (a random horizontal direction), so Copy to Points stands copies upright with random spin.',
  cook([src], p) {
    const h = heightLayer(src), [nx, , nz] = h.res, hs = h.voxelSize[0], w = maskOf(src, p.masklayer, h), n = nx * nz;
    const cdf = new Float64Array(n);
    let tot = 0;
    for (let c = 0; c < n; c++) cdf[c] = tot += w ? w[c] : 1;
    const g = new Geometry(), P_ = g.P, N: number[] = [], UP: number[] = [], PS: number[] = [], r = rng(p.seed + 1);
    for (let q = 0; tot > 0 && q < p.npts; q++) {
      const t = r() * tot;
      let lo = 0, hi = n - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid] > t) hi = mid; else lo = mid + 1; }
      const x = h.min[0] + ((lo % nx) + r()) * hs, z = h.min[2] + (Math.floor(lo / nx) + r()) * hs, a = r() * Math.PI * 2;
      P_.push(x, sample2(h, x, z), z);
      N.push(Math.sin(a), 0, Math.cos(a));
      if (p.alignnormal) {
        const gx = (sample2(h, x + hs, z) - sample2(h, x - hs, z)) / (2 * hs), gz = (sample2(h, x, z + hs) - sample2(h, x, z - hs)) / (2 * hs), l = Math.hypot(gx, 1, gz);
        UP.push(-gx / l, 1 / l, -gz / l);
      } else UP.push(0, 1, 0);
      PS.push(p.pscale * (1 + p.scalevar * (2 * r() - 1)));
    }
    g.points.N = { size: 3, data: N };
    g.points.up = { size: 3, data: UP };
    g.points.pscale = { size: 1, data: PS };
    return g;
  },
});

defineSop({
  type: 'heightfield_convert', label: 'HeightField Convert', category: CAT, icon: 'heightfield', ...IN, inputLabels: ['HeightField or polygons'],
  parms: [
    P.menu('mode', 'Convert To', ['polygons', 'heightfield'], { menuLabels: ['Polygons', 'HeightField'] }),
    P.float('gridspacing', 'Grid Spacing', 0.1, { min: 0.001, hideWhen: (p) => p.mode !== 'heightfield' }),
  ],
  help: 'Polygons: turns the heightfield into a quad grid through the cell centers (one point per cell); the other layers become point attributes. HeightField: rasterizes polygons from above into a new heightfield covering their XZ bounds (cells not under the mesh get its lowest Y; mask = coverage).',
  cook([src], p) {
    if (p.mode === 'polygons') {
      const g = src.clone();
      g.volumes = g.volumes.filter((v) => !isLayer(v));
      return g.append(toPolygons(heightLayer(src), hfLayers(src)));
    }
    if (!src.numPoints) throw new Error('Input has no geometry');
    const b = src.bbox(), hs = Math.max(p.gridspacing, 1e-4);
    const h = makeLayer('height', [b.max.x - b.min.x + hs, b.max.z - b.min.z + hs], hs, [(b.min.x + b.max.x) / 2, (b.min.z + b.max.z) / 2]);
    const g = new Geometry(), r = rasterize(src, h, false);
    g.volumes = [h];
    const m = ensureLayer(g, 'mask', h).data;
    for (let c = 0; c < r.length; c++) (h.data[c] = Number.isNaN(r[c]) ? b.min.y : r[c]), (m[c] = Number.isNaN(r[c]) ? 0 : 1);
    return g;
  },
});

const TERRAIN: Ramp = { color: true, keys: [{ t: 0, v: [0.16, 0.3, 0.14] }, { t: 0.45, v: [0.45, 0.42, 0.3] }, { t: 0.75, v: [0.55, 0.5, 0.46] }, { t: 1, v: [0.95, 0.95, 0.97] }] };
defineSop({
  type: 'heightfield_visualize', label: 'HeightField Visualize', category: CAT, icon: 'heightfield', ...IN,
  parms: [
    P.string('layer', 'Color by Layer', 'height'), P.ramp('ramp', 'Color Ramp', true, { default: TERRAIN }),
    P.toggle('autorange', 'Auto Range', true), P.vec2('range', 'Range', [0, 1], { hideWhen: (p) => p.autorange }), P.toggle('showmask', 'Tint Mask Red', true),
  ],
  help: 'Sets how the Scene View colors the terrain: a layer mapped through the color ramp (over the layer\'s own range, or the given one), optionally with the mask tinted red. Stored in the detail attribute hf_vis; geometry is unchanged.',
  cook([src], p) {
    const g = src.clone();
    g.detail.hf_vis = { layer: p.layer, ramp: p.ramp, range: p.autorange ? null : [...p.range], mask: p.showmask };
    return g;
  },
});

// ------------------------------------------------------------------------------------ icons, shelf, example

const TER = '#b6d88a';
registerIcon('heightfield', '<path d="M2 17l5-6 4 3 5-7 6 10z"/><path d="M2 20h20" stroke-dasharray="2 2"/>', TER);
registerIcon('hfnoise', '<path d="M2 15l3-3 2 2 3-5 2 3 3-4 2 3 2-2 3 4"/><path d="M2 20h20"/>', TER);
registerIcon('hferode', '<path d="M2 18l6-10 4 5 3-3 7 8z"/><path d="M9 11c1 3 0 5 2 7M14 12c0 2 1 4 0 6" stroke-dasharray="1.5 1.5"/>', TER);
registerIcon('hfterrace', '<path d="M2 20h4v-4h4v-4h4V8h4V4h4"/>', TER);
registerIcon('hfblur', '<path d="M2 17c4-1 5-8 10-8s6 7 10 8"/><path d="M2 20h20" stroke-dasharray="2 2"/>', TER);
registerIcon('hfmask', '<path d="M2 18l6-9 4 5 3-3 7 7z"/><path d="M8 9l4 5 3-3 2 2" stroke="#ff6b6b"/>', TER);
registerIcon('hflayer', '<path d="M3 9l9-4 9 4-9 4z"/><path d="M3 14l9 4 9-4"/>', TER);
registerIcon('hfscatter', '<path d="M2 19l6-6 4 3 5-5 5 8z"/><path d="M8 10V7M13 13v-3M17 8V5"/>', TER);

const terrainTool = (label: string, type: string, icon: string, create = false) =>
  registerShelfTool({ shelf: 'Terrain FX', label, icon, requires: 'sop/' + type, run: (app) => void (create ? createSop(app, type) : appendToObject(app, type)) });
terrainTool('HeightField', 'heightfield', 'heightfield', true);
terrainTool('Noise', 'heightfield_noise', 'hfnoise');
terrainTool('Distort', 'heightfield_distort', 'hfnoise');
terrainTool('Erode', 'heightfield_erode', 'hferode');
terrainTool('Terrace', 'heightfield_terrace', 'hfterrace');
terrainTool('Mask by Feature', 'heightfield_maskbyfeature', 'hfmask');
terrainTool('Mask Noise', 'heightfield_masknoise', 'hfmask');
terrainTool('Scatter', 'heightfield_scatter', 'hfscatter');
terrainTool('Convert to Polygons', 'heightfield_convert', 'heightfield');
terrainTool('Visualize', 'heightfield_visualize', 'heightfield');

examples['Eroded terrain'] = (s) =>
  buildObject(s, 'terrain', {
    heightfield1: { type: 'heightfield', x: 0, y: 0, parms: { size: [16, 16], gridspacing: 0.08 } },
    noise1: { type: 'heightfield_noise', x: 0, y: 70, parms: { mode: 'ridged', amp: 1.6, elementsize: 7, octaves: 6 }, inputs: ['heightfield1'] },
    erode1: { type: 'heightfield_erode', x: 0, y: 140, parms: { iterations: 50 }, inputs: ['noise1'] },
    flat_areas: { type: 'heightfield_maskbyfeature', x: 0, y: 210, parms: { minslope: 0, maxslope: 18, falloff: 0.3 }, inputs: ['erode1'] },
    scatter1: { type: 'heightfield_scatter', x: 200, y: 280, parms: { npts: 400, pscale: 0.22, seed: 3 }, inputs: ['flat_areas'] },
    tree: { type: 'tube', x: 400, y: 210, parms: { rad1: 0, rad2: 0.32, height: 1.1, t: [0, 0.55, 0], cols: 7, rows: 2 } },
    tree_color: { type: 'color', x: 400, y: 280, parms: { color: [0.12, 0.38, 0.14] }, inputs: ['tree'] },
    copytopoints1: { type: 'copytopoints', x: 300, y: 350, inputs: ['tree_color', 'scatter1'] },
    merge1: { type: 'merge', x: 100, y: 420, inputs: ['flat_areas', 'copytopoints1'] },
  });
