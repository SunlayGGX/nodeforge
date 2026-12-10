// Image buffers of the COP pack: linear, premultiplied RGBA floats; row 0 is the top row.
export type Image = { width: number; height: number; data: Float32Array };

export const newImage = (width: number, height: number): Image => ({ width, height, data: new Float32Array(width * height * 4) });
/** Duck-typed check that does not read `data` (reading it would evaluate a lazy GPU image). */
export const isImage = (v: unknown): v is Image => !!v && typeof (v as Image).width === 'number' && typeof (v as Image).height === 'number';

export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
export const frac = (v: number) => v - Math.floor(v);
export const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** What lies outside the image: transparent, the edge pixels, a repeat, or a mirrored repeat. */
export type Wrap = 'none' | 'clamp' | 'repeat' | 'mirror';
export const WRAPS: Wrap[] = ['none', 'clamp', 'repeat', 'mirror'];
export const WRAP_LABELS = ['Transparent', 'Clamp to Edge', 'Repeat', 'Mirror'];

/** Maps a pixel index into 0..n-1; -1 when it falls outside with 'none'. */
export function wrapIndex(i: number, n: number, mode: Wrap): number {
  if (i >= 0 && i < n) return i;
  if (mode === 'none') return -1;
  if (mode === 'clamp') return i < 0 ? 0 : n - 1;
  if (mode === 'repeat') return ((i % n) + n) % n;
  const m = ((i % (2 * n)) + 2 * n) % (2 * n);
  return m < n ? m : 2 * n - 1 - m;
}

/** Bilinear sampler at pixel coords (pixel centers on integers) writing out[o..o+3]. */
export function sampler(img: Image, wrap: Wrap = 'clamp'): (x: number, y: number, out: Float32Array, o: number) => void {
  const { width: w, height: h, data } = img;
  return (x, y, out, o) => {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 2; i++) {
        const wt = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
        if (!wt) continue;
        const px = wrapIndex(x0 + i, w, wrap), py = wrapIndex(y0 + j, h, wrap);
        if (px < 0 || py < 0) continue;
        const k = (py * w + px) * 4;
        for (let c = 0; c < 4; c++) out[o + c] += data[k + c] * wt;
      }
  };
}

/** One bilinear sample (see `sampler`; use that in loops). `zero` = transparent outside (old signature). */
export function sample(img: Image, x: number, y: number, out: Float32Array, o: number, wrap: Wrap | boolean = 'clamp'): void {
  sampler(img, wrap === true ? 'none' : wrap === false ? 'clamp' : wrap)(x, y, out, o);
}

/** Bilinear resize (returns `img` itself when the size already matches). */
export function resample(img: Image, w: number, h: number): Image {
  if (img.width === w && img.height === h) return img;
  // shortcut: plain bilinear, aliases when shrinking a lot; add a box prefilter if that matters
  const out = newImage(w, h), sx = img.width / w, sy = img.height / h, s = sampler(img);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) s((x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5, out.data, (y * w + x) * 4);
  return out;
}

/** Fills a new image from f(x, y, out, o) per pixel (pixel coordinates, row 0 on top). */
export function build(w: number, h: number, f: (x: number, y: number, out: Float32Array, o: number) => void): Image {
  const img = newImage(w, h);
  for (let y = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++, o += 4) f(x, y, img.data, o);
  return img;
}

/** 1D convolution along x or y (edges repeat). */
function convolve1D(src: Float32Array, w: number, h: number, k: Float32Array, horiz: boolean): Float32Array {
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

/** Separable blur: gaussian (size = 3 sigma) or box (size = radius), in pixels. Returns `src` when size < 1. */
export function blurImage(src: Image, size: number, type = 'gaussian', horiz = true, vert = true): Image {
  const r = type === 'box' ? Math.round(size) : Math.ceil(size);
  if (r < 1 || (!horiz && !vert)) return src;
  // shortcut: direct convolution, O(radius) per pixel; switch to running sums / GPU passes if large radii get slow
  const k = new Float32Array(2 * r + 1), sigma = size / 3;
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += k[i + r] = type === 'box' ? 1 : Math.exp((-i * i) / (2 * sigma * sigma));
  k.forEach((v, i) => (k[i] = v / sum));
  let d = src.data;
  if (horiz) d = convolve1D(d, src.width, src.height, k, true);
  if (vert) d = convolve1D(d, src.width, src.height, k, false);
  return { width: src.width, height: src.height, data: d };
}
