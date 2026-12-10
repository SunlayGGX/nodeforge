import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, nodeDefs, type Node } from '../src/core/scene.ts';
import { examples } from '../src/core/examples.ts';
import '../src/nodes/obj.ts';
import '../src/nodes/sop_core.ts';
import '../src/nodes/cop.ts';
import '../src/nodes/cop2.ts';
import { decodeFloatImage, decodeFloatURL } from '../src/cop/decode.ts';
import { BLEND_MODES } from '../src/cop/fn.ts';
import { build, isImage, type Image } from '../src/cop/image.ts';

const px = (img: Image, x: number, y: number) => Array.from(img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));
const sum = (img: Image) => img.data.reduce((a, b) => a + b, 0);
const near = (a: number[], b: number[], eps = 1e-5) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${a} vs ${b}`));

/** /img network with a node graph: add(type, parms, ...inputs). */
function net() {
  const s = new Scene(), img = s.mgr('img');
  const add = (type: string, parms: Record<string, any> = {}, ...ins: (Node | [Node, number])[]) => {
    const n = img.add(type, { parms });
    ins.forEach((src, i) => (Array.isArray(src) ? img.connect(src[0], n, i, src[1]) : img.connect(src, n, i)));
    return n;
  };
  const cook = (n: Node, out = 0): Image => {
    const r = s.cook(n, s.frame, out);
    assert.equal(n.error, undefined, `${n.name}: ${n.error}`);
    return r as Image;
  };
  return { s, img, add, cook };
}

test('COP: every node type cooks on small images', () => {
  const { s, add } = net();
  const src = add('noise', { res: [24, 16], type: 'fbm' }), src2 = add('ramp', { res: [12, 8] });
  for (const def of nodeDefs('cop')) {
    if (['file', 'rasterizegeo'].includes(def.type)) continue; // need a file / a SOP (tested below)
    const n = add(def.type, def.parms.some((d) => d.name === 'res') ? { res: [24, 16] } : {}, ...[src, src2, src, src2].slice(0, Math.min(def.inputs, 4)));
    for (let o = 0; o < (def.outputs ?? 1); o++) {
      const r = s.cook(n, 1, o);
      assert.equal(n.error, undefined, `${def.type}: ${n.error}`);
      assert.ok(isImage(r), def.type);
      assert.ok(r.data.every(Number.isFinite), `${def.type} gives finite values`);
    }
  }
});

test('COP: blur (box and gaussian) and bloom keep energy where expected', () => {
  const { add, cook } = net();
  const dot = add('constant', { res: [41, 41], color: [0, 0, 0], alpha: 0 });
  const spot = add('shape', { res: [41, 41], size: [0.2, 0.2], softness: 0 });
  const comp = add('over', {}, spot, dot);
  const a = cook(comp);
  for (const type of ['gaussian', 'box']) {
    const b = cook(add('blur', { type, size: 5 }, comp));
    assert.ok(Math.abs(sum(a) - sum(b)) < 1e-3 * sum(a), `${type}: ${sum(a)} vs ${sum(b)}`);
    assert.ok(px(b, 20, 20)[0] < px(a, 20, 20)[0] && px(b, 20, 12)[0] > 0, `${type} spreads the spot`);
  }
  const bloom = cook(add('bloom', { threshold: 0.5, size: 4 }, comp));
  assert.ok(sum(bloom) > sum(a) && px(bloom, 20, 13)[0] > px(a, 20, 13)[0], 'bloom adds glow');
  near(px(bloom, 0, 0), px(a, 0, 0)); // far from bright areas nothing changes
});

test('COP: levels, curves, clamp, remap and HSV mapping', () => {
  const { add, cook } = net();
  const grey = (v: number) => add('constant', { res: [2, 2], color: [v, v, v] });
  const lv = (v: number, parms: Record<string, any>) => px(cook(add('levels', parms, grey(v))), 0, 0)[0];
  near([lv(0.5, { inblack: 0.25, inwhite: 0.75 })], [0.5]);
  near([lv(0.25, { inblack: 0.25, inwhite: 0.75 })], [0]);
  near([lv(0.9, { inblack: 0.25, inwhite: 0.75 })], [1]);
  near([lv(0.9, { inblack: 0.25, inwhite: 0.75, clampin: false })], [1.3]);
  near([lv(0.25, { gamma: 2 })], [0.5]);
  near([lv(0.5, { outblack: 0.2, outwhite: 0.6 })], [0.4]);
  // levels works on un-premultiplied color: half-transparent pixels map the same way
  const half = add('constant', { res: [2, 2], color: [0.5, 0.5, 0.5], alpha: 0.5 });
  near(px(cook(add('levels', { inblack: 0.25, inwhite: 0.75 }, half)), 0, 0), [0.25, 0.25, 0.25, 0.5]);

  const inv = { color: false, keys: [{ t: 0, v: 1 }, { t: 1, v: 0 }] };
  near(px(cook(add('curves', { red: inv }, grey(0.2))), 0, 0), [0.8, 0.2, 0.2, 1], 1e-4);
  near(px(cook(add('curves', {}, grey(0.3))), 0, 0), [0.3, 0.3, 0.3, 1], 1e-4); // identity by default
  near(px(cook(add('clamp', {}, grey(1.7))), 0, 0), [1, 1, 1, 1]);
  near(px(cook(add('remap', { inlo: 0, inhi: 2, outlo: 1, outhi: 0 }, grey(0.5))), 0, 0), [0.75, 0.75, 0.75, 1]);
  const red = add('constant', { res: [2, 2], color: [1, 0, 0] });
  near(px(cook(add('hsvadjust', { hue: 120 }, red)), 0, 0), [0, 1, 0, 1]);
  near(px(cook(add('hsvadjust', { sat: 0 }, red)), 0, 0), [1, 1, 1, 1]);
  near(px(cook(add('colorcorrect', { lift: [0.5, 0.5, 0.5] }, grey(0))), 0, 0), [0.5, 0.5, 0.5, 1]);
});

test('COP: blend modes, alpha operators and chroma key', () => {
  const { add, cook } = net();
  const c = (v: number, alpha = 1) => add('constant', { res: [2, 2], color: [v, v, v], alpha });
  const A = c(0.25), B = c(0.5);
  const expect: Record<string, number> = { normal: 0.25, add: 0.75, subtract: 0.25, multiply: 0.125, screen: 0.625, overlay: 0.25, softlight: 0.375, difference: 0.25, min: 0.25, max: 0.5 };
  assert.deepEqual(Object.keys(expect).sort(), Object.keys(BLEND_MODES).sort());
  for (const [mode, v] of Object.entries(expect)) near(px(cook(add('blend', { mode }, A, B)), 0, 0), [v, v, v, 1], 1e-6);
  near(px(cook(add('blend', { mode: 'multiply', opacity: 0.5 }, A, B)), 0, 0), [0.3125, 0.3125, 0.3125, 1], 1e-6); // halfway to B
  near(px(cook(add('blend', { mode: 'multiply' }, c(0.25, 0), B)), 0, 0), [0.5, 0.5, 0.5, 1]); // transparent A leaves B
  near(px(cook(add('blend', { mode: 'screen' }, A, c(0.5, 0))), 0, 0), [0.25, 0.25, 0.25, 1]); // over nothing A stays A

  const fg = add('constant', { res: [2, 2], color: [1, 0, 0], alpha: 0.5 }), matte = c(1, 0.25);
  near(px(cook(add('under', {}, fg, matte)), 0, 0), [0.25 + 0.5 * 0.75, 0.25, 0.25, 0.25 + 0.5 * 0.75]);
  near(px(cook(add('inside', {}, fg, matte)), 0, 0), [0.125, 0, 0, 0.125]);
  near(px(cook(add('outside', {}, fg, matte)), 0, 0), [0.375, 0, 0, 0.375]);

  const green = add('constant', { res: [2, 2], color: [0.1, 0.7, 0.15] }), pink = add('constant', { res: [2, 2], color: [0.8, 0.3, 0.6] });
  assert.ok(px(cook(add('chromakey', {}, green)), 0, 0)[3] < 1e-6, 'the key color is keyed out');
  near(px(cook(add('chromakey', {}, pink)), 0, 0), [0.8, 0.3, 0.6, 1]);
});

test('COP: SDF shapes give exact distances; SDF to Mono fills them', () => {
  const { add, cook } = net();
  const at = (img: Image, x: number, y: number) => px(img, x, y)[0];
  // 101x101: pixel 50 is the center (u = 0.5), one pixel = 1/101 image heights
  const circle = cook(add('sdfshape', { res: [101, 101], shape: 'circle', radius: 0.3 }));
  near([at(circle, 50, 50)], [-0.3]);
  near([at(circle, 50 + 40, 50)], [40 / 101 - 0.3]);
  const box = cook(add('sdfshape', { res: [101, 101], shape: 'box', size: [0.4, 0.2] }));
  near([at(box, 50, 50)], [-0.1]);
  near([at(box, 100, 50)], [50 / 101 - 0.2]);
  near([at(box, 100, 0)], [Math.hypot(50 / 101 - 0.2, 50 / 101 - 0.1)]);
  const rounded = cook(add('sdfshape', { res: [101, 101], shape: 'rounded', size: [0.4, 0.4], corner: 0.1 }));
  near([at(rounded, 100, 0)], [Math.hypot(50 / 101 - 0.1, 50 / 101 - 0.1) - 0.1]);
  const hex = cook(add('sdfshape', { res: [101, 101], shape: 'polygon', sides: 6, radius: 0.3 }));
  near([at(hex, 50, 50)], [-0.3 * Math.cos(Math.PI / 6)]); // the apothem
  // 30 pixels above the center lies just below the top vertex: inside, delta * sin(half the tip angle) from both edges
  const delta = 0.3 - 30 / 101;
  near([at(hex, 50, 20)], [-delta * Math.sin(Math.PI / 3)]);
  const star = cook(add('sdfshape', { res: [101, 101], shape: 'star', radius: 0.3, inner: 0.5 }));
  near([at(star, 50, 50)], [-0.15]); // the inner vertices are the nearest outline points
  near([at(star, 50, 20)], [-delta * Math.sin(Math.atan2(0.15 * Math.sin(Math.PI / 5), 0.3 - 0.15 * Math.cos(Math.PI / 5)))]);
  assert.ok(at(star, 50, 5) > 0, 'outside beyond the tip');

  const mask = cook(add('sdftomono', { output: 'mask' }, add('sdfshape', { res: [101, 101], shape: 'circle', radius: 0.3 })));
  const area = mask.data.reduce((a, v, i) => (i % 4 === 3 ? a + v : a), 0) / 101 ** 2;
  assert.ok(Math.abs(area - Math.PI * 0.09) < 0.01, `circle area ${area}`);
  near(px(mask, 50, 50), [1, 1, 1, 1]);
  near(px(mask, 0, 0), [0, 0, 0, 0]);
});

test('COP: transform identity and wrap, crop / pad, flip, tile, channels', () => {
  const { add, cook } = net();
  const n = add('noise', { res: [17, 11], type: 'fbm' }), src = cook(n);
  assert.deepEqual(cook(add('transform', {}, n)).data, src.data);
  const moved = cook(add('transform', { t: [17, 0], wrap: 'repeat' }, n));
  near(Array.from(moved.data), Array.from(src.data)); // a full-width shift with repeat wraps around exactly
  const back = cook(add('transform', { t: [3, 0], wrap: 'none' }, n));
  near(px(back, 2, 5), [0, 0, 0, 0]);
  near(px(back, 3, 5), px(src, 0, 5));

  const crop = cook(add('crop', { left: 2, right: 3, top: 1, bottom: 4 }, n));
  assert.deepEqual([crop.width, crop.height], [12, 6]);
  near(px(crop, 0, 0), px(src, 2, 1));
  const pad = cook(add('crop', { left: -2, top: -1, wrap: 'clamp' }, n));
  assert.deepEqual([pad.width, pad.height], [19, 12]);
  near(px(pad, 0, 0), px(src, 0, 0));

  const flip = add('flip', { horizontal: true, vertical: true }, n);
  near(px(cook(flip), 0, 0), px(src, 16, 10));
  assert.deepEqual(cook(add('flip', { horizontal: true, vertical: true }, flip)).data, src.data);
  const rot = cook(add('flip', { horizontal: false, transpose: true }, n));
  assert.deepEqual([rot.width, rot.height], [11, 17]);
  near(px(rot, 3, 5), px(src, 5, 3));

  assert.deepEqual(cook(add('tile', { count: [1, 1] }, n)).data, src.data);
  const tiled = cook(add('tile', { count: [2, 2] }, add('noise', { res: [16, 16], type: 'fbm' })));
  near(px(tiled, 3, 2), px(tiled, 11, 10));

  const split = add('channelsplit', {}, n);
  near(px(cook(split, 0), 4, 4), [px(src, 4, 4)[0], px(src, 4, 4)[0], px(src, 4, 4)[0], 1]);
  const join = add('channeljoin', {}, [split, 0], [split, 1], [split, 2], [split, 3]);
  assert.deepEqual(cook(join).data, src.data);
  near(px(cook(add('channeljoin', { value: [0, 0.5, 0, 1] }, [split, 0])), 4, 4), [px(src, 4, 4)[0], 0.5, 0, 1]);
});

test('COP: normal from height, emboss, distort, median, sharpen', () => {
  const { add, cook } = net();
  const ramp = add('ramp', { res: [64, 64] }); // value = u, so the slope is 1 per image width = 1 per image height
  const nrm = cook(add('normalfromheight', { scale: 1, source: 'r', output: 'raw' }, ramp));
  near(px(nrm, 30, 30), [-Math.SQRT1_2, 0, Math.SQRT1_2, 1], 1e-3);
  near(px(cook(add('normalfromheight', { scale: 1, source: 'r' }, ramp)), 30, 30), [0.5 - Math.SQRT1_2 / 2, 0.5, 0.5 + Math.SQRT1_2 / 2, 1], 1e-3);
  const flat = cook(add('normalfromheight', {}, add('constant', { res: [8, 8] })));
  near(px(flat, 3, 3), [0.5, 0.5, 1, 1]);
  near(px(cook(add('emboss', {}, add('constant', { res: [8, 8] }))), 4, 4), [0.5, 0.5, 0.5, 1]);

  const src = add('noise', { res: [20, 20], type: 'fbm' }), s0 = cook(src);
  const still = add('constant', { res: [20, 20], color: [0.5, 0.5, 0.5] });
  assert.deepEqual(cook(add('distort', {}, src, still)).data, s0.data); // 0.5 = no offset
  const shift = add('constant', { res: [20, 20], color: [0.6, 0.5, 0], alpha: 1 }); // +0.1 * 10 = 1 pixel right
  near(px(cook(add('distort', {}, src, shift)), 5, 5), px(s0, 6, 5), 1e-5);

  const speck = build(9, 9, (x, y, o, k) => o.fill(x === 4 && y === 4 ? 1 : 0.2, k, k + 4));
  const { s, img } = net();
  const med = img.add('median');
  const fake = img.add('null');
  fake.flags.lock = true;
  fake.locked = speck;
  img.connect(fake, med, 0);
  near(px(s.cook(med) as Image, 4, 4), [0.2, 0.2, 0.2, 0.2]);
  const sharp = img.add('sharpen', { parms: { amount: 1, size: 1 } });
  img.connect(fake, sharp, 0);
  assert.ok(px(s.cook(sharp) as Image, 4, 4)[0] > 1, 'sharpen boosts the peak');
});

test('COP: rasterize geometry bakes Cd in UV space and in a projection', () => {
  const { s, add, cook } = net();
  const geo = s.obj.add('geo', { name: 'geo1' });
  const grid = geo.net!.add('grid', { name: 'grid1', parms: { size: [2, 2], rows: 2, cols: 2 } });
  const color = geo.net!.add('attribwrangle', { name: 'color1', parms: { snippet: '@Cd = {1, 0.5, 0.25};\nv@uv = set(@P.x * 0.5 + 0.5, 0.5 - @P.z * 0.5, 0);' } });
  geo.net!.connect(grid, color, 0);
  geo.net!.setDisplay(color);
  const g = s.cook(color);
  assert.equal(color.error, undefined, color.error);
  const r = add('rasterizegeo', { res: [16, 16], soppath: '/obj/geo1', space: 'uv' });
  const baked = cook(r);
  near(px(baked, 8, 8), [1, 0.5, 0.25, 1]);
  assert.equal(cook(r), baked, 'unchanged geometry gives the same image object');
  const top = cook(add('rasterizegeo', { res: [16, 8], soppath: '/obj/geo1/color1', space: 'top' }));
  near(px(top, 8, 4), [1, 0.5, 0.25, 1]); // fitted with the aspect kept: the 2x2 grid covers the middle 8x8 pixels
  near(px(top, 1, 4), [0, 0, 0, 0]);
  assert.ok(g.numPoints > 0);
});

/** Minimal uncompressed scanline OpenEXR with float RGBA channels (rows top-down). */
function writeEXR(w: number, h: number, rgba: number[]): Uint8Array {
  const out: number[] = [], u8 = (...b: number[]) => out.push(...b), str = (s: string) => u8(...[...s].map((c) => c.charCodeAt(0)), 0);
  const i32 = (v: number) => u8(...new Uint8Array(Int32Array.of(v).buffer)), f32 = (v: number) => u8(...new Uint8Array(Float32Array.of(v).buffer));
  const attr = (name: string, type: string, size: number, body: () => void) => { str(name); str(type); i32(size); body(); };
  u8(0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0);
  attr('channels', 'chlist', 4 * 18 + 1, () => { for (const c of 'ABGR') { str(c); i32(2); u8(0, 0, 0, 0); i32(1); i32(1); } u8(0); });
  attr('compression', 'compression', 1, () => u8(0));
  attr('dataWindow', 'box2i', 16, () => [0, 0, w - 1, h - 1].forEach(i32));
  attr('displayWindow', 'box2i', 16, () => [0, 0, w - 1, h - 1].forEach(i32));
  attr('lineOrder', 'lineOrder', 1, () => u8(0));
  attr('pixelAspectRatio', 'float', 4, () => f32(1));
  attr('screenWindowCenter', 'v2f', 8, () => { f32(0); f32(0); });
  attr('screenWindowWidth', 'float', 4, () => f32(1));
  u8(0);
  const table = out.length, line = 8 + w * 16;
  for (let y = 0; y < h; y++) { i32(table + h * 8 + y * line); i32(0); } // uint64 offsets (small)
  for (let y = 0; y < h; y++) {
    i32(y);
    i32(w * 16);
    for (const c of [3, 2, 1, 0]) for (let x = 0; x < w; x++) f32(rgba[(y * w + x) * 4 + c]);
  }
  return Uint8Array.from(out);
}

test('COP: EXR and HDR files decode (three loaders under Node)', () => {
  const rgba = [1.5, 0.25, 0, 1, 0, 2, 0.5, 0.5, 0.1, 0.2, 0.3, 1, 4, 0, 0, 0.25, 0, 0, 1, 1, 0.75, 0.75, 0.75, 1];
  const exr = decodeFloatImage(writeEXR(3, 2, rgba))!;
  assert.deepEqual([exr.width, exr.height], [3, 2]);
  near(Array.from(exr.data), rgba);

  const head = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n');
  const pixels = [128, 64, 32, 129, 255, 0, 0, 128, 0, 255, 0, 127, 10, 20, 30, 130];
  const hdrBytes = Uint8Array.from([...head, ...pixels]);
  const hdr = decodeFloatImage(hdrBytes)!;
  assert.deepEqual([hdr.width, hdr.height], [2, 2]);
  near(px(hdr, 0, 0), [256 / 255, 128 / 255, 64 / 255, 1]);
  near(px(hdr, 0, 1), [0, 0.5, 0, 1]);

  const url = 'data:application/octet-stream;base64,' + Buffer.from(hdrBytes).toString('base64');
  near(px(decodeFloatURL(url)!, 1, 1), [40 / 255, 80 / 255, 120 / 255, 1]);
  assert.equal(decodeFloatURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='), null); // PNG: left to the browser
  const { s, add, cook } = net();
  near(px(cook(add('file', { file: url })), 1, 0), [1, 0, 0, 1]);
  const bad = add('file', { file: 'data:application/octet-stream;base64,' + Buffer.from('#?RADIANCE\nnope').toString('base64') });
  s.cook(bad);
  assert.match(bad.error ?? '', /Could not decode image/);
});

test('COP: the Procedural texture example cooks', () => {
  const s = new Scene();
  examples['Procedural texture'](s);
  const out = s.mgr('img').displayNode()!;
  const img = s.cook(out) as Image;
  for (const n of s.walk()) assert.equal(n.error, undefined, `${n.path()}: ${n.error}`);
  assert.deepEqual([img.width, img.height], [512, 512]);
  const p = px(img, 100, 100);
  assert.ok(p[0] > p[2] && p[3] === 1, `stone color ${p}`);
});
