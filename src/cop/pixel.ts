// Per-pixel COP operations with two backends: a WebGL2 fragment shader (browser) and a JS loop (fallback; Node tests).
// On the GPU a node returns a lazy PixelImage. Reading its `data` renders it, and chains of per-pixel nodes are fused
// into one shader pass (one GLSL function per node), so intermediate results never leave the GPU.
import { GLSL_LIB } from './fn.ts';
import { resample, type Image } from './image.ts';

export type PixelFn = (d: Float32Array, k: number, u: number, v: number) => void;

export interface PixelOp {
  /** GLSL statements of `vec4 F(vec2 uv, vec4 A, vec4 B, …)` returning the output pixel; uv is 0..1 with v up, `res` the output size. */
  glsl: string;
  /** Uniforms visible in glsl by name: numbers are floats, arrays vec2..vec4. */
  u?: Record<string, number | number[]>;
  /** Lookup tables visible in glsl as `lut0`, `lut1`… (n×1 RGBA, see lutAt). */
  luts?: Float32Array[];
  /** CPU path: binds the input arrays (null for missing inputs) and returns the per-pixel function writing d[k..k+3]. */
  cpu(ins: (Float32Array | null)[]): PixelFn;
}

/** Composite View toggle: per-pixel nodes run on the GPU when WebGL2 is available. */
export const copSettings = { gpu: true };

/** A per-pixel result that is computed when `data` is first read (GPU, falling back to the CPU). */
export class PixelImage implements Image {
  width: number;
  height: number;
  op: PixelOp;
  ins: (Image | null)[];
  cached: Float32Array | null = null;
  tex: WebGLTexture | null = null;
  constructor(width: number, height: number, op: PixelOp, ins: (Image | null)[]) {
    this.width = width;
    this.height = height;
    this.op = op;
    this.ins = ins;
  }
  get data(): Float32Array {
    return (this.cached ??= gpuRead(this) ?? cpuRun(this.width, this.height, this.op, this.ins));
  }
}

function cpuRun(w: number, h: number, op: PixelOp, ins: (Image | null)[]): Float32Array {
  const d = new Float32Array(w * h * 4), f = op.cpu(ins.map((i) => i?.data ?? null));
  for (let y = 0, k = 0; y < h; y++) {
    const v = 1 - (y + 0.5) / h;
    for (let x = 0; x < w; x++, k += 4) f(d, k, (x + 0.5) / w, v);
  }
  return d;
}

/** Runs a per-pixel op; inputs are resized to the output size (default: the first connected input's). */
export function pixel(ins: (Image | null)[], op: PixelOp, w?: number, h?: number): Image {
  const first = ins.find((i) => i);
  w ??= first?.width ?? 1;
  h ??= first?.height ?? 1;
  // shortcut: inputs of another size are resized on the CPU (reading a GPU input back first); sample in the shader if that gets slow
  const rs = ins.map((i) => (i ? resample(i, w, h) : null));
  if (copSettings.gpu && gpuAvailable() && Math.max(w, h) <= maxSize) return new PixelImage(w, h, op, rs);
  return { width: w, height: h, data: cpuRun(w, h, op, rs) };
}

// ------------------------------------------------------------------------------- WebGL2 backend

type GL = WebGL2RenderingContext;
type Prog = { prog: WebGLProgram; locs: Map<string, WebGLUniformLocation | null> };
let gl: GL | null | undefined;
let fbo: WebGLFramebuffer | null = null;
let maxSize = 0;
const progs = new Map<string, Prog>();
const uploads = new WeakMap<object, WebGLTexture>();
const gc = typeof FinalizationRegistry === 'undefined' ? null : new FinalizationRegistry<WebGLTexture>((t) => gl?.deleteTexture(t));
const warned = new Set<string>();

function context(): GL | null {
  if (gl !== undefined) return gl;
  gl = null;
  try {
    if (typeof OffscreenCanvas === 'undefined') return null;
    const g = new OffscreenCanvas(1, 1).getContext('webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
    if (!g?.getExtension('EXT_color_buffer_float')) return null;
    fbo = g.createFramebuffer();
    maxSize = g.getParameter(g.MAX_TEXTURE_SIZE);
    gl = g;
  } catch {
    gl = null;
  }
  return gl;
}
export const gpuAvailable = (): boolean => !!context() && !gl!.isContextLost();

function texture(g: GL, w: number, h: number, data: Float32Array | null): WebGLTexture {
  const t = g.createTexture()!;
  g.bindTexture(g.TEXTURE_2D, t);
  for (const [k, v] of [[g.TEXTURE_MIN_FILTER, g.NEAREST], [g.TEXTURE_MAG_FILTER, g.NEAREST], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, v);
  g.texImage2D(g.TEXTURE_2D, 0, g.RGBA32F, w, h, 0, g.RGBA, g.FLOAT, data);
  g.bindTexture(g.TEXTURE_2D, null);
  return t;
}

/** Texture of an input image: a rendered (or still lazy) PixelImage, or a CPU image uploaded once. */
function leafTexture(g: GL, img: Image): WebGLTexture {
  if (img instanceof PixelImage && (img.tex || !img.cached)) return img.tex ?? render(g, img);
  let t = uploads.get(img);
  if (!t) {
    uploads.set(img, (t = texture(g, img.width, img.height, img.data)));
    gc?.register(img, t);
  }
  return t;
}

const VS = '#version 300 es\nvoid main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0); }';
const glslType = (v: number | number[]) => (typeof v === 'number' ? 'float' : `vec${v.length}`);
// shortcut: fusion stops at these limits (remaining inputs are rendered to textures first), and an upstream node shared by
// two consumers is recomputed in each fused pass unless it was already rendered; add consumer counting if that gets costly
const MAX_OPS = 16, MAX_UNITS = 10;

function program(g: GL, src: string): Prog {
  let p = progs.get(src);
  if (p) {
    progs.delete(src); // LRU order
    progs.set(src, p);
    return p;
  }
  const sh = (type: number, s: string) => { const o = g.createShader(type)!; g.shaderSource(o, s); g.compileShader(o); return o; };
  const vs = sh(g.VERTEX_SHADER, VS), fs = sh(g.FRAGMENT_SHADER, src), prog = g.createProgram()!;
  g.attachShader(prog, vs);
  g.attachShader(prog, fs);
  g.linkProgram(prog);
  const log = g.getProgramParameter(prog, g.LINK_STATUS) ? '' : g.getShaderInfoLog(fs) || g.getProgramInfoLog(prog) || 'link failed';
  g.deleteShader(vs);
  g.deleteShader(fs);
  if (log) {
    g.deleteProgram(prog);
    throw new Error(`COP shader: ${log}`);
  }
  progs.set(src, (p = { prog, locs: new Map() }));
  if (progs.size > 64) {
    const [k, old] = progs.entries().next().value!;
    g.deleteProgram(old.prog);
    progs.delete(k);
  }
  return p;
}

/** Renders a PixelImage (fusing its lazy per-pixel inputs) into a new float texture, kept on the image. */
function render(g: GL, root: PixelImage): WebGLTexture {
  const fns = new Map<string, string>(), decl: string[] = [], body: string[] = [], ids = new Map<Image, string>();
  const ops: PixelImage[] = [], leaves: Image[] = [];
  let units = 0;
  const visit = (img: Image | null): string => {
    if (!img) return 'vec4(0.0)';
    let id = ids.get(img);
    if (id) return id;
    if (img instanceof PixelImage && !img.tex && !img.cached && (img === root || (ops.length < MAX_OPS && units < MAX_UNITS))) {
      const args = img.ins.map(visit), i = ops.push(img) - 1, u = Object.entries(img.op.u ?? {}), luts = img.op.luts ?? [];
      const params = ['vec2 uv', ...img.ins.map((_, j) => `vec4 ${'ABCD'[j]}`), ...u.map(([k, v]) => `${glslType(v)} ${k}`), ...luts.map((_, j) => `sampler2D lut${j}`)];
      const fn = `(${params.join(', ')}) {\n${img.op.glsl}\n}`;
      if (!fns.has(fn)) fns.set(fn, `f${fns.size}`);
      u.forEach(([k, v]) => decl.push(`uniform ${glslType(v)} u${i}_${k};`));
      luts.forEach((_, j) => decl.push(`uniform sampler2D u${i}_l${j};`));
      units += luts.length;
      const call = ['uv', ...args, ...u.map(([k]) => `u${i}_${k}`), ...luts.map((_, j) => `u${i}_l${j}`)];
      body.push(`  vec4 v${i} = ${fns.get(fn)}(${call.join(', ')});`);
      id = `v${i}`;
    } else {
      decl.push(`uniform sampler2D t${leaves.length};`);
      id = `texelFetch(t${leaves.length}, P, 0)`;
      leaves.push(img);
      units++;
    }
    ids.set(img, id);
    return id;
  };
  const out = visit(root);
  const src = [
    '#version 300 es', 'precision highp float; precision highp int; precision highp sampler2D;', 'uniform vec2 res;', ...decl, GLSL_LIB,
    ...[...fns].map(([fn, name]) => `vec4 ${name}${fn}`),
    'out vec4 fragColor;', 'void main() {', '  ivec2 P = ivec2(gl_FragCoord.xy);', '  vec2 uv = vec2(gl_FragCoord.x / res.x, 1.0 - gl_FragCoord.y / res.y);',
    ...body, `  fragColor = ${out};`, '}',
  ].join('\n');

  // textures are created (and inputs rendered) before anything is bound: texture() changes the active unit's binding
  const leafTex = leaves.map((l) => leafTexture(g, l));
  const luts = ops.flatMap((img, i) => (img.op.luts ?? []).map((lut, j): [string, WebGLTexture] => [`u${i}_l${j}`, texture(g, lut.length / 4, 1, lut)]));
  const p = program(g, src), { width: w, height: h } = root, tex = texture(g, w, h, null);
  const loc = (name: string) => {
    let l = p.locs.get(name);
    if (l === undefined) p.locs.set(name, (l = g.getUniformLocation(p.prog, name)));
    return l;
  };
  g.bindFramebuffer(g.FRAMEBUFFER, fbo);
  g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
  g.viewport(0, 0, w, h);
  g.useProgram(p.prog);
  g.uniform2f(loc('res'), w, h);
  let unit = 0;
  const bind = (name: string, t: WebGLTexture) => {
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(g.TEXTURE_2D, t);
    g.uniform1i(loc(name), unit++);
  };
  leafTex.forEach((t, j) => bind(`t${j}`, t));
  luts.forEach(([name, t]) => bind(name, t));
  ops.forEach((img, i) => {
    for (const [k, v] of Object.entries(img.op.u ?? {})) {
      const l = loc(`u${i}_${k}`);
      if (typeof v === 'number') g.uniform1f(l, v);
      else if (v.length === 2) g.uniform2fv(l, v);
      else if (v.length === 3) g.uniform3fv(l, v);
      else g.uniform4fv(l, v);
    }
  });
  g.drawArrays(g.TRIANGLES, 0, 3);
  luts.forEach(([, t]) => g.deleteTexture(t));
  root.tex = tex;
  gc?.register(root, tex);
  return tex;
}

/** GPU result of a PixelImage, or null (no WebGL2, or the pass failed and the caller falls back to the CPU). */
function gpuRead(img: PixelImage): Float32Array | null {
  const g = context();
  if (!g || g.isContextLost()) return null;
  try {
    // shortcut: synchronous readPixels stalls the pipeline (Chrome logs a performance warning); use a pixel buffer + fence if it matters
    const tex = img.tex ?? render(g, img), out = new Float32Array(img.width * img.height * 4);
    g.bindFramebuffer(g.FRAMEBUFFER, fbo);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
    g.readPixels(0, 0, img.width, img.height, g.RGBA, g.FLOAT, out);
    return out;
  } catch (e) {
    const msg = (e as Error).message;
    if (!warned.has(msg)) console.warn('COP GPU pass failed, using the CPU:', (warned.add(msg), msg));
    return null;
  }
}
