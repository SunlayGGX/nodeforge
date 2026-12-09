// Render worker: decodes textures, then runs progressive passes and posts its rows of the float buffers.
// Stopping = the client terminates the worker, so the loop needs no cancellation.
import { Tracer } from './tracer.ts';
import { loadTextures } from './textures.ts';
import type { Frame } from './aov.ts';
import type { RenderScene } from './scene_export.ts';

export type RenderRequest = { scene: RenderScene; spp: number; maxDepth: number; seed?: number; exposure?: number; rowOffset?: number; rowStep?: number };
/** `pixels`: tonemapped beauty (RGBA8). `frame`: the float AOV buffers behind it (develop() it for other views). */
export type RenderProgress = { pixels: Uint8ClampedArray; width: number; height: number; samples: number; ms: number; done: boolean; frame?: Frame };
/** Worker → client: rows y ≡ rowOffset (mod rowStep) of beauty, then albedo, then aux (4 floats per pixel each). */
export type WorkerMsg = { rows: Float32Array; samples: number; ms: number; done: boolean };

self.onmessage = async (e: MessageEvent<RenderRequest>) => {
  const { scene, spp, maxDepth, seed, rowOffset = 0, rowStep = 1 } = e.data;
  const tr = new Tracer(scene, { maxDepth, seed, textures: await loadTextures(scene), rowOffset, rowStep });
  const t0 = performance.now(), W = tr.w * 4, n = Math.ceil((tr.h - rowOffset) / rowStep);
  let last = t0;
  const rows = Math.max(1, Math.floor((40000 * rowStep) / tr.w));
  const send = (done: boolean) => {
    const out = new Float32Array(n * W * 3);
    [tr.accum, tr.albedo, tr.aux].forEach((buf, b) => {
      for (let r = 0, y = rowOffset; y < tr.h; r++, y += rowStep) out.set(buf.subarray(y * W, (y + 1) * W), (b * n + r) * W);
    });
    const m: WorkerMsg = { rows: out, samples: tr.passes, ms: performance.now() - t0, done };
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
