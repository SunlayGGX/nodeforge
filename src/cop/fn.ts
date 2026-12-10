// Pixel math shared by the CPU and GPU paths: each JS function has a GLSL twin in GLSL_LIB below, and the
// browser check (src/cop/check.ts) compares the two. Keep them in step.
import { clamp, frac } from './image.ts';

/** Integer hash of a lattice cell and seed, in [0, 1). Bit-exact on the GPU (uint math). */
export function hash3(x: number, y: number, s: number): number {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(s, 0xcb1ab31f);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 8) / 16777216;
}

/** Worley F1 distance (2D cells; feature points wobble with z for animation). */
export function worley(x: number, y: number, z: number, seed: number): number {
  const cx = Math.floor(x), cy = Math.floor(y);
  let best = 9;
  for (let j = -1; j <= 1; j++)
    for (let i = -1; i <= 1; i++) {
      const gx = cx + i, gy = cy + j;
      const fx = gx + 0.5 + 0.45 * Math.sin(z + 6.2832 * hash3(gx, gy, seed)), fy = gy + 0.5 + 0.45 * Math.sin(z + 6.2832 * hash3(gx, gy, seed + 7919));
      best = Math.min(best, Math.hypot(x - fx, y - fy));
    }
  return best;
}

export function rgb2hsv(r: number, g: number, b: number): number[] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const h = d <= 0 ? 0 : mx === r ? frac((g - b) / d / 6) : mx === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6;
  return [h, mx > 0 ? d / mx : 0, mx];
}
export function hsv2rgb(h: number, s: number, v: number): number[] {
  const f = (n: number) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}

/** Exact signed distance to a star with `n` points, outer radius R and inner radius ri (a point up). ri = R cos(pi/n) gives a regular polygon. */
export function sdStar(x: number, y: number, R: number, n: number, ri: number): number {
  const an = Math.PI / n, l = Math.hypot(x, y), t = x === 0 && y === 0 ? 0 : Math.atan2(x, y);
  const bn = t - 2 * an * Math.floor(t / (2 * an)) - an;
  const px = l * Math.cos(bn) - ri, py = l * Math.abs(Math.sin(bn)), bx = R * Math.cos(an) - ri, by = R * Math.sin(an);
  const hh = clamp((px * bx + py * by) / (bx * bx + by * by), 0, 1), d = Math.hypot(px - bx * hh, py - by * hh);
  return bx * py - by * px > 0 ? -d : d;
}

/** Signed distance to a box with half size (bx, by) and corner radius r. */
export function sdBox(x: number, y: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(x) - bx + r, qy = Math.abs(y) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Linear lookup of channel c in an n×1 RGBA table at t in 0..1 (clamped). */
export function lutAt(l: Float32Array, t: number, c: number): number {
  const n = l.length / 4 - 1, x = clamp(t, 0, 1) * n, i = Math.floor(x), j = Math.min(i + 1, n), f = x - i;
  return l[i * 4 + c] * (1 - f) + l[j * 4 + c] * f;
}

/** Positive values to the power ig (negative ones pass through, as pow would give NaN). */
export const gammaPos = (v: number, ig: number) => (v > 0 ? v ** ig : v);

/** Separable blend modes on un-premultiplied colors (b = background, s = foreground), W3C compositing definitions. */
export const BLEND_MODES: Record<string, [glsl: string, js: (b: number, s: number) => number]> = {
  normal: ['s', (_b, s) => s],
  add: ['b + s', (b, s) => b + s],
  subtract: ['b - s', (b, s) => b - s],
  multiply: ['b * s', (b, s) => b * s],
  screen: ['b + s - b * s', (b, s) => b + s - b * s],
  overlay: ['mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), greaterThan(b, vec3(0.5)))', (b, s) => (b <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s))],
  softlight: ['softLight(b, s)', (b, s) => {
    if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
    const D = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(Math.max(b, 0));
    return b + (2 * s - 1) * (D - b);
  }],
  difference: ['abs(b - s)', (b, s) => Math.abs(b - s)],
  min: ['min(b, s)', (b, s) => Math.min(b, s)],
  max: ['max(b, s)', (b, s) => Math.max(b, s)],
};

// Ken Perlin's permutation table, as used by three's ImprovedNoise (core noise3): the GPU noise must match it.
const PERM = [151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225, 140, 36, 103, 30, 69, 142, 8, 99, 37, 240, 21, 10,
  23, 190, 6, 148, 247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32, 57, 177, 33, 88, 237, 149, 56, 87,
  174, 20, 125, 136, 171, 168, 68, 175, 74, 165, 71, 134, 139, 48, 27, 166, 77, 146, 158, 231, 83, 111, 229, 122, 60, 211,
  133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54, 65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208,
  89, 18, 169, 200, 196, 135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173, 186, 3, 64, 52, 217, 226, 250, 124, 123, 5,
  202, 38, 147, 118, 126, 255, 82, 85, 212, 207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213, 119,
  248, 152, 2, 44, 154, 163, 70, 221, 153, 101, 155, 167, 43, 172, 9, 129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232,
  178, 185, 112, 104, 218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241, 81, 51, 145, 235, 249,
  14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157, 184, 84, 204, 176, 115, 121, 50, 45, 127, 4, 150, 254, 138, 236, 205,
  93, 222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180];

export const GLSL_LIB = /* glsl */ `
const int PERM[256] = int[256](${PERM.join(',')});
int perm(int i) { return PERM[i & 255]; }
float fade(float t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
float grad(int h, float x, float y, float z) {
  h &= 15;
  float u = h < 8 ? x : y, v = h < 4 ? y : (h == 12 || h == 14 ? x : z);
  return ((h & 1) == 0 ? u : -u) + ((h & 2) == 0 ? v : -v);
}
float noise3(vec3 p) {
  vec3 f = floor(p); ivec3 I = ivec3(f) & 255; p -= f;
  float u = fade(p.x), v = fade(p.y), w = fade(p.z);
  int A = perm(I.x) + I.y, AA = perm(A) + I.z, AB = perm(A + 1) + I.z, B = perm(I.x + 1) + I.y, BA = perm(B) + I.z, BB = perm(B + 1) + I.z;
  return mix(mix(mix(grad(perm(AA), p.x, p.y, p.z), grad(perm(BA), p.x - 1.0, p.y, p.z), u),
                 mix(grad(perm(AB), p.x, p.y - 1.0, p.z), grad(perm(BB), p.x - 1.0, p.y - 1.0, p.z), u), v),
             mix(mix(grad(perm(AA + 1), p.x, p.y, p.z - 1.0), grad(perm(BA + 1), p.x - 1.0, p.y, p.z - 1.0), u),
                 mix(grad(perm(AB + 1), p.x, p.y - 1.0, p.z - 1.0), grad(perm(BB + 1), p.x - 1.0, p.y - 1.0, p.z - 1.0), u), v), w);
}
float hash3(int x, int y, int s) {
  uint h = uint(x) * 0x8da6b343u ^ uint(y) * 0xd8163841u ^ uint(s) * 0xcb1ab31fu;
  h = (h ^ (h >> 16)) * 0x7feb352du;
  h = (h ^ (h >> 15)) * 0x846ca68bu;
  h ^= h >> 16;
  return float(h >> 8) / 16777216.0;
}
float worley(vec2 p, float z, int seed) {
  vec2 c = floor(p); float best = 9.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 g = c + vec2(i, j); int gx = int(g.x), gy = int(g.y);
    vec2 f = g + 0.5 + 0.45 * sin(z + 6.2832 * vec2(hash3(gx, gy, seed), hash3(gx, gy, seed + 7919)));
    best = min(best, length(p - f));
  }
  return best;
}
vec3 rgb2hsv(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), d = mx - mn;
  float h = d <= 0.0 ? 0.0 : mx == c.r ? fract((c.g - c.b) / d / 6.0) : mx == c.g ? ((c.b - c.r) / d + 2.0) / 6.0 : ((c.r - c.g) / d + 4.0) / 6.0;
  return vec3(h, mx > 0.0 ? d / mx : 0.0, mx);
}
vec3 hsv2rgb(vec3 c) {
  vec3 k = mod(vec3(5.0, 3.0, 1.0) + c.x * 6.0, 6.0);
  return c.z - c.z * c.y * max(vec3(0.0), min(min(k, 4.0 - k), 1.0));
}
float sdStar(vec2 p, float R, float n, float ri) {
  float an = 3.141592653589793 / n, t = p == vec2(0.0) ? 0.0 : atan(p.x, p.y);
  float bn = t - 2.0 * an * floor(t / (2.0 * an)) - an;
  vec2 q = length(p) * vec2(cos(bn), abs(sin(bn))) - vec2(ri, 0.0), b = R * vec2(cos(an), sin(an)) - vec2(ri, 0.0);
  float d = length(q - b * clamp(dot(q, b) / dot(b, b), 0.0, 1.0));
  return b.x * q.y - b.y * q.x > 0.0 ? -d : d;
}
float sdBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
vec4 lutAt(sampler2D l, float t) {
  int n = textureSize(l, 0).x - 1; float x = clamp(t, 0.0, 1.0) * float(n), i = floor(x), f = x - i;
  return texelFetch(l, ivec2(int(i), 0), 0) * (1.0 - f) + texelFetch(l, ivec2(min(int(i) + 1, n), 0), 0) * f;
}
vec3 gammaPos(vec3 c, float ig) { return vec3(c.r > 0.0 ? pow(c.r, ig) : c.r, c.g > 0.0 ? pow(c.g, ig) : c.g, c.b > 0.0 ? pow(c.b, ig) : c.b); }
vec3 softLight(vec3 b, vec3 s) {
  vec3 D = mix(sqrt(max(b, 0.0)), ((16.0 * b - 12.0) * b + 4.0) * b, lessThanEqual(b, vec3(0.25)));
  return mix(b + (2.0 * s - 1.0) * (D - b), b - (1.0 - 2.0 * s) * b * (1.0 - b), lessThanEqual(s, vec3(0.5)));
}
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;
