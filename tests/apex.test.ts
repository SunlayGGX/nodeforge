import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { Scene } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { examples } from '../src/core/examples.ts';
import { BIPED, buildSkeleton, chainSpec, skelOf, worldOf, type JointSpec } from '../src/kinefx/skeleton.ts';
import { restBiped } from '../src/kinefx/character.ts';
import { OPS, ensureRigParms, evalRig, rigOf, rotateParm, type Rig } from '../src/apex/graph.ts';
import { RigBuilder, autorig, constraintComponent, fkComponent, ikComponent, sideOf } from '../src/apex/build.ts';
import { trackWeights, type Track } from '../src/apex/mixer.ts';

const FULL = { root: true, spine: 'fk' as const, head: true, arms: true, legs: true, ikfk: 1, scale: 1 };
const pos = (m: Matrix4) => new Vector3().setFromMatrixPosition(m);
const ctl = (r: ReturnType<typeof evalRig>, name: string) => pos(new Matrix4().fromArray(r.controls.find((c) => c.name === name)!.xform));
const maxDiff = (A: Matrix4[], B: Matrix4[]) => Math.max(...A.flatMap((m, j) => m.elements.map((x, k) => Math.abs(x - B[j].elements[k]))));
const boneLens = (g: Geometry, W: Matrix4[]) => {
  const sk = skelOf(g);
  return W.map((m, j) => (sk.parent[j] < 0 ? 0 : pos(m).distanceTo(pos(W[sk.parent[j]]))));
};

test('rig graph: zero controls give the rest pose (FK identity), FK rotates the subtree', () => {
  const skel = restBiped(1.8), W0 = worldOf(skel), sk = skelOf(skel);
  for (const spine of ['fk', 'spline'] as const) assert.ok(maxDiff(evalRig(autorig(skel, { ...FULL, spine }).rig, skel).W, W0) < 1e-9, spine);
  const b = new RigBuilder(skel);
  fkComponent(b, sk.names, { group: 'FK', size: 0.1, color: [1, 1, 1] });
  assert.ok(maxDiff(evalRig(b.rig(), skel).W, W0) < 1e-9);
  const r = evalRig(b.rig(), skel, { l_upperarm_fk_r: [0, 0, -40] }), j = (n: string) => sk.names.indexOf(n);
  assert.ok(pos(r.W[j('l_upperarm')]).distanceTo(pos(W0[j('l_upperarm')])) < 1e-9, 'pivot stays');
  assert.ok(pos(r.W[j('l_hand')]).y < pos(W0[j('l_hand')]).y - 0.1, 'arm swings down');
  assert.ok(pos(r.W[j('r_hand')]).distanceTo(pos(W0[j('r_hand')])) < 1e-9, 'other side untouched');
  boneLens(skel, r.W).forEach((l, k) => assert.ok(Math.abs(l - boneLens(skel, W0)[k]) < 1e-9));
});

test('two-bone IK reaches a reachable goal, keeps bone lengths, bends in the pole plane; FK/IK blend switches', () => {
  const skel = restBiped(1.8), W0 = worldOf(skel), sk = skelOf(skel), j = (n: string) => sk.names.indexOf(n);
  const { rig } = autorig(skel, FULL);
  const r = evalRig(rig, skel, { l_hand_ik_t: [-0.1, 0.4, 0.25], l_arm_pole_t: [0, 0.3, -0.2] });
  const goal = ctl(r, 'l_hand_ik'), pole = ctl(r, 'l_arm_pole');
  assert.ok(pos(r.W[j('l_hand')]).distanceTo(goal) < 1e-6);
  boneLens(skel, r.W).forEach((l, k) => assert.ok(Math.abs(l - boneLens(skel, W0)[k]) < 1e-6, sk.names[k]));
  const A = pos(r.W[j('l_upperarm')]), B = pos(r.W[j('l_forearm')]), n = goal.clone().sub(A).cross(pole.clone().sub(A)).normalize();
  assert.ok(Math.abs(B.clone().sub(A).dot(n)) < 1e-6, 'elbow in the root/goal/pole plane');
  const axis = goal.clone().sub(A).normalize(), side = (p: Vector3) => p.clone().sub(A).addScaledVector(axis, -p.clone().sub(A).dot(axis));
  assert.ok(side(B).dot(side(pole)) > 0, 'elbow on the pole side');
  // the hand takes the IK control's rotation
  const rot = evalRig(rig, skel, { l_hand_ik_r: [0, 0, 30] }), q = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(rot.W[j('l_hand')]));
  assert.ok(Math.abs(q.angleTo(new Quaternion()) - Math.PI / 6) < 1e-6);
  // FK mode ignores the goal; out-of-range switch values are clamped by the Math node
  const fk = evalRig(rig, skel, { l_hand_ik_t: [-0.1, 0.4, 0.25], l_arm_ikfk: 0 });
  assert.ok(maxDiff([fk.W[j('l_hand')]], [W0[j('l_hand')]]) < 1e-9);
  assert.ok(fk.controls.find((c) => c.name === 'l_hand_ik')!.hidden && !fk.controls.find((c) => c.name === 'l_hand_fk')!.hidden);
  const over = evalRig(rig, skel, { l_hand_ik_t: [-0.1, 0.4, 0.25], l_arm_ikfk: 5 });
  assert.ok(pos(over.W[j('l_hand')]).distanceTo(goal) < 1e-6);
  assert.equal(OPS.Math({ name: 'm', op: 'Math', fn: 'lerp' }, (p) => ({ a: 2, b: 4, c: 0.25 })[p], null!).value, 2.5);
});

test('multi-bone (FABRIK) IK reaches with bone lengths kept; spline IK keeps lengths on the curve', () => {
  const skel = buildSkeleton(chainSpec(5, 2, [0, 1, 0])), W0 = worldOf(skel), sk = skelOf(skel);
  const b = new RigBuilder(skel);
  ikComponent(b, 'joint5', { name: 'arm', parent: null, bones: 4, group: 'IK', size: 0.1, color: [1, 1, 1] });
  const r = evalRig(b.rig(), skel, { arm_ik_t: [0.7, -0.6, 0.2] });
  assert.ok(pos(r.W[5]).distanceTo(ctl(r, 'arm_ik')) < 1e-4);
  assert.ok(pos(r.W[1]).distanceTo(pos(W0[1])) < 1e-9, 'chain root stays');
  boneLens(skel, r.W).forEach((l, k) => assert.ok(Math.abs(l - boneLens(skel, W0)[k]) < 1e-6));
  const bip = restBiped(1.8), sp = evalRig(autorig(bip, { ...FULL, spine: 'spline' }).rig, bip, { spine_top_t: [0.15, -0.05, 0.1], spine_mid_t: [-0.05, 0, 0] });
  const bs = skelOf(bip), jn = (n: string) => bs.names.indexOf(n);
  boneLens(bip, sp.W).forEach((l, k) => assert.ok(Math.abs(l - boneLens(bip, worldOf(bip))[k]) < 1e-6, bs.names[k]));
  assert.ok(pos(sp.W[jn('spine')]).distanceTo(ctl(sp, 'spine_base')) < 1e-9);
  assert.ok(pos(sp.W[jn('neck')]).x > 0.05, 'chain bends toward the moved top control');
});

test('look-at aims the head at its target; constraints follow their control', () => {
  const skel = restBiped(1.8), sk = skelOf(skel), head = sk.names.indexOf('head');
  const { rig } = autorig(skel, FULL), node = rig.nodes.find((n) => n.op === 'LookAt')!;
  const r = evalRig(rig, skel, { head_aim_t: [0.4, 0.2, -0.1], cog_t: [0, -0.1, 0] });
  const aim = new Vector3().fromArray(node.axis!).applyMatrix4(new Matrix4().extractRotation(r.W[head]));
  assert.ok(aim.angleTo(ctl(r, 'head_aim').sub(pos(r.W[head]))) < 1e-6);
  const half = evalRig(rig, skel, { head_aim_t: [0.4, 0.2, -0.1], head_lookat: 0 });
  assert.ok(maxDiff([half.W[head]], [worldOf(skel)[head]]) < 1e-9, 'weight 0 leaves the head');
  const b = new RigBuilder(skel);
  b.control('driver', null, new Matrix4(), { shape: 'box', size: 0.1, color: [1, 1, 1], channels: 'tr', group: 'C' });
  constraintComponent(b, 'parent', 'l_hand', { target: 'driver', parent: null, group: 'C', size: 0.1, color: [1, 1, 1] });
  constraintComponent(b, 'point', 'r_hand', { target: 'driver', parent: null, group: 'C', size: 0.1, color: [1, 1, 1] });
  const c = evalRig(b.rig(), skel, { driver_t: [0.1, 0.2, 0.3], driver_r: [0, 90, 0] }), W0 = worldOf(skel), d = new Vector3(0.1, 0.2, 0.3);
  const lh = sk.names.indexOf('l_hand'), rh = sk.names.indexOf('r_hand');
  assert.ok(pos(c.W[rh]).distanceTo(pos(W0[rh]).add(d)) < 1e-6, 'point constraint translates');
  assert.ok(pos(c.W[lh]).distanceTo(pos(W0[lh]).applyAxisAngle(new Vector3(0, 1, 0), Math.PI / 2).add(d)) < 1e-6, 'parent constraint rotates and translates');
});

test('autorig names: test character and Mixamo-style skeletons get the expected controls', () => {
  const want = ['root', 'cog', 'spine_fk', 'chest_fk', 'neck_fk', 'head_aim', ...['l', 'r'].flatMap((s) =>
    [`${s}_clavicle_fk`, `${s}_upperarm_fk`, `${s}_forearm_fk`, `${s}_hand_fk`, `${s}_hand_ik`, `${s}_arm_pole`, `${s}_thigh_fk`, `${s}_shin_fk`, `${s}_foot_fk`, `${s}_foot_ik`, `${s}_leg_pole`, `${s}_toe_fk`])];
  const s = new Scene(), net = s.obj.add('geo').net!, tc = net.add('testcharacter'), ar = net.add('autorigbuilder');
  net.connect(tc, ar, 0, 1);
  const rig = rigOf(s.cook(ar))!;
  assert.equal(ar.error, undefined);
  assert.equal(ar.warning, undefined);
  assert.deepEqual(rig.nodes.filter((n) => n.op === 'TransformObject').map((n) => n.name).sort(), [...want].sort());
  assert.deepEqual(rig.nodes.filter((n) => n.op === 'Parm').map((n) => n.name).sort(), ['head_lookat', 'l_arm_ikfk', 'l_leg_ikfk', 'r_arm_ikfk', 'r_leg_ikfk']);
  // toggles drop components
  s.setParm(ar, 'arms', false);
  s.setParm(ar, 'spine', 'off');
  const names = rigOf(s.cook(ar))!.nodes.map((n) => n.name);
  assert.ok(!names.includes('l_hand_ik') && !names.includes('spine_fk') && names.includes('l_foot_ik'));
  // Mixamo-style names with a namespace
  const mix: Record<string, string> = { hips: 'Hips', spine: 'Spine', chest: 'Spine1', neck: 'Neck', head: 'Head', head_end: 'HeadTop_End', clavicle: 'Shoulder', upperarm: 'Arm', forearm: 'ForeArm', hand: 'Hand', hand_end: 'HandIndex1', thigh: 'UpLeg', shin: 'Leg', foot: 'Foot', toe: 'ToeBase', toe_end: 'Toe_End' };
  const rename = (n: string) => (n ? 'mixamorig:' + (n.startsWith('l_') ? 'Left' + mix[n.slice(2)] : n.startsWith('r_') ? 'Right' + mix[n.slice(2)] : mix[n]) : '');
  const mixamo = buildSkeleton(BIPED.map(([n, p, x, y, z]): JointSpec => [rename(n), rename(p), x, y, z]));
  const m = autorig(mixamo, FULL);
  assert.deepEqual(m.warnings, []);
  assert.equal(m.rig.nodes.filter((n) => n.op === 'TwoBoneIK').length, 4);
  assert.deepEqual([sideOf('upperarm_l'), sideOf('L_Hand'), sideOf('Leg')], [['l', 'upperarm'], ['l', 'Hand'], ['', 'Leg']]);
});

test('rig evaluate: keyed control values evaluate per frame; rotateParm round-trips a drag rotation', () => {
  const s = new Scene(), net = s.obj.add('geo').net!, tc = net.add('testcharacter'), ar = net.add('autorigbuilder'), ev = net.add('rigevaluate');
  net.connect(tc, ar, 0, 1), net.connect(ar, ev, 0);
  const rig = rigOf(s.cook(ar)) as Rig;
  assert.ok(ensureRigParms(ev, rig) > 40);
  assert.equal(ensureRigParms(ev, rig), 0, 'idempotent');
  for (const [c, v] of [['l_hand_ik_tx', -0.2], ['l_hand_ik_ty', 0.3]] as const) s.setKey(ev, c, 1, 0), s.setKey(ev, c, 11, v);
  const hand = (f: number) => {
    const g = s.cook(ev, f) as Geometry;
    assert.equal(ev.error, undefined);
    return new Vector3().fromArray(g.P, skelOf(g).names.indexOf('l_hand') * 3);
  };
  const h1 = hand(1), h6 = hand(6), h11 = hand(11);
  assert.ok(h11.distanceTo(h1.clone().add(new Vector3(-0.2, 0.3, 0))) < 1e-6);
  assert.ok(h6.x < h1.x - 0.01 && h6.x > h11.x + 0.01, 'in between at frame 6');
  assert.ok(ev.timeDep);
  // a world rotation turned into control parameters evaluates back to that rotation
  const space = new Matrix4().makeRotationY(0.4).setPosition(1, 2, 3), q = new Quaternion().setFromAxisAngle(new Vector3(1, 1, 0).normalize(), 1.1);
  const out = OPS.TransformObject({ name: 'c', op: 'TransformObject', control: { shape: 'circle', size: 1, color: [1, 1, 1], channels: 'r', group: 'g' } }, (p) => (p === 'parent' ? space : undefined), { parms: { c_r: rotateParm(space, q) }, controls: [] } as any);
  assert.ok(new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(out.xform as Matrix4)).angleTo(q) < 1e-5);
});

test('motion mixer: weights sum to 1 (crossfades in overlaps); the example cooks and blends', () => {
  const tracks: Track[] = [
    { clip: 0, start: 1, length: 60, speed: 1, blendin: 0, blendout: 20, weight: 1 },
    { clip: 1, start: 45, length: 60, speed: 1, blendin: 15, blendout: 0, weight: 2 },
  ];
  for (let f = -5; f <= 120; f += 0.5) {
    const w = trackWeights(tracks, f), sum = w.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `frame ${f}`);
    if (f > 45 && f < 61) assert.ok(w[0] > 0 && w[1] > 0, `overlap at ${f}`);
  }
  assert.deepEqual(trackWeights(tracks, 20), [1, 0]);
  assert.deepEqual(trackWeights(tracks, 200), [0, 1], 'holds the nearest track');
  const s = new Scene();
  examples['Motion mixer'](s);
  const mm = s.node('/obj/motion_mix/motionmixer1')!, pose = (f: number) => s.cook(mm, f) as Geometry;
  for (const f of [1, 60, 66, 100]) {
    const w = pose(f).detail['mixer:weights'] as number[];
    assert.equal(mm.error, undefined);
    assert.ok(Math.abs(w[0] + w[1] - 1) < 1e-9);
  }
  assert.ok((pose(66).detail['mixer:weights'] as number[]).every((w) => w > 0.1), 'walk and run blend at frame 66');
  const walk = s.cook(s.node('/obj/motion_mix/walk')!) as Geometry, a = pose(10);
  assert.equal(a.numPoints, (walk.detail.clipinfo as { joints: number }).joints);
});

test('rig component SOPs chain into one rig; rig controls restyles; missing joints are errors', () => {
  const s = new Scene(), net = s.obj.add('geo').net!, sk = net.add('skeleton');
  const steps: Record<string, string | number | boolean>[] = [
    { type: 'fk', joints: 'spine chest' }, { type: 'ik', joint: 'l_foot' }, { type: 'ik', joint: 'r_hand', bones: 3, pole: false },
    { type: 'lookat', joint: 'head' }, { type: 'spline', joints: 'tail' }, { type: 'orient', joint: 'neck', target: 'chest_fk' },
  ];
  let prev = sk;
  const comps = steps.map((parms) => {
    const n = net.add('rigcomponent', { parms });
    net.connect(prev, n, 0);
    return (prev = n);
  });
  const rc = net.add('rigcontrols', { parms: { controls: 'l_*', shape: 'sphere', size: 2 } }), ev = net.add('rigevaluate');
  net.connect(comps[3], rc, 0), net.connect(rc, ev, 0);
  const g = s.cook(ev) as Geometry, rig = rigOf(g)!;
  assert.equal(ev.error, undefined);
  assert.deepEqual(rig.nodes.filter((n) => n.control).map((n) => n.name), ['spine_fk', 'chest_fk', 'l_foot_ik', 'l_foot_pole', 'r_hand_ik', 'head_aim']);
  assert.ok(rig.nodes.some((n) => n.op === 'MultiBoneIK') && rig.nodes.some((n) => n.op === 'TwoBoneIK'));
  assert.deepEqual(rig.nodes.filter((n) => n.name.startsWith('l_')).map((n) => n.control!.shape), ['sphere', 'sphere']);
  assert.ok(maxDiff(worldOf(g), worldOf(s.cook(sk) as Geometry)) < 1e-9, 'rest pose');
  s.cook(comps[4]);
  assert.match(comps[4].error ?? '', /No joint named "tail"/);
  s.cook(comps[5]);
  assert.match(comps[5].error ?? '', /Input 1 has no joints|tail/, 'errors propagate as an empty input');
});

test('examples: autorig and mixer scenes cook without errors and the keyed rig moves', () => {
  const s = new Scene();
  examples['Autorig and animate'](s);
  const bd = s.node('/obj/rigged_character/bonedeform1')!, a = s.cook(bd, 1) as Geometry, b = s.cook(bd, 24) as Geometry;
  assert.deepEqual([...s.walk()].filter((n) => n.error).map((n) => n.path()), []);
  let moved = 0;
  for (let i = 0; i < a.P.length; i++) moved = Math.max(moved, Math.abs(a.P[i] - b.P[i]));
  assert.ok(moved > 0.2, 'the keyed hand / cog / head move the skinned mesh');
});
