// Debug check: cooks every COP node type on the CPU and on the GPU (WebGL2) and reports how far the results differ.
// Browser only. Run it from Render > COP: Check GPU Against CPU, or `(await import('/src/cop/check.ts')).gpuCheck()`.
import { nodeDefs, Scene, type ParmDef } from '../core/scene.ts';
import { hash3 } from './fn.ts';
import { build, isImage, type Image } from './image.ts';
import { copSettings, gpuAvailable, PixelImage } from './pixel.ts';

export type CheckRow = { type: string; variant: string; err: number; at?: string };
const SKIP = new Set(['file', 'rasterizegeo', 'flowsolver']); // need outside data or state, and are CPU-only anyway

/** Parm values moved off their defaults, so identity defaults do not hide differences. */
function perturb(defs: ParmDef[]): Record<string, unknown> {
  const f = (v: unknown) => (typeof v === 'number' ? v * 1.3 + 0.17 : v);
  return Object.fromEntries(defs.flatMap((d): [string, unknown][] =>
    d.type === 'float' ? [[d.name, f(d.default)]] : d.type === 'toggle' ? [[d.name, !d.default]] : d.type === 'int' && typeof d.default === 'number' ? [[d.name, d.default + 1]]
      : ['vec2', 'vec3', 'vec4', 'color'].includes(d.type) && Array.isArray(d.default) ? [[d.name, d.default.map(f)]] : []));
}

/** Largest relative difference per node type and parm variant (each menu choice, defaults, perturbed); GPU node types only. */
export function gpuCheck(): CheckRow[] {
  if (!gpuAvailable()) throw new Error('WebGL2 with float render targets is not available');
  const W = 37, H = 23, saved = copSettings.gpu, s = new Scene(), net = s.mgr('img'), rows: CheckRow[] = [];
  const test = (seed: number): Image => build(W, H, (x, y, o, k) => {
    const a = (x + y + seed) % 5 === 0 ? 0 : (x * 7 + y * 3 + seed) % 4 === 0 ? 1 : hash3(x, y, seed);
    for (let c = 0; c < 3; c++) o[k + c] = hash3(x, y, seed * 4 + c + 1) * 1.5 * a;
    o[k + 3] = a;
  });
  const ins = [1, 2, 3, 4].map(test);
  try {
    for (const def of nodeDefs('cop')) {
      if (SKIP.has(def.type) || !def.cook) continue;
      const n = net.add(def.type), res = def.parms.some((d) => d.name === 'res') ? { res: [W, H] } : {};
      const variants: [string, Record<string, unknown>][] = [['default', {}], ['perturbed', perturb(def.parms)]];
      for (const d of def.parms) if (d.type === 'menu') for (const m of d.menu!.slice(1)) variants.push([`${d.name}=${m}`, { [d.name]: m }]);
      for (const [variant, parms] of variants) {
        n.parms = { ...parms, ...res } as typeof n.parms;
        const p = s.evalParms(n), ctx = s.cookContext(n, 1), args = ins.slice(0, Math.min(def.inputs, 4));
        const run = (gpu: boolean): Image[] => {
          copSettings.gpu = gpu;
          const r = def.cook!(args, p, ctx);
          return (Array.isArray(r) ? r : [r]).filter(isImage);
        };
        let cpu: Image[], gpu: Image[];
        try {
          cpu = run(false);
          gpu = run(true);
        } catch {
          continue;
        }
        if (!gpu.some((g) => g instanceof PixelImage)) continue;
        const row: CheckRow = { type: def.type, variant, err: 0 };
        gpu.forEach((g, i) => {
          const a = cpu[i].data, b = g.data;
          for (let j = 0; j < a.length; j++) {
            let e = a[j] === b[j] ? 0 : Math.abs(a[j] - b[j]) / Math.max(1, Math.abs(a[j]));
            if (Number.isNaN(e)) e = Infinity;
            if (e > row.err) Object.assign(row, { err: e, at: `output ${i} pixel ${j >> 2} channel ${j & 3}: cpu ${a[j]} gpu ${b[j]}` });
          }
        });
        rows.push(row);
      }
    }
  } finally {
    copSettings.gpu = saved;
  }
  return rows;
}
