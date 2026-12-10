import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/obj.ts';
import '../src/nodes/sop_core.ts';
import '../src/nodes/cop.ts';
import type { Image } from '../src/nodes/cop.ts';
import { dataURL, decodeWAV, encodeWAV, fftMag, sampleClip, syncExports, type Clip } from '../src/nodes/chop.ts';
import { cookTop, parseCSV, taskFiles, toCSV, type WorkItem } from '../src/nodes/top.ts';

const near = (a: number, b: number, eps: number, what = '') => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} vs ${b}`);
const argmax = (a: ArrayLike<number>) => Array.from(a).reduce((best, v, i, all) => (v > all[best] ? i : best), 0);

/** A CHOP scene with a 0 → 1 step at frame 25 (1 s at 24 fps), one sample per frame. */
function stepScene() {
  const s = new Scene(), ch = s.mgr('ch');
  s.fps = 24;
  return { s, ch, step: ch.add('expression', { name: 'step', parms: { expr: '$F >= 25 ? 1 : 0', start: 1, end: 240 } }) };
}

test('CHOP: lag, spring and jiggle step responses', () => {
  const { s, ch, step } = stepScene();
  const filter = (type: string, parms: Record<string, number>) => {
    const n = ch.add(type, { parms });
    ch.connect(step, n, 0);
    const c = s.cook(n) as Clip;
    assert.equal(n.error, undefined, `${type}: ${n.error}`);
    return c.channels.chan0;
  };
  // first-order lag: after one time constant (0.5 s = 12 samples) a step has risen to 1 - 1/e
  const lag = filter('lag', { lag1: 0.5, lag2: 0.5 });
  assert.equal(lag[23], 0);
  near(lag[24 + 11], 1 - Math.exp(-1), 1e-5, 'lag');
  // spring k=100, m=1, d=2: damping ratio 0.1 overshoots to ~1.73, then settles on the target
  const spring = filter('spring', { springk: 100, mass: 1, dampingk: 2 });
  near(Math.max(...spring), 1 + Math.exp(-Math.PI * 0.1 / Math.sqrt(0.99)), 0.03, 'spring overshoot');
  near(spring.at(-1)!, 1, 1e-3, 'spring settles');
  // jiggle 2 Hz, damping ratio 0.15: classic second-order overshoot; amount 0 is the input unchanged
  const jiggle = filter('jiggle', { freq: 2, damping: 0.15 });
  near(Math.max(...jiggle), 1 + Math.exp(-Math.PI * 0.15 / Math.sqrt(1 - 0.15 ** 2)), 0.03, 'jiggle overshoot');
  near(jiggle.at(-1)!, 1, 1e-3, 'jiggle settles');
  assert.deepEqual(Array.from(filter('jiggle', { amount: 0 })), Array.from((s.cook(step) as Clip).channels.chan0));
  // trigger: attack to the peak, then decay to the sustain level while the input stays high
  const trig = filter('trigger', { attack: 0.1, decay: 0.2, sustain: 0.5 });
  assert.equal(trig[20], 0);
  near(Math.max(...trig), 1, 1e-6, 'trigger peak');
  near(trig[100], 0.5, 1e-6, 'trigger sustain');
});

test('CHOP: count, extend/cycle, resample, merge', () => {
  const { s, ch } = stepScene();
  const sq = ch.add('wave', { parms: { wavetype: 'square', period: 1 } }); // 24-frame cycle, rises at frames 1, 25, 49 …
  const count = ch.add('count', { parms: { threshold: 0.5 } });
  ch.connect(sq, count, 0);
  assert.equal(sampleClip(s.cook(count) as Clip, 'chan0', 240), 9); // rises at 25, 49 … 217 (frame 1 is the start)
  const short = ch.add('expression', { parms: { expr: '$I', start: 1, end: 10 } }); // 0 … 9
  const loop = ch.add('extend', { parms: { left: 'hold', right: 'cycle', start: 1, end: 40 } });
  ch.connect(short, loop, 0);
  const l = s.cook(loop) as Clip;
  assert.deepEqual([sampleClip(l, 'chan0', 10), sampleClip(l, 'chan0', 11), sampleClip(l, 'chan0', 23)], [9, 0, 2]);
  const down = ch.add('resample', { parms: { rate: 0.5 } });
  ch.connect(short, down, 0);
  const d = s.cook(down) as Clip;
  assert.equal(d.channels.chan0.length, 5);
  near(d.channels.chan0[1], 2, 1e-6, 'averaged'); // samples 1, 2, 3 around frame 3
  const merge = ch.add('merge');
  ch.connect(short, merge, 0);
  ch.connect(sq, merge, 1);
  assert.deepEqual(Object.keys((s.cook(merge) as Clip).channels), ['chan0', 'chan02']);
});

test('CHOP audio: WAV round trip, FFT peak bin, spectrum CHOP', () => {
  const rate = 8000, n = 8000;
  const left = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / rate));
  const right = Float32Array.from({ length: n }, (_, i) => 0.25 * Math.sin((2 * Math.PI * 1000 * i) / rate));
  const wav = encodeWAV([left, right], rate), back = decodeWAV(wav);
  assert.equal(back.rate, rate);
  assert.equal(back.channels.length, 2);
  for (const [k, src] of [left, right].entries()) near(Math.max(...src.map((v, i) => Math.abs(v - back.channels[k][i]))), 0, 1e-4, 'quantization');

  const k = 10, sine = Float64Array.from({ length: 64 }, (_, i) => Math.sin((2 * Math.PI * k * i) / 64));
  const mag = fftMag(sine);
  assert.equal(argmax(mag), k);
  near(mag[k], 32, 1e-9, '|X[k]| = n/2');
  assert.throws(() => fftMag(new Float64Array(48)), /power of two/);

  const s = new Scene(), ch = s.mgr('ch');
  s.fps = 24;
  const audio = ch.add('audiofilein', { parms: { file: dataURL(wav, 'audio/wav') } });
  const clip = s.cook(audio) as Clip;
  assert.equal(audio.error, undefined);
  assert.deepEqual(Object.keys(clip.channels), ['chan0', 'chan1']);
  near(clip.rate, rate / 24, 1e-9, 'samples per frame');
  const spec = ch.add('spectrum', { parms: { mode: 'spectrum', window: '1024' } });
  ch.connect(audio, spec, 0);
  s.frame = 12;
  const sp = s.cook(spec) as Clip;
  assert.equal(argmax(sp.channels.mag), 128); // 1000 Hz × 1024 / 8000 Hz
  near(128 / sp.rate, 1000, 1e-6, 'bin position in Hz');
  near(sp.channels.mag[128], 0.375, 0.01, 'mixed amplitude'); // (0.5 + 0.25) / 2
  const bands = ch.add('spectrum', { parms: { bands: 8, minfreq: 50, maxfreq: 4000 } });
  ch.connect(audio, bands, 0);
  const b = s.cook(bands) as Clip, mid = Object.values(b.channels).map((a) => a[10]);
  assert.equal(argmax(mid), 5); // 50 · 80^(5/8) = 773 Hz ≤ 1000 Hz < 50 · 80^(6/8) = 1337 Hz
  near(mid[5], 0.375, 0.01, 'band level');
});

test('CHOP export drives a parameter, survives save/load and restores when turned off', () => {
  const s = new Scene();
  s.fps = 24;
  const box = s.obj.add('geo', { name: 'geo1' }).net!.add('box', { name: 'box1' });
  s.setKey(box, 'sizex', 1, 3); // lifted off while exported, then put back
  const ch = s.mgr('ch'), wave = ch.add('wave', { name: 'wave1', parms: { amp: 2 } });
  const ex = ch.add('export', { name: 'export1', parms: { node: '/obj/geo1/box1', parms: 'sizex sizey', channels: 'chan0' } });
  ch.connect(wave, ex, 0);
  assert.equal(syncExports(s), true);
  assert.equal(syncExports(s), false);
  const size = (sc: Scene, f: number) => { const g = sc.cook(sc.node('/obj/geo1/box1')!, f) as Geometry, b = g.bbox(); return [b.max.x - b.min.x, b.max.y - b.min.y]; };
  near(size(s, 7)[0], 2, 1e-5, 'sizex at the wave peak');
  near(size(s, 4)[1], 2 * Math.SQRT1_2, 1e-5, 'sizey follows the same channel');
  const s2 = new Scene();
  s2.load(JSON.parse(JSON.stringify(s.toJSON())));
  near(size(s2, 4)[0], 2 * Math.SQRT1_2, 1e-5, 'after save/load');
  s.setParm(ex, 'export', false);
  assert.equal(syncExports(s), true);
  assert.deepEqual(box.channels.sizex, [{ f: 1, v: 3 }]);
  assert.deepEqual(size(s, 7), [3, 1]);
  assert.equal(s.extras.chopexport, undefined);
  // deleting the export node restores as well
  s.setParm(ex, 'export', true);
  syncExports(s);
  ch.remove(ex);
  syncExports(s);
  assert.deepEqual(size(s, 7), [3, 1]);
});

test('TOP scheduler: max parallel items and dependency order', async () => {
  const s = new Scene(), tasks = s.mgr('tasks');
  s.obj.add('geo', { name: 'geo1' }).net!.add('grid', { name: 'grid1' });
  tasks.add('localscheduler', { parms: { maxitems: 3 } });
  const w = tasks.add('wedge', { parms: { attrib: 'rows', type: 'int', count: 10, start: 2, end: 11 } });
  const ropParms = { soppath: '/obj/geo1/grid1', overrides: '/obj/geo1/grid1/rows=@rows' };
  const a = tasks.add('ropfetch', { parms: ropParms }), b = tasks.add('ropfetch', { parms: ropParms });
  tasks.connect(w, a, 0);
  tasks.connect(a, b, 0);
  let peak = 0, ordered = true;
  const items = (n: typeof a) => (n.out?.[0] ?? []) as WorkItem[];
  const out = await cookTop(s, b, {
    onUpdate: () => {
      peak = Math.max(peak, ...[a, b].map((n) => items(n).filter((i) => i.state === 'cooking').length));
      if (items(b).some((i) => i.state !== 'waiting') && !items(a).every((i) => i.state === 'cooked')) ordered = false;
    },
  });
  assert.equal(peak, 3);
  assert.ok(ordered, 'downstream items start after upstream items cooked');
  assert.deepEqual(out!.map((i) => i.attribs.npoints), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((r) => r * 10));
  assert.ok(out!.every((i) => i.state === 'cooked'));
  assert.equal(s.node('/obj/geo1/grid1')!.parms.rows, undefined); // overrides restored

  // cancel: nothing new starts, the rest stays waiting
  const ctl = new AbortController();
  a.out = undefined; // forget the finished cook, as Dirty All does
  const part = await cookTop(s, a, { slots: 1, signal: ctl.signal, onUpdate: () => items(a).some((i) => i.state === 'cooked') && ctl.abort() });
  assert.equal(part, null);
  assert.equal(items(a).filter((i) => i.state === 'cooked').length, 1);
  assert.ok(items(a).slice(1).every((i) => i.state === 'waiting'));
  assert.equal(a.warning, 'Cook canceled');
});

test('TOP: range, partitions, map by index, attribute copy/rename, CSV round trip', () => {
  const s = new Scene(), tasks = s.mgr('tasks');
  const range = tasks.add('rangegenerate', { parms: { range: [1, 3, 1] } });
  const seeds = tasks.add('wedge', { parms: { attrib: 'seed', type: 'int', values: '4 7' } });
  tasks.connect(range, seeds, 0); // 3 frames × 2 seeds
  const byFrame = tasks.add('partitionbyframe');
  tasks.connect(seeds, byFrame, 0);
  const parts = s.cook(byFrame) as WorkItem[];
  assert.deepEqual(parts.map((p) => [p.attribs.frame, p.attribs.partitionsize, p.attribs.seed]), [[1, 2, undefined], [2, 2, undefined], [3, 2, undefined]]);
  const bySeed = tasks.add('partitionbyattribute', { parms: { attrib: 'seed' } });
  tasks.connect(seeds, bySeed, 0);
  assert.deepEqual((s.cook(bySeed) as WorkItem[]).map((p) => [p.attribs.seed, p.attribs.partitionsize]), [[4, 3], [7, 3]]);

  const gen = tasks.add('genericgenerator', { parms: { count: 2, attribs: 'v = @index * 10' } });
  const map = tasks.add('mapbyindex');
  tasks.connect(seeds, map, 0);
  tasks.connect(gen, map, 1);
  assert.deepEqual((s.cook(map) as WorkItem[]).map((i) => [i.attribs.frame, i.attribs.v]), [[1, 0], [1, 10]]);
  const copy = tasks.add('attributecopy', { parms: { attribs: 'v' } });
  tasks.connect(seeds, copy, 0);
  tasks.connect(gen, copy, 1);
  const ren = tasks.add('attributerename', { parms: { from: 'v seed', to: 'seed v' } });
  tasks.connect(copy, ren, 0);
  assert.deepEqual((s.cook(ren) as WorkItem[]).slice(0, 3).map((i) => [i.attribs.v, i.attribs.seed]), [[4, 0], [7, 10], [4, undefined]]);

  const csv = toCSV(s.cook(seeds) as WorkItem[]);
  const input = tasks.add('csvinput', { parms: { file: csv } });
  const rows = s.cook(input) as WorkItem[];
  assert.equal(input.error, undefined);
  assert.deepEqual(rows.map((i) => [i.attribs.frame, i.attribs.seed]), [[1, 4], [1, 7], [2, 4], [2, 7], [3, 4], [3, 7]]);
  assert.deepEqual(parseCSV('a,"b ""q"", c"\r\n\r\n1,2\n'), [['a', 'b "q", c'], ['1', '2']]);
});

test('TOP: file pattern → CSV input, geometry import, COP render per work item', () => {
  const s = new Scene(), tasks = s.mgr('tasks');
  const files = [
    { name: 'a.csv', data: dataURL(new TextEncoder().encode('x,y\n1,2\n3,4\n'), 'text/csv'), size: 12 },
    { name: 'notes.txt', data: 'data:text/plain;base64,aGk=', size: 2 },
  ];
  const fp = tasks.add('filepattern', { parms: { pattern: '*.csv', files: JSON.stringify(files) } });
  const csv = tasks.add('csvinput');
  tasks.connect(fp, csv, 0);
  assert.deepEqual((s.cook(csv) as WorkItem[]).map((w) => [w.attribs.filename, w.attribs.x, w.attribs.y]), [['a.csv', 1, 2], ['a.csv', 3, 4]]);

  s.obj.add('geo', { name: 'geo1' }).net!.add('grid', { name: 'grid1', parms: { rows: 2, cols: 3 } });
  const pts = s.cook(tasks.add('geometryimport', { parms: { soppath: '/obj/geo1', attribs: 'P' } })) as WorkItem[];
  assert.equal(pts.length, 6);
  assert.deepEqual(Object.keys(pts[0].attribs), ['elemnum', 'P']);
  assert.equal((pts[5].attribs.P as number[]).length, 3);

  const k = s.mgr('img').add('constant', { name: 'const1', parms: { res: [4, 2], color: [1, 0, 0] } });
  const w = tasks.add('wedge', { parms: { attrib: 'g', values: '0 1' } });
  const rc = tasks.add('ropcomposite', { parms: { coppath: '/img/const1', overrides: '/img/const1/colorg=@g' } });
  tasks.connect(w, rc, 0);
  const shots = s.cook(rc) as WorkItem[];
  assert.deepEqual(shots.map((i) => [i.state, i.attribs.width, i.outputs![0]]), [['cooked', 4, 'ropcomposite1.0.png'], ['cooked', 4, 'ropcomposite1.1.png']]);
  assert.equal((taskFiles.get('ropcomposite1.1.png') as Image).data[1], 1); // green from the override
  assert.deepEqual(k.parms.color, [1, 0, 0]); // restored afterwards
});
