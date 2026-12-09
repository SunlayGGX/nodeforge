// Render buffers shared by the CPU and GPU engines: float AOVs, the à-trous denoiser and display (ACES tonemap + sRGB). No DOM.

export type AovName = 'beauty' | 'albedo' | 'normal' | 'depth';
export const AOVS: AovName[] = ['beauty', 'albedo', 'normal', 'depth'];
/** Per-pixel sums over samples, 4 floats per pixel, top row first: beauty rgb + sample count, albedo rgb + 0, normal xyz + depth. */
export type Frame = { w: number; h: number; beauty: Float32Array; albedo: Float32Array; aux: Float32Array };

export const newFrame = (w: number, h: number): Frame => ({ w, h, beauty: new Float32Array(w * h * 4), albedo: new Float32Array(w * h * 4), aux: new Float32Array(w * h * 4) });

/** ACES filmic fit, then sRGB encoding, for one linear channel value; returns 0..255. */
export function display(x: number): number {
  const y = Math.min(1, Math.max(0, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));
  return 255 * srgb(y);
}
const srgb = (y: number) => (y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055);

/** Per-pixel average of an AOV as 3 floats per pixel (depth is repeated in all three). */
export function aovImage(f: Frame, aov: AovName): Float32Array {
  const n = f.w * f.h, out = new Float32Array(n * 3), src = aov === 'beauty' ? f.beauty : aov === 'albedo' ? f.albedo : f.aux;
  for (let i = 0; i < n; i++) {
    const c = f.beauty[i * 4 + 3];
    if (!c) continue;
    for (let k = 0; k < 3; k++) out[i * 3 + k] = src[i * 4 + (aov === 'depth' ? 3 : k)] / c;
  }
  return out;
}

const KERNEL = [1 / 16, 1 / 4, 3 / 8, 1 / 4, 1 / 16];

/**
 * Edge-avoiding à-trous wavelet filter (Dammertz et al. 2010) on the albedo-demodulated color, with edge stops from
 * albedo, normal and color. 3 floats per pixel in and out.
 */
export function denoise(color: Float32Array, albedo: Float32Array, nrm: Float32Array, w: number, h: number, iterations = 5): Float32Array {
  const n = w * h, SA = 1 / 0.02, SC = 1 / 0.5; // inverse squared widths of the albedo and color stops
  let cur = new Float32Array(n * 3), nxt = new Float32Array(n * 3);
  const dm = (i: number, k: number) => Math.max(albedo[i * 3 + k], 0.02);
  // unit guide normals; short averages (background, volumes, mixed edge pixels) become 0 = "no surface"
  const normal = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i += 3) {
    const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]);
    if (l > 0.1) for (let k = 0; k < 3; k++) normal[i + k] = nrm[i + k] / l;
  }
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) cur[i * 3 + k] = color[i * 3 + k] / dm(i, k);
  for (let it = 0, step = 1; it < iterations; it++, step *= 2) {
    const sc = SC * step; // the color stop tightens as the filter widens
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = y * w + x, p3 = p * 3;
        const cr = cur[p3], cg = cur[p3 + 1], cb = cur[p3 + 2], lp = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
        const ar = albedo[p3], ag = albedo[p3 + 1], ab = albedo[p3 + 2], nr = normal[p3], ng = normal[p3 + 1], nb = normal[p3 + 2];
        const bgP = !(nr || ng || nb);
        let sr = 0, sg = 0, sb = 0, sw = 0;
        for (let j = -2; j <= 2; j++) {
          const qy = y + j * step;
          if (qy < 0 || qy >= h) continue;
          for (let i = -2; i <= 2; i++) {
            const qx = x + i * step;
            if (qx < 0 || qx >= w) continue;
            const q3 = (qy * w + qx) * 3;
            const qn = nr * normal[q3] + ng * normal[q3 + 1] + nb * normal[q3 + 2];
            const bgQ = !(normal[q3] || normal[q3 + 1] || normal[q3 + 2]);
            const wn = bgP && bgQ ? 1 : qn > 0 ? qn ** 32 : 0;
            if (wn < 1e-4) continue;
            const da = (ar - albedo[q3]) ** 2 + (ag - albedo[q3 + 1]) ** 2 + (ab - albedo[q3 + 2]) ** 2;
            const dc = (cr - cur[q3]) ** 2 + (cg - cur[q3 + 1]) ** 2 + (cb - cur[q3 + 2]) ** 2;
            const wt = KERNEL[i + 2] * KERNEL[j + 2] * wn * Math.exp(-da * SA - (dc * sc) / (lp * lp + 1e-3));
            sr += cur[q3] * wt, sg += cur[q3 + 1] * wt, sb += cur[q3 + 2] * wt, sw += wt;
          }
        }
        // the center tap always has weight KERNEL[2]², so sw > 0
        nxt[p3] = sr / sw, nxt[p3 + 1] = sg / sw, nxt[p3 + 2] = sb / sw;
      }
    [cur, nxt] = [nxt, cur];
  }
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) cur[i * 3 + k] *= dm(i, k);
  return cur;
}

/** RGBA8 image of a frame's AOV: beauty is tonemapped (optionally denoised), normals map to 0.5 + n/2, depth to 0..max. */
export function develop(f: Frame, aov: AovName = 'beauty', o: { denoise?: boolean; exposure?: number } = {}): Uint8ClampedArray {
  const n = f.w * f.h, out = new Uint8ClampedArray(n * 4);
  let img = aovImage(f, aov);
  if (aov === 'beauty' && o.denoise) img = denoise(img, aovImage(f, 'albedo'), aovImage(f, 'normal'), f.w, f.h);
  let maxZ = 0;
  if (aov === 'depth') for (let i = 0; i < n; i++) maxZ = Math.max(maxZ, img[i * 3]);
  const k = 2 ** (o.exposure ?? 0);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const v = img[i * 3 + c];
      out[i * 4 + c] = aov === 'beauty' ? display(v * k) : aov === 'albedo' ? 255 * srgb(Math.min(1, Math.max(0, v)))
        : aov === 'normal' ? (img[i * 3] || img[i * 3 + 1] || img[i * 3 + 2] ? 255 * (0.5 + v / 2) : 0) : maxZ ? (255 * v) / maxZ : 0;
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}
