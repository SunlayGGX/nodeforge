// Render worker: decodes textures, then runs progressive passes and posts tonemapped frames.
// Stopping = the client terminates the worker, so the loop needs no cancellation.
import { Tracer, type Tex } from './tracer.ts';
import type { RenderScene } from './scene_export.ts';

export type RenderRequest = { scene: RenderScene; spp: number; maxDepth: number; seed?: number; exposure?: number; rowOffset?: number; rowStep?: number };
export type RenderProgress = { pixels: Uint8ClampedArray; width: number; height: number; samples: number; ms: number; done: boolean };

const post = (m: RenderProgress) => (self as unknown as Worker).postMessage(m, [m.pixels.buffer]);

/** Decodes an image URL to linear RGB (browsers decode PNG/JPEG/WebP; HDR/EXR are not supported). */
async function loadTex(url: string): Promise<Tex | null> {
  try {
    const bmp = await createImageBitmap(await (await fetch(url)).blob());
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!;
    g.drawImage(bmp, 0, 0);
    const src = g.getImageData(0, 0, bmp.width, bmp.height).data, data = new Float32Array(bmp.width * bmp.height * 3);
    for (let i = 0, j = 0; i < src.length; i += 4) for (let c = 0; c < 3; c++) data[j++] = (src[i + c] / 255) ** 2.2;
    return { w: bmp.width, h: bmp.height, data };
  } catch {
    return null;
  }
}

self.onmessage = async (e: MessageEvent<RenderRequest>) => {
  const { scene, spp, maxDepth, seed, exposure, rowOffset, rowStep } = e.data;
  const urls = new Set([scene.env.map, ...scene.materials.flatMap((m) => [m.texture, m.roughTexture])].filter(Boolean));
  const textures: Record<string, Tex> = {};
  for (const u of urls) { const t = await loadTex(u); if (t) textures[u] = t; }
  const tr = new Tracer(scene, { maxDepth, seed, textures, rowOffset, rowStep });
  const t0 = performance.now();
  let last = t0;
  const rows = Math.max(1, Math.floor((40000 * (rowStep ?? 1)) / tr.w));
  const send = (done: boolean) => post({ pixels: tr.image(exposure), width: tr.w, height: tr.h, samples: tr.passes, ms: performance.now() - t0, done });
  while (tr.passes < spp) {
    for (let y = 0; y < tr.h; y += rows) {
      tr.pass(y, Math.min(tr.h, y + rows));
      // show slow first passes bucket by bucket
      if (performance.now() - last > 500 && y + rows < tr.h) { send(false); last = performance.now(); }
    }
    if (tr.passes < spp && performance.now() - last > 100) { send(false); last = performance.now(); }
  }
  send(true);
};
