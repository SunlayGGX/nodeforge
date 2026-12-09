// Main-thread side of the renderer: runs render jobs (CPU workers or the GPU engine) and provides the ROP browser hooks.
import { ropHooks } from '../nodes/rop.ts';
import { download } from '../ui/dom.ts';
import { develop, newFrame } from './aov.ts';
import { GpuJob, gpuAvailable } from './gpu.ts';
import type { RenderProgress, RenderRequest, WorkerMsg } from './worker.ts';

export type Engine = 'cpu' | 'gpu';
/** A running render: `done` resolves with the last progress (null when stopped or failed; see `error`). */
export type Job = { readonly done: Promise<RenderProgress | null>; error: string; stop(): void };

/** Renders in several workers, each owning every n-th row; their float rows are composited into one Frame here. */
export class RenderJob {
  readonly done: Promise<RenderProgress | null>;
  error = '';
  private workers: Worker[];
  private finish!: (p: RenderProgress | null) => void;

  constructor(req: RenderRequest, onProgress?: (p: RenderProgress) => void) {
    this.done = new Promise((r) => (this.finish = r));
    const { width: w, height: h } = req.scene;
    const n = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 8, h));
    const frame = newFrame(w, h), samples = new Array(n).fill(0), done = new Array(n).fill(false), W = w * 4;
    const t0 = performance.now();
    let shown = 0;
    this.workers = Array.from({ length: n }, (_, k) => {
      const wk = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      wk.onmessage = (e: MessageEvent<WorkerMsg>) => {
        const rows = e.data.rows, nr = Math.ceil((h - k) / n);
        [frame.beauty, frame.albedo, frame.aux].forEach((buf, b) => {
          for (let r = 0, y = k; y < h; r++, y += n) buf.set(rows.subarray((b * nr + r) * W, (b * nr + r + 1) * W), y * W);
        });
        samples[k] = e.data.samples;
        done[k] = e.data.done;
        const all = done.every(Boolean), now = performance.now();
        if (!all && now - shown < 100) return;
        shown = now;
        const p: RenderProgress = { pixels: develop(frame, 'beauty', { exposure: req.exposure }), width: w, height: h, samples: Math.min(...samples), ms: now - t0, done: all, frame };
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

/** GPU when asked for and available, else the CPU workers. */
export function startRender(engine: Engine, req: RenderRequest, onProgress?: (p: RenderProgress) => void): Job {
  return engine === 'gpu' && gpuAvailable() ? new GpuJob(req, onProgress) : new RenderJob(req, onProgress);
}
export const defaultEngine = (): Engine => (gpuAvailable() ? 'gpu' : 'cpu');

export function toPNG(p: RenderProgress): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = p.width;
  c.height = p.height;
  c.getContext('2d')!.putImageData(new ImageData(p.pixels as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), 0, 0);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG encoding failed'))), 'image/png'));
}

ropHooks.download = download;
ropHooks.render = async (scene, s) => {
  let job = startRender(s.engine === 'cpu' ? 'cpu' : defaultEngine(), { scene, spp: s.spp, maxDepth: s.maxDepth });
  let p = await job.done;
  if (!p && job instanceof GpuJob) p = await (job = new RenderJob({ scene, spp: s.spp, maxDepth: s.maxDepth })).done; // GPU failed: CPU fallback
  if (!p) throw new Error(job.error || 'Render stopped');
  if (s.denoise && p.frame) p = { ...p, pixels: develop(p.frame, 'beauty', { denoise: true }) };
  return toPNG(p);
};
