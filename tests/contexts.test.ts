import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/obj.ts';
import '../src/nodes/sop_core.ts';
import '../src/nodes/cop.ts';
import '../src/nodes/chop.ts';
import '../src/nodes/top.ts';
import type { Image } from '../src/nodes/cop.ts';
import { sampleClip, type Clip } from '../src/nodes/chop.ts';
import { toCSV, type WorkItem } from '../src/nodes/top.ts';

const px = (img: Image, x: number, y: number) => Array.from(img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));
const mean = (img: Image) => img.data.reduce((a, b) => a + b, 0) / img.data.length;
const near = (a: number[], b: number[], eps = 1e-6) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${a} vs ${b}`));

test('COP: constant over ramp gives premultiplied over values', () => {
  const s = new Scene(), img = s.mgr('img');
  const c = img.add('constant', { parms: { res: [4, 2], color: [1, 0, 0], alpha: 0.5 } });
  const r = img.add('ramp', { parms: { res: [8, 4] } }); // resampled to 4x2 by over
  const o = img.add('over');
  img.connect(c, o, 0);
  img.connect(r, o, 1);
  near(px(s.cook(c), 0, 0), [0.5, 0, 0, 0.5]);
  const ramp = s.cook(r) as Image;
  near(px(ramp, 1, 0), [0.1875, 0.1875, 0.1875, 1], 2e-3); // u = 1.5 / 8
  const out = s.cook(o) as Image;
  assert.equal(o.error, undefined);
  assert.deepEqual([out.width, out.height], [4, 2]);
  const t = 0.375; // pixel 1 of the 4-wide resampled ramp
  near(px(out, 1, 1), [0.5 + t * 0.5, t * 0.5, t * 0.5, 1], 2e-3);
});

test('COP: blur preserves mean, transform identity is exact', () => {
  const s = new Scene(), img = s.mgr('img');
  const shape = img.add('shape', { parms: { res: [64, 64], size: [0.4, 0.4] } });
  const blur = img.add('blur', { parms: { size: 6 } });
  img.connect(shape, blur, 0);
  const a = s.cook(shape) as Image, b = s.cook(blur) as Image;
  assert.ok(Math.abs(mean(a) - mean(b)) < 1e-5 * mean(a) + 1e-7, `${mean(a)} vs ${mean(b)}`);
  assert.ok(Math.abs(px(b, 32, 19)[3] - px(a, 32, 19)[3]) > 0.05, 'blur softens the edge');

  const noise = img.add('noise', { parms: { res: [33, 20], type: 'fbm' } });
  const xf = img.add('transform');
  img.connect(noise, xf, 0);
  const n = s.cook(noise) as Image, t = s.cook(xf) as Image;
  assert.notEqual(n, t);
  assert.deepEqual(t.data, n.data);
  s.setParm(xf, 't', [1, 0]); // one pixel right
  const moved = s.cook(xf) as Image;
  near(px(moved, 5, 3), px(n, 4, 3));
  near(px(moved, 0, 3), [0, 0, 0, 0]);
});

test('CHOP: wave samples, math add, chop() in a SOP expression', () => {
  const s = new Scene(), ch = s.mgr('ch');
  s.fps = 24;
  const wave = ch.add('wave', { name: 'wave1', parms: { amp: 2, period: 1 } }); // 24 frames per cycle
  const c = s.cook(wave) as Clip;
  assert.equal(c.start, 1);
  assert.equal(c.end, 240);
  assert.ok(Math.abs(sampleClip(c, 'chan0', 1)) < 1e-6);
  assert.ok(Math.abs(sampleClip(c, 'chan0', 7) - 2) < 1e-6);
  assert.ok(Math.abs(sampleClip(c, 'chan0', 19) + 2) < 1e-6);
  assert.ok(Math.abs(sampleClip(c, 'chan0', 4) - 2 * Math.sin(Math.PI / 4)) < 1e-5);

  const k = ch.add('constant', { parms: { values: 'chan0=1 other=5' } });
  const m = ch.add('math');
  ch.connect(wave, m, 0);
  ch.connect(k, m, 1);
  const sum = s.cook(m) as Clip;
  assert.deepEqual(Object.keys(sum.channels), ['chan0']);
  assert.ok(Math.abs(sampleClip(sum, 'chan0', 7) - 3) < 1e-6);

  const geo = s.obj.add('geo', { name: 'geo1' });
  const box = geo.net!.add('box', { parms: { size: ['chop("/ch/wave1/chan0") + 3', 1, 1] } });
  const width = (f: number) => { const b = (s.cook(box, f) as Geometry).bbox(); return b.max.x - b.min.x; };
  assert.ok(Math.abs(width(1) - 3) < 1e-6);
  assert.ok(Math.abs(width(7) - 5) < 1e-6);
  assert.ok(Math.abs(width(19) - 1) < 1e-6);
  assert.equal(box.error, undefined);
});

test('TOP: wedge values, ropfetch overrides and restores, partitions', () => {
  const s = new Scene(), tasks = s.mgr('tasks');
  const w = tasks.add('wedge', { parms: { attrib: 'rows', count: 3, start: 2, end: 4, type: 'int' } });
  assert.deepEqual((s.cook(w) as WorkItem[]).map((i) => i.attribs.rows), [2, 3, 4]);
  const w2 = tasks.add('wedge', { parms: { attrib: 'h', values: '0.5 1 2.5' } });
  assert.deepEqual((s.cook(w2) as WorkItem[]).map((i) => i.attribs.h), [0.5, 1, 2.5]);

  const geo = s.obj.add('geo', { name: 'geo1' });
  const grid = geo.net!.add('grid', { name: 'grid1', parms: { cols: 'wedge("cols", 2)' } });
  s.setKey(grid, 'rows', 1, 7);
  const cols = tasks.add('wedge', { parms: { attrib: 'cols', values: '3 5' } });
  tasks.connect(w, cols, 0); // 3 x 2 items
  const rop = tasks.add('ropfetch', { parms: { soppath: '/obj/geo1/grid1', overrides: '/obj/geo1/grid1/rows=@rows' } });
  tasks.connect(cols, rop, 0);
  const items = s.cook(rop) as WorkItem[];
  assert.equal(rop.error, undefined);
  assert.equal(items.length, 6);
  assert.deepEqual(items.map((i) => i.attribs.npoints), [6, 10, 9, 15, 12, 20]);
  assert.ok(items.every((i) => i.state === 'cooked' && i.outputs!.length === 1));
  assert.equal(grid.parms.rows, undefined); // restored
  assert.deepEqual(grid.channels.rows, [{ f: 1, v: 7 }]);
  assert.equal((s.cook(grid) as Geometry).numPoints, 7 * 2);

  const part = tasks.add('partitionbyattribute', { parms: { attrib: 'cols' } });
  tasks.connect(rop, part, 0);
  const parts = s.cook(part) as WorkItem[];
  assert.deepEqual(parts.map((p) => [p.attribs.cols, p.attribs.partitionsize, p.outputs!.length]), [[3, 3, 3], [5, 3, 3]]);
  assert.equal(parts[0].attribs.rows, undefined); // members disagree
  const all = tasks.add('waitforall');
  tasks.connect(rop, all, 0);
  assert.equal((s.cook(all) as WorkItem[])[0].attribs.partitionsize, 6);

  const gen = tasks.add('genericgenerator', { parms: { count: 3, attribs: 'a = @index * 2; b = @a + 1' } });
  assert.deepEqual((s.cook(gen) as WorkItem[]).map((i) => i.attribs.b), [1, 3, 5]);
  assert.equal(toCSV(parts).split('\n')[0], 'index,wedgeindex,cols,partitionsize,outputs');

  const bad = tasks.add('ropfetch', { parms: { soppath: '/obj/geo1/grid1', overrides: '/obj/geo1/grid1/nope=1' } });
  s.cook(bad);
  assert.match(bad.error ?? '', /no parameter "nope"/);
});
