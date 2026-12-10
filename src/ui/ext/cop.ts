// UI side of the COP pack: browser decoding (File COP) and PNG encoding (File Output COP), the GPU check menu item,
// and the Composite desktop for COP examples. Imported from src/ui/panes/extra.ts.
import { gpuCheck } from '../../cop/check.ts';
import { imageHooks, type Image } from '../../nodes/cop.ts';
import { download } from '../dom.ts';
import { menuContributions } from '../shell.ts';

export const SRGB_N = 4096;
export const toLinear = Float32Array.from({ length: 256 }, (_, i) => { const s = i / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
/** Linear value v -> 8-bit sRGB is toSRGB[round(v * SRGB_N)] for v in 0..1. */
export const toSRGB = Uint8ClampedArray.from({ length: SRGB_N + 1 }, (_, i) => { const l = i / SRGB_N; return Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)); });
const srgb = (v: number) => toSRGB[v <= 0 ? 0 : v >= 1 ? SRGB_N : Math.round(v * SRGB_N)];

// PNG / JPEG / WebP data URL -> linear, premultiplied float RGBA
imageHooks.decode = async (url) => {
  const bmp = await createImageBitmap(await (await fetch(url)).blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  const src = g.getImageData(0, 0, bmp.width, bmp.height).data, data = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3] / 255;
    data[i] = toLinear[src[i]] * a; data[i + 1] = toLinear[src[i + 1]] * a; data[i + 2] = toLinear[src[i + 2]] * a; data[i + 3] = a;
  }
  return { width: bmp.width, height: bmp.height, data };
};

/** 8-bit sRGB with straight (un-premultiplied) alpha, as PNG stores it. */
export function toRGBA8(img: Image): Uint8ClampedArray<ArrayBuffer> {
  const d = img.data, o = new Uint8ClampedArray(d.length);
  for (let k = 0; k < d.length; k += 4) {
    const a = d[k + 3], m = a > 0 ? 1 / a : 0;
    for (let c = 0; c < 3; c++) o[k + c] = srgb(d[k + c] * m);
    o[k + 3] = a * 255;
  }
  return o;
}

imageHooks.savePNG = async (name, img) => {
  const c = new OffscreenCanvas(img.width, img.height);
  c.getContext('2d')!.putImageData(new ImageData(toRGBA8(img), img.width, img.height), 0, 0);
  download(name, await c.convertToBlob({ type: 'image/png' }));
};

// COP examples open in the Composite desktop inside /img. Deferred: the example is built before the app reloads the
// scene (which resets the current network), and on a ?example= start before main.ts has published `nf`.
imageHooks.showComposite = () => setTimeout(() => {
  const nf = (globalThis as { nf?: { app: any; layout: any } }).nf;
  if (!nf) return;
  const prev = nf.layout.desktop === 'Composite' ? 'Build' : nf.layout.desktop;
  nf.layout.setDesktop('Composite');
  nf.app.setCwd(nf.app.scene.mgr('img'));
  // the next scene loaded returns to the user's desktop (a later COP example switches again after this runs)
  const off = nf.app.on('loaded', () => {
    off();
    if (nf.layout.desktop === 'Composite') nf.layout.setDesktop(prev);
  });
});

menuContributions.Render.push((app) => [{
  label: 'COP: Check GPU Against CPU',
  action: () => {
    try {
      const rows = gpuCheck(), worst = rows.reduce((a, b) => (b.err > a.err ? b : a), { type: '-', variant: '', err: 0 });
      const bad = rows.filter((r) => !(r.err <= 1e-3));
      console.table(rows);
      app.status(`COP GPU check: ${rows.length} node variants, max relative difference ${worst.err.toExponential(1)} (${worst.type} ${worst.variant})` +
        (bad.length ? `; over 1e-3: ${bad.map((r) => `${r.type} ${r.variant}`).join(', ')}` : ''), bad.length ? 'warn' : 'info');
    } catch (e) {
      app.status(`COP GPU check: ${(e as Error).message}`, 'error');
    }
  },
}]);
