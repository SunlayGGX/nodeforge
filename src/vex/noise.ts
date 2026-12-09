// Noise and hash primitives shared by parameter expressions (re-exported from core/expr.ts) and VEX.
// Kept import-free of expr.ts so src/vex modules can be loaded in any order without an import cycle.
import { ImprovedNoise } from 'three/examples/jsm/math/ImprovedNoise.js';

const perlin = new ImprovedNoise();

/** Deterministic hash in [0,1), like Houdini's rand(seed). */
export function rand(seed: number): number {
  const s = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/** Perlin noise, roughly in [-1, 1]. */
export function noise3(x: number, y: number, z: number): number {
  return perlin.noise(x, y, z);
}

/** Curl of a Perlin potential field: divergence-free vector noise. */
export function curlNoise(x: number, y: number, z: number): number[] {
  const e = 1e-3;
  const pot = (a: number, b: number, c: number) => [noise3(a, b, c), noise3(a + 31.4, b + 47.2, c + 12.9), noise3(a - 19.1, b + 8.3, c - 33.7)];
  const dx = [pot(x + e, y, z), pot(x - e, y, z)], dy = [pot(x, y + e, z), pot(x, y - e, z)], dz = [pot(x, y, z + e), pot(x, y, z - e)];
  const d = (p: number[][], k: number) => (p[0][k] - p[1][k]) / (2 * e);
  return [d(dy, 2) - d(dz, 1), d(dz, 0) - d(dx, 2), d(dx, 1) - d(dy, 0)];
}
