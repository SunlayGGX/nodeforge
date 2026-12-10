// Render worker: decodes textures, then runs progressive passes and posts its rows of the float buffers.
// Stopping = the client terminates the worker, so the loop needs no cancellation.
import { Tracer } from './tracer.ts';
import { loadTextures } from './textures.ts';
import type { Frame } from './aov.ts';
import type { RenderScene } from './scene_export.ts';

/** region: [x0, y0, x1, y1) pixels to render (default the whole frame; other pixels stay empty). */
export type RenderRequest = { scene: RenderScene; spp: number; maxDepth: number; seed?: number; exposure?: number; rowOffset?: number; rowStep?: number; region?: number[] };
/** `pixels`: tonemapped beauty (RGBA8). `frame`: the float AOV buffers behind it (develop() it for other views). `stats`: scene counts and timings. */
export type RenderProgress = { pixels: Uint8ClampedArray; width: number; height: number; samples: number; ms: number; done: boolean; frame?: Frame; stats?: Record<string, number> };
/** Worker → client: rows y ≡ rowOffset (mod rowStep) of beauty, then albedo, then aux (4 floats per pixel each). */
export type WorkerMsg = { rows: Float32Array; samples: number; ms: number; done: boolean; stats: Record<string, number> };

self.onmessage = async (e: MessageEvent<RenderRequest>) => {
  const { scene, spp, maxDepth, seed, rowOffset = 0, rowStep = 1, region } = e.data;
  const t0 = performance.now(), textures = await loadTextures(scene);
  const tr = new Tracer(scene, { maxDepth, seed, textures, rowOffset, rowStep, region });
  const stats = { ...tr.stats, setupMs: performance.now() - t0 };
  const W = tr.w * 4, n = Math.ceil((tr.h - rowOffset) / rowStep);
  let last = t0;
  const px = region ? Math.max(1, (region[2] - region[0]) * (region[3] - region[1])) : tr.w * tr.h;
  const rows = Math.max(1, Math.floor((40000 * rowStep * tr.h) / px));
  const send = (done: boolean) => {
    const out = new Float32Array(n * W * 3);
    [tr.accum, tr.albedo, tr.aux].forEach((buf, b) => {
      for (let r = 0, y = rowOffset; y < tr.h; r++, y += rowStep) out.set(buf.subarray(y * W, (y + 1) * W), (b * n + r) * W);
    });
    const m: WorkerMsg = { rows: out, samples: tr.passes, ms: performance.now() - t0, done, stats };
    (self as unknown as Worker).postMessage(m, [out.buffer]);
  };
  while (tr.passes < spp) {
    for (let y = 0; y < tr.h; y += rows) {
      tr.pass(y, Math.min(tr.h, y + rows));
      // show slow first passes bucket by bucket
      if (performance.now() - last > 500 && y + rows < tr.h) { send(false); last = performance.now(); }
    }
    if (tr.passes < spp && performance.now() - last > 150) { send(false); last = performance.now(); }
  }
  send(true);
};
