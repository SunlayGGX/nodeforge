// Main-thread side of the renderer: runs render jobs in Web Workers and provides the ROP browser hooks.
import { ropHooks } from '../nodes/rop.ts';
import { download } from '../ui/dom.ts';
import type { RenderProgress, RenderRequest } from './worker.ts';

/** Renders in several workers, each owning every n-th row; progress images are composited here. */
export class RenderJob {
  readonly done: Promise<RenderProgress | null>;
  error = '';
  private workers: Worker[];
  private finish!: (p: RenderProgress | null) => void;

  constructor(req: RenderRequest, onProgress?: (p: RenderProgress) => void) {
    this.done = new Promise((r) => (this.finish = r));
    const { width: w, height: h } = req.scene;
    const n = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 8, h));
    const img = new Uint8ClampedArray(w * h * 4), samples = new Array(n).fill(0), done = new Array(n).fill(false);
    const t0 = performance.now();
    let shown = 0;
    this.workers = Array.from({ length: n }, (_, k) => {
      const wk = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      wk.onmessage = (e: MessageEvent<RenderProgress>) => {
        for (let y = k; y < h; y += n) img.set(e.data.pixels.subarray(y * w * 4, (y + 1) * w * 4), y * w * 4);
        samples[k] = e.data.samples;
        done[k] = e.data.done;
        const all = done.every(Boolean), now = performance.now();
        if (!all && now - shown < 100) return;
        shown = now;
        const p: RenderProgress = { pixels: img.slice(), width: w, height: h, samples: Math.min(...samples), ms: now - t0, done: all };
        onProgress?.(p);
        if (all) this.stop(p);
      };
      wk.onerror = (e) => {
        this.error = e.message || 'Render worker failed';
        this.stop();
      };
      wk.postMessage({ ...req, rowOffset: k, rowStep: n });
      return wk;
    });
  }

  /** Terminating the workers is the cancellation. */
  stop(result: RenderProgress | null = null): void {
    for (const wk of this.workers) wk.terminate();
    this.finish(result);
  }
}

export function toPNG(p: RenderProgress): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = p.width;
  c.height = p.height;
  c.getContext('2d')!.putImageData(new ImageData(p.pixels as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), 0, 0);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG encoding failed'))), 'image/png'));
}

ropHooks.download = download;
ropHooks.render = async (scene, s) => {
  const job = new RenderJob({ scene, spp: s.spp, maxDepth: s.maxDepth });
  const p = await job.done;
  if (!p) throw new Error(job.error || 'Render stopped');
  return toPNG(p);
};
