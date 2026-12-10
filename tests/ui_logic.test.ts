import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineNode, Scene } from '../src/core/scene.ts';
import {
  addDot, fuzzyRank, fuzzyScore, isLinked, layoutPositions, pruneDots, quickMark, removeDots, setLinked, setQuickMark,
  wireDots, type LayoutItem,
} from '../src/ui/panes/ui_logic.ts';

// tiny object-level type so the tests don't depend on the node packs
defineNode({ context: 'obj', type: 'uitest', label: 'UI Test', inputs: 2, parms: [] });
const reload = (s: Scene) => { const t = new Scene(); t.load(JSON.parse(JSON.stringify(s.toJSON()))); return t; };

test('fuzzy search: exact > prefix > word prefix > substring > letters in order', () => {
  const defs = [
    { label: 'Attribute Wrangle', type: 'attribwrangle' }, { label: 'Box', type: 'box' }, { label: 'Bounding Box', type: 'bound' },
    { label: 'Poly Extrude', type: 'polyextrude' }, { label: 'Boxify', type: 'boxify' }, { label: 'Blast', type: 'blast' },
    { label: 'Attribute Wrangle Box', type: 'attribwranglebox' },
  ];
  const rank = (q: string) => fuzzyRank(q, defs, (d) => [d.label, d.type]).map((d) => d.label);
  assert.deepEqual(rank('box'), ['Box', 'Boxify', 'Bounding Box', 'Attribute Wrangle Box']);
  assert.deepEqual(rank('pext'), ['Poly Extrude']); // word starts of the label
  assert.equal(rank('aw')[0], 'Attribute Wrangle'); // initials
  assert.equal(rank('attribwr')[0], 'Attribute Wrangle'); // type name
  assert.deepEqual(rank('zzz'), []);
  assert.equal(fuzzyScore('bx', 'box') > 0, true);
  assert.equal(fuzzyScore('xb', 'box'), -1);
  assert.ok(fuzzyScore('box', 'box') > fuzzyScore('box', 'boxify') && fuzzyScore('box', 'boxify') > fuzzyScore('box', 'bounding box'));
});

test('network dots: pass-through routing data survives a scene JSON round trip', () => {
  const s = new Scene();
  const a = s.obj.add('uitest'), b = s.obj.add('uitest');
  s.obj.connect(a, b, 1);
  const input = b.inputs[1];
  addDot(s, b, 1, 0, 10, 20, 'd1');
  addDot(s, b, 1, 1, 30, 40, 'd2');
  addDot(s, b, 1, 1, 20, 30, 'd3'); // between d1 and d2
  const s2 = reload(s), b2 = s2.node(b.path())!;
  assert.deepEqual(wireDots(s2, b2, 1), [{ id: 'd1', x: 10, y: 20 }, { id: 'd3', x: 20, y: 30 }, { id: 'd2', x: 30, y: 40 }]);
  assert.equal(b2.inputs[1], input, 'the core connection is unchanged');
  assert.equal(removeDots(s2, new Set(['d3'])), 1);
  assert.deepEqual(wireDots(s2, b2, 1).map((d) => d.id), ['d1', 'd2']);
  // rewiring orphans the dots; pruning drops them
  s2.obj.disconnect(b2, 1);
  assert.deepEqual(wireDots(s2, b2, 1), []);
  pruneDots(s2);
  assert.equal(s2.extras.netdots, undefined);
  assert.throws(() => addDot(s2, b2, 1, 0, 0, 0, 'x'), /no wire/);
});

test('layout: deterministic, order independent, inputs above their outputs, no overlaps', () => {
  // the terrain example: grid → mountain → color → scatter → color1 → copy (+ sphere) → merge (+ color) → out
  const W = 110, H = 28, it = (id: string, x: number, y: number, ...ins: string[]): LayoutItem => ({ id, x, y, w: W, h: H, ins });
  const items = [
    it('grid', 0, 0), it('mountain', 5, 70, 'grid'), it('color', -20, 140, 'mountain'), it('scatter', 140, 260, 'color'),
    it('color1', 140, 330, 'scatter'), it('sphere', 300, 330), it('copy', 200, 400, 'color1', 'sphere'),
    it('merge', 60, 480, 'color', 'copy'), it('out', 60, 560, 'merge'), it('loose', 400, 10),
  ];
  const a = layoutPositions(items), b = layoutPositions([...items].reverse());
  assert.deepEqual([...a].sort(), [...b].sort());
  const p = (id: string) => a.get(id)!;
  for (const x of items) for (const s of x.ins) assert.ok(p(s).y < p(x.id).y, `${s} above ${x.id}`);
  assert.equal(p('sphere').y, p('color1').y, 'side input sits in the row right above its consumer');
  assert.equal(p('mountain').x, p('grid').x, 'chains stay straight');
  const rows = new Map<number, number[]>();
  for (const q of a.values()) rows.set(q.y, [...(rows.get(q.y) ?? []), q.x]);
  for (const xs of rows.values()) xs.sort((u, v) => u - v).forEach((x, i) => i && assert.ok(x - xs[i - 1] >= W, 'no overlap'));
  // laying out a laid-out network changes nothing
  const again = layoutPositions(items.map((q) => ({ ...q, ...a.get(q.id)! })));
  assert.deepEqual(again, a);
  // VOP-style columns
  const h = layoutPositions([it('a', 0, 0), it('b', 0, 0, 'a')], true);
  assert.ok(h.get('a')!.x < h.get('b')!.x && h.get('a')!.y === h.get('b')!.y);
});

test('quick marks: stored in scene.extras and saved with the scene', () => {
  const s = new Scene();
  assert.equal(quickMark(s, 1), null);
  setQuickMark(s, 3, { path: '/obj', x: 12, y: -4, z: 0.5 });
  assert.throws(() => setQuickMark(s, 6, { path: '/obj', x: 0, y: 0, z: 1 }));
  const s2 = reload(s);
  assert.deepEqual(quickMark(s2, 3), { path: '/obj', x: 12, y: -4, z: 0.5 });
  assert.equal(quickMark(s2, 2), null);
  (s2.extras.quickmarks as any)[4] = { path: '/obj', x: 'bad' };
  assert.equal(quickMark(s2, 4), null, 'malformed marks are ignored');
});

test('light links: absent entry means all objects', () => {
  const objs = ['/obj/a', '/obj/b', '/obj/c'], links: Record<string, string[]> = {};
  assert.ok(isLinked(links, '/obj/key', '/obj/b'));
  setLinked(links, '/obj/key', '/obj/b', false, objs);
  assert.deepEqual(links, { '/obj/key': ['/obj/a', '/obj/c'] });
  assert.ok(!isLinked(links, '/obj/key', '/obj/b') && isLinked(links, '/obj/fill', '/obj/b'));
  setLinked(links, '/obj/key', '/obj/b', true, objs);
  assert.deepEqual(links, {});
});
