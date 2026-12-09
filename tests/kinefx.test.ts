import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, Vector3 } from 'three';
import { Geometry } from '../src/core/geometry.ts';
import { Scene, type Node } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { examples } from '../src/core/examples.ts';
import { BIPED, buildSkeleton, fk, localsOf, skelOf, worldOf } from '../src/kinefx/skeleton.ts';
import { agentOf } from '../src/kinefx/crowd.ts';

const sop = () => {
  const s = new Scene();
  return { s, net: s.obj.add('geo').net! };
};
const at = (g: Geometry, i: number) => new Vector3().fromArray(g.P, i * 3);
const named = (g: Geometry, n: string) => (g.points.name.data as string[]).indexOf(n);

test('FK local <-> world round trip', () => {
  const g = buildSkeleton(BIPED), sk = skelOf(g);
  assert.equal(sk.order.length, sk.n);
  assert.equal(sk.order.filter((j) => sk.parent[j] < 0).length, 1);
  const L = localsOf(sk, worldOf(g)).map((m, j) => m.clone().multiply(new Matrix4().makeRotationFromEuler({ x: j * 0.1, y: -j * 0.07, z: 0.3, order: 'XYZ' } as any)));
  const W = fk(sk, L), back = localsOf(sk, W), W2 = fk(sk, back);
  for (let j = 0; j < sk.n; j++) for (let k = 0; k < 16; k++) {
    assert.ok(Math.abs(back[j].elements[k] - L[j].elements[k]) < 1e-9);
    assert.ok(Math.abs(W2[j].elements[k] - W[j].elements[k]) < 1e-9);
  }
});

test('joint capture: weights sum to 1 over at most 4 joints; rest-pose bone deform is identity', () => {
  const { s, net } = sop();
  const tc = net.add('testcharacter'), cap = net.add('jointcaptureproximity'), def = net.add('bonedeform'), dq = net.add('bonedeform', { parms: { method: 'dualquat' } });
  net.connect(tc, cap, 0, 0), net.connect(tc, cap, 1, 1);
  for (const d of [def, dq]) net.connect(cap, d, 0), net.connect(tc, d, 1, 1), net.connect(tc, d, 2, 1);
  const g = s.cook(cap) as Geometry, idx = g.points.capture_idx.data, w = g.points.capture_w.data;
  const nj = (g.detail.capture_names as string[]).length;
  assert.ok(g.numPoints > 200);
  for (let i = 0; i < g.numPoints; i++) {
    let sum = 0, used = 0;
    for (let k = 0; k < 4; k++) if (idx[i * 4 + k] >= 0) (sum += w[i * 4 + k]), used++, assert.ok(idx[i * 4 + k] < nj);
    assert.ok(Math.abs(sum - 1) < 1e-9 && used >= 1 && used <= 4);
  }
  for (const d of [def, dq]) {
    const out = s.cook(d) as Geometry;
    assert.equal(d.error, undefined);
    for (let i = 0; i < g.P.length; i++) assert.ok(Math.abs(out.P[i] - g.P[i]) < 1e-6);
  }
});

test('IK reaches a reachable goal and keeps bone lengths', () => {
  const { s, net } = sop();
  const sk = net.add('skeleton'), ik = net.add('ikchains', { parms: { tip1: 'l_foot', goal1: [0.25, 0.35, 0.3], tip2: 'r_hand', goal2: [-0.5, 1.4, 0.3] } });
  net.connect(sk, ik, 0);
  const a = s.cook(sk) as Geometry, b = s.cook(ik) as Geometry;
  assert.equal(ik.error, undefined);
  assert.ok(at(b, named(b, 'l_foot')).distanceTo(new Vector3(0.25, 0.35, 0.3)) < 1e-4);
  assert.ok(at(b, named(b, 'r_hand')).distanceTo(new Vector3(-0.5, 1.4, 0.3)) < 1e-4);
  const ska = skelOf(a);
  for (let j = 0; j < ska.n; j++) if (ska.parent[j] >= 0) assert.ok(Math.abs(at(a, j).distanceTo(at(a, ska.parent[j])) - at(b, j).distanceTo(at(b, ska.parent[j]))) < 1e-6);
});

test('motion clip evaluation loops', () => {
  const { s, net } = sop();
  const tc = net.add('testcharacter', { parms: { inplace: false } }), clip = net.add('motionclip', { parms: { start: 1, end: 32, inplace: true } });
  const e1 = net.add('motionclipevaluate', { parms: { frame: 5.5 } }), e2 = net.add('motionclipevaluate', { parms: { frame: 5.5 + 32 } });
  net.connect(tc, clip, 0, 2), net.connect(clip, e1, 0), net.connect(clip, e2, 0);
  const c = s.cook(clip) as Geometry, info = c.detail.clipinfo as { samples: number; speed: number; joints: number };
  assert.equal(info.samples, 32);
  assert.equal(c.numPoints, 32 * info.joints);
  assert.ok(Math.abs(info.speed - 1.4 / (32 / 24)) < 0.05, `speed ${info.speed}`);
  const a = s.cook(e1) as Geometry, b = s.cook(e2) as Geometry;
  assert.equal(a.numPoints, info.joints);
  for (let i = 0; i < a.P.length; i++) assert.ok(Math.abs(a.P[i] - b.P[i]) < 1e-9);
  // the 5.5 sample is between frames 5 and 6 of the source
  const f5 = s.cook(tc, 5, 2) as Geometry, r5 = at(f5, 0), ra = at(a, 0);
  assert.ok(Math.abs(ra.y - r5.y) < 0.02);
});

/** Agent network from the Crowd example, cooked on `count` points. */
function crowdNet(count: number) {
  const s = new Scene();
  examples['Crowd'](s);
  const net = s.node('/obj/crowd')!.net!;
  const n = (name: string) => net.byName(name)!;
  if (count) s.setParm(n('start_points'), 'rows', Math.round(Math.sqrt(count))), s.setParm(n('start_points'), 'cols', Math.round(Math.sqrt(count)));
  return { s, n };
}

test('crowd source: one packed agent per point, payloads shared', () => {
  const { s, n } = crowdNet(1000);
  const src = s.cook(n('crowdsource1')) as Geometry, agent = s.cook(n('agent1')) as Geometry;
  assert.equal(n('crowdsource1').error, undefined, n('crowdsource1').error);
  assert.equal(src.prims.length, 1024);
  const def = agentOf(agent.prims[0].packed!.geo)!.def;
  const K = def.clips[0].frames.length, payloads = new Set(src.prims.map((p) => p.packed!.geo));
  assert.equal(def.clips.length, 3);
  assert.ok(payloads.size <= def.clips.length * K, `${payloads.size} payloads`);
  assert.ok(src.prims.every((p) => agentOf(p.packed!.geo)?.def === def));
});

test('crowd solver keeps agents apart and moves them to the goal', () => {
  const { s, n } = crowdNet(0);
  const solver: Node = n('crowdsolver1');
  const first = s.cook(solver, 1) as Geometry, g = s.cook(solver, 60) as Geometry;
  assert.equal(solver.error, undefined, solver.error);
  const pts = g.prims.map((p) => at(g, p.pts[0]));
  let dmin = Infinity;
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) dmin = Math.min(dmin, Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z));
  assert.ok(dmin > 0.6 * 0.9, `min distance ${dmin}`);
  const meanZ = (geo: Geometry) => geo.prims.reduce((a, p) => a + geo.P[p.pts[0] * 3 + 2], 0) / geo.prims.length;
  assert.ok(meanZ(g) > meanZ(first) + 2);
  // deterministic
  const s2 = crowdNet(0);
  const g2 = s2.s.cook(s2.n('crowdsolver1'), 60) as Geometry;
  assert.deepEqual(g2.P, g.P);
});

test('Character walk example cooks', () => {
  const s = new Scene();
  examples['Character walk'](s);
  const obj = s.node('/obj/character')!;
  const g = s.objectGeometry(obj, 12)!;
  for (const n of obj.net!.list()) assert.equal(n.error, undefined, `${n.name}: ${n.error}`);
  assert.ok(g.numPoints > 200 && g.prims.length > 200);
});

test('glTF character conversion matches three.js skinning', async () => {
  const THREE = await import('three');
  const { prepareCharacter, characterPoseAt } = await import('../src/kinefx/import.ts');
  const { bindMatrices, deform, posedMatrices } = await import('../src/kinefx/skin.ts');
  const b0 = new THREE.Bone(), b1 = new THREE.Bone();
  b0.name = 'root', b1.name = 'arm', b1.position.set(0, 1, 0), b0.add(b1);
  const geo = new THREE.CylinderGeometry(0.1, 0.1, 2, 6, 4).translate(0, 1, 0);
  const n = geo.attributes.position.count, si: number[] = [], sw: number[] = [];
  for (let v = 0; v < n; v++) {
    const w = Math.min(1, Math.max(0, geo.attributes.position.getY(v) - 0.5));
    si.push(0, 1, 0, 0), sw.push(1 - w, w, 0, 0);
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4)).setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const mesh = new THREE.SkinnedMesh(geo), root = new THREE.Group();
  mesh.add(b0), root.add(mesh), mesh.position.set(0.5, 0, 0);
  root.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton([b0, b1]));
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 1);
  const clip = new THREE.AnimationClip('bend', 1, [new THREE.QuaternionKeyframeTrack('arm.quaternion', [0, 1], [0, 0, 0, 1, ...q.toArray()])]);
  const src = { scene: root, animations: [clip] };
  const pr = prepareCharacter(src);
  assert.equal(pr.rest.numPoints, n);
  assert.deepEqual(pr.capture.points.name.data, ['root', 'arm']);
  const pose = characterPoseAt(src, '', 0.5);
  const out = deform(pr.rest, bindMatrices(pr.rest, pr.capture), posedMatrices(pr.rest, pose));
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
    assert.ok(v.distanceTo(new THREE.Vector3().fromArray(out.P, i * 3)) < 1e-5, `vertex ${i}`);
  }
});
