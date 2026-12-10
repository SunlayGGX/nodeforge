import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry } from '../src/core/geometry.ts';
import {
  Scene, P, defineSop, applyPreset, foldSpare, insertInstance, makePreset, multiCount, readPresets, removeInstance,
  revertParm, unfoldSpare, writePresets, type Node,
} from '../src/core/scene.ts';
import '../src/nodes/index.ts';

defineSop({
  type: 'test_multi', label: 'Multi Test', inputs: 0,
  parms: [
    P.multi('joints', 'Joints', [P.string('joint#', 'Joint #', ''), P.vec3('r#', 'Rotate', [0, 0, 0])], { default: 1 }),
    P.float('ref', 'Ref', 0),
    P.float('amount', 'Amount', 0.5, { min: 0, max: 1, hard: 'both' }),
  ],
  cook: () => new Geometry(),
});

function node(type = 'test_multi', parms = {}): { s: Scene; n: Node } {
  const s = new Scene();
  return { s, n: s.obj.add('geo', { name: 'geo1' }).net!.add(type, { name: 'mp1', parms }) };
}

test('multiparm evaluates to one object per instance, with expressions and ch() on instance parms', () => {
  const { s, n } = node();
  assert.deepEqual(s.evalParms(n).joints, [{ joint: '', r: [0, 0, 0] }]);
  s.setParm(n, 'joints', 3);
  s.setParm(n, 'joint2', 'knee');
  s.setParm(n, 'r2', ['$F', 0, 45]);
  s.setParm(n, 'ref', 'ch("r2x") + ch("joints")');
  const p = s.evalParms(n, 5);
  assert.equal(p.joints.length, 3);
  assert.deepEqual(p.joints[1], { joint: 'knee', r: [5, 0, 45] });
  assert.equal(p.ref, 8);
  assert.equal('joint2' in p, false, 'instance parms only appear inside the array');
  assert.ok(n.timeDep);
  assert.deepEqual(n.allParms().map((d) => d.name), ['joints', 'joint1', 'r1', 'joint2', 'r2', 'joint3', 'r3', 'ref', 'amount']);
  assert.equal(s.parm(n, 'r3')[2], 0);
});

test('keyframes on instance parms use channelNames (r1x) and follow insert / remove / resize', () => {
  const { s, n } = node();
  const d = n.parmDef('joints')!;
  s.setParm(n, 'joints', 2);
  s.setParm(n, 'joint1', 'hip');
  assert.throws(() => s.setParm(n, 'joints', 'oops'), /number of instances/);
  assert.equal(multiCount(d, n), 2, 'a bad count keeps the instances');
  s.setKey(n, 'r1x', 1, 0);
  s.setKey(n, 'r1x', 11, 10);
  assert.equal(s.evalParms(n, 6).joints[0].r[0], 5);
  insertInstance(n, d, 1);
  assert.equal(multiCount(d, n), 3);
  assert.equal(n.parms.joint1, undefined);
  assert.equal(n.parms.joint2, 'hip');
  assert.ok(n.channels.r2x && !n.channels.r1x);
  assert.equal(s.parm(n, 'r2', 6)[0], 5);
  removeInstance(n, d, 1);
  assert.equal(n.parms.joint1, 'hip');
  assert.ok(n.channels.r1x && !n.channels.r2x);
  s.setParm(n, 'joints', 0);
  assert.deepEqual(Object.keys(n.channels), []);
  assert.equal(n.parms.joint1, undefined);
  assert.deepEqual(s.evalParms(n).joints, []);
});

test('multiparm values, channels and locks survive save / load', () => {
  const { s, n } = node();
  s.setParm(n, 'joints', 2);
  s.setParm(n, 'joint2', 'neck');
  s.setKey(n, 'r2y', 1, 0);
  s.setKey(n, 'r2y', 25, 90);
  n.lockedParms = ['ref'];
  const s2 = new Scene();
  s2.load(JSON.parse(JSON.stringify(s.toJSON())));
  const m = s2.node('/obj/geo1/mp1')!;
  assert.deepEqual(s2.evalParms(m, 13).joints, s.evalParms(n, 13).joints);
  assert.deepEqual(m.lockedParms, ['ref']);
});

test('old files: numbered slot values without a count become multiparm instances', () => {
  const { s, n } = node('rigpose', { joint3: 'spine', r3: [10, 0, 0] });
  const p = s.evalParms(n);
  assert.equal(p.joints.length, 3);
  assert.deepEqual(p.joints[2], { joint: 'spine', r: [10, 0, 0], t: [0, 0, 0] });
  const ik = node('ikchains', { tip1: 'l_foot', tip2: 'r_hand', goal2: [0, 1, 0] });
  assert.deepEqual(ik.s.evalParms(ik.n).chains.map((c: any) => c.tip), ['l_foot', 'r_hand']);
  // channels alone also count, and the old first-row defaults of Assign Material are kept
  const keyed = node('rigpose');
  keyed.n.channels.r2x = [{ f: 1, v: 3 }];
  assert.equal(keyed.s.evalParms(keyed.n).joints.length, 2);
  const s3 = new Scene();
  const asg = s3.mgr('stage').add('assignmaterial');
  assert.deepEqual(s3.evalParms(asg).nummaterials, [{ primpattern: '/*', matspecpath: '/materials/principledshader1' }]);
  // an inserted first row starts empty and the old first row keeps its values
  insertInstance(asg, asg.parmDef('nummaterials')!, 1);
  assert.deepEqual(s3.evalParms(asg).nummaterials.map((r: any) => r.primpattern), ['/*', '/*']);
  assert.equal(asg.parms.primpattern2, '/*');
});

test('revert to default, hard limits and locked parms', () => {
  const { s, n } = node();
  s.setParm(n, 'joints', 2);
  s.setParm(n, 'joint2', 'x');
  s.setKey(n, 'r2z', 1, 4);
  revertParm(n, n.parmDef('r2')!);
  assert.equal(n.channels.r2z, undefined);
  assert.equal(n.parms.joint2, 'x');
  revertParm(n, n.parmDef('joints')!);
  assert.deepEqual(n.parms, {});
  assert.equal(s.evalParms(n).joints.length, 1);
  s.setParm(n, 'amount', 5);
  assert.equal(s.parm(n, 'amount'), 1);
  s.setParm(n, 'amount', '-2');
  assert.equal(s.parm(n, 'amount'), 0);
  n.lockedParms = ['amount', 'r1'];
  assert.throws(() => s.setParm(n, 'amount', 0.2), /locked/);
  assert.throws(() => s.setKey(n, 'r1y', 1, 2), /locked/);
  s.setParm(n, 'ref', 3);
  assert.equal(s.parm(n, 'ref'), 3);
});

test('presets round trip through a storage and keep locked parms', () => {
  const { s, n } = node();
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  s.setParm(n, 'joints', 2);
  s.setParm(n, 'joint2', 'arm');
  s.setKey(n, 'r1x', 1, 1);
  s.setParm(n, 'ref', 7);
  writePresets(store, n.type, { pose: makePreset(n), bad: { parms: 3 } as any });
  const presets = readPresets(store, n.type);
  assert.deepEqual(Object.keys(presets), ['pose']);
  assert.deepEqual(readPresets({ getItem: () => '{not json' }, n.type), {});
  const { s: s2, n: m } = node();
  s2.setParm(m, 'ref', 1);
  applyPreset(m, presets.pose, [m.parmDef('ref')!]);
  assert.equal(s2.parm(m, 'ref'), 1);
  assert.deepEqual(s2.evalParms(m).joints, s.evalParms(n).joints);
  assert.deepEqual(m.channels, n.channels);
});

test('spare multiparms: Edit Parameter Interface fold / unfold and evaluation', () => {
  const block = P.multi('pts', 'Points', [P.float('w#', 'Weight #', 1)], { default: 2 });
  const flat = unfoldSpare([P.float('a', 'A', 0), block, P.toggle('b', 'B', false)]);
  assert.deepEqual(flat.map((d) => d.name), ['a', 'pts', 'w#', 'b']);
  const folded = foldSpare(flat);
  assert.deepEqual(folded.map((d) => d.name), ['a', 'pts', 'b']);
  assert.deepEqual(folded[1].template!.map((d) => d.name), ['w#']);
  assert.throws(() => foldSpare([P.float('x#', 'X', 0)]), /multiparm/);
  const { s, n } = node();
  n.spare = JSON.parse(JSON.stringify(folded));
  s.setParm(n, 'w2', 3);
  assert.deepEqual(s.evalParms(n).pts, [{ w: 1 }, { w: 3 }]);
  assert.equal(s.parm(n, 'ref') + Number(s.evalExpression('ch("w2")', n, 1)), 3);
});
