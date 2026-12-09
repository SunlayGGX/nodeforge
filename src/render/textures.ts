// Texture loading for both render engines (worker or main thread: needs fetch, createImageBitmap and OffscreenCanvas).
import type { Tex } from './tracer.ts';
import type { RenderScene } from './scene_export.ts';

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

/** Every image the scene references (env map, base color and roughness textures), keyed by URL; failed loads are left out. */
export async function loadTextures(scene: RenderScene): Promise<Record<string, Tex>> {
  const urls = new Set([scene.env.map, ...scene.materials.flatMap((m) => [m.texture, m.roughTexture])].filter(Boolean));
  const textures: Record<string, Tex> = {};
  for (const u of urls) { const t = await loadTex(u); if (t) textures[u] = t; }
  return textures;
}
