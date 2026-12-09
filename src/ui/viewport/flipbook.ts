// Flipbook: steps through frames, renders the viewport canvas and records it to WebM.
import type { App } from '../../app.ts';

/**
 * Records frames start..end of `canvas` into a WebM blob (null when cancelled). `render` must draw the current frame
 * synchronously; `progress(done, total)` returns false to cancel. The original frame is restored.
 * shortcut: MediaRecorder timestamps are wall-clock, so frames that cook slower than 1/fps play back stretched; an offline encoder (WebCodecs) would fix that.
 */
export async function recordFlipbook(app: App, canvas: HTMLCanvasElement, render: () => void, start: number, end: number, fps: number, progress: (done: number, total: number) => boolean): Promise<Blob | null> {
  const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m));
  if (!mime) throw new Error('This browser cannot record WebM video');
  const stream = canvas.captureStream(0), track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12e6 }), chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));
  const back = app.scene.frame, total = end - start + 1;
  let ok = true;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  rec.start(250);
  try {
    for (let f = start; f <= end; f++) {
      if (!progress(f - start, total)) { ok = false; break; }
      app.setFrame(f);
      render();
      track.requestFrame();
      await sleep(1000 / fps);
    }
    track.requestFrame(); // gives the last frame a duration
    await sleep(300); // let the encoder flush short clips
  } finally {
    rec.stop();
    track.stop();
    app.setFrame(back);
  }
  await stopped;
  return ok ? new Blob(chunks, { type: 'video/webm' }) : null;
}
