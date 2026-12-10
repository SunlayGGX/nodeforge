// Node pack: apex — graph-based rigging. Rig graphs (src/apex/graph.ts) live in the skeleton's detail (`apex:rig`):
// Autorig Builder / Rig Component / Rig Controls build and edit them, Rig Evaluate poses the skeleton from keyframeable
// control parameters, Motion Mixer layers motion clips on tracks.
import { Vector3 } from 'three';
import { defineSop, P } from '../core/scene.ts';
import type { Geometry } from '../core/geometry.ts';
import { buildObject, examples } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { globMatcher, setPose } from '../kinefx/skeleton.ts';
import { clipInfo } from '../kinefx/clip.ts';
import { CONTROLS_KEY, RIG_KEY, ensureRigParms, evalRig, rigOf, type Rig, type Shape } from '../apex/graph.ts';
import { RigBuilder, autorig, constraintComponent, fkComponent, ikComponent, lookAtComponent, splineComponent } from '../apex/build.ts';
import { mixClips, type Track } from '../apex/mixer.ts';

registerIcon('rig', '<circle cx="12" cy="12" r="8"/><path d="M8 16l8-8"/><circle cx="8" cy="16" r="1.6"/><circle cx="16" cy="8" r="1.6"/>', '#ffcf5a');
registerIcon('animate', '<circle cx="12" cy="12" r="8" stroke-dasharray="3 2"/><path d="M12 8v8M8 12h8"/>', '#ffcf5a');
registerIcon('mixer', '<rect x="3" y="5" width="11" height="5" rx="1"/><rect x="9" y="14" width="12" height="5" rx="1"/><path d="M9 10l5 4"/>', '#c7a6ff');

const needSkel = (g: Geometry) => {
  if (!g.numPoints) throw new Error('Input 1 has no joints');
};
const needRig = (g: Geometry | null): Rig => {
  const r = rigOf(g);
  if (!r) throw new Error('Input has no rig (apex:rig): use Autorig Builder or Rig Component first');
  return r;
};
const withRig = (src: Geometry, rig: Rig) => {
  const out = src.clone();
  out.detail[RIG_KEY] = rig;
  return out;
};

defineSop({
  type: 'autorigbuilder', label: 'Autorig Builder', category: 'Rigging', icon: 'rig', inputs: 1, minInputs: 1, inputLabels: ['Skeleton (rest pose)'],
  parms: [
    P.toggle('root', 'Root and COG', true),
    P.menu('spine', 'Spine', ['fk', 'spline', 'off'], { menuLabels: ['FK', 'Spline IK', 'Off'] }),
    P.toggle('head', 'Neck and Head Look-At', true),
    P.toggle('arms', 'Arms (FK/IK, pole vectors)', true),
    P.toggle('legs', 'Legs (FK/IK, pole vectors)', true),
    P.float('ikfk', 'Initial IK/FK Blend', 1, { min: 0, max: 1, help: '1 = IK, 0 = FK. Each limb gets its own switch parameter on Rig Evaluate' }),
    P.float('ctrlscale', 'Control Scale', 1, { min: 0.05 }),
  ],
  help:
    'Builds a biped rig graph from joint names (test character, Mixamo- and Unreal-style names: hips/pelvis, spine*, neck, head, ' +
    'clavicle/shoulder, upperarm/arm, forearm/lowerarm, hand, thigh/upleg, shin/calf/leg, foot, toe/ball with l_/r_, Left/Right or _l/_r sides). ' +
    'Components: root and COG controls, an FK or spline-IK spine, a neck FK control and a head look-at target, and for arms and legs FK ' +
    'controls, an IK goal (which also orients the hand / foot) with a pole vector, and an IK/FK blend parameter. The rig is stored in the ' +
    'skeleton detail (apex:rig); evaluate it with Rig Evaluate.',
  cook([src], p, ctx) {
    needSkel(src);
    const { rig, warnings } = autorig(src, { root: p.root, spine: p.spine, head: p.head, arms: p.arms, legs: p.legs, ikfk: p.ikfk, scale: p.ctrlscale });
    if (warnings.length) ctx.warn(warnings.join('; '));
    return withRig(src, rig);
  },
});

const CONSTRAINTS = ['parent', 'point', 'orient'];
defineSop({
  type: 'rigcomponent', label: 'Rig Component', category: 'Rigging', icon: 'rig', inputs: 1, minInputs: 1, inputLabels: ['Skeleton (with or without a rig)'],
  parms: [
    P.menu('type', 'Component', ['fk', 'ik', 'lookat', 'spline', 'parent', 'point', 'orient'], { menuLabels: ['FK', 'IK', 'Look At', 'Spline IK', 'Parent Constraint', 'Point Constraint', 'Orient Constraint'] }),
    P.string('joints', 'Joints', '', { hideWhen: (p) => p.type !== 'fk' && p.type !== 'spline', help: 'FK: glob patterns (spine chest l_*). Spline IK: the chain from root to tip, space separated' }),
    P.string('joint', 'Joint', '', { hideWhen: (p) => p.type === 'fk' || p.type === 'spline', help: 'IK: the tip joint. Look At and constraints: the driven joint' }),
    P.int('bones', 'Bones', 2, { min: 2, hideWhen: (p) => p.type !== 'ik', help: '2 = two-bone IK; more = multi-bone FABRIK IK' }),
    P.toggle('pole', 'Pole Vector', true, { hideWhen: (p) => p.type !== 'ik' }),
    P.vec3('aim', 'Aim Direction', [0, 0, 1], { hideWhen: (p) => p.type !== 'lookat', help: 'World direction the joint aims along in the rest pose; the target goes there' }),
    P.float('dist', 'Target Distance', 0.5, { hideWhen: (p) => p.type !== 'lookat' }),
    P.int('count', 'Controls', 3, { min: 2, hideWhen: (p) => p.type !== 'spline', help: 'At least the joint count puts one control on each joint (exact rest pose); fewer are spread along the chain' }),
    P.string('target', 'Target Control', '', { hideWhen: (p) => !CONSTRAINTS.includes(p.type), help: 'Existing control to follow; empty creates a control on the joint' }),
    P.string('name', 'Name', '', { help: 'Control name prefix (default: from the joint)' }),
    P.string('parent', 'Parent Control', 'root', { help: 'Control that new IK goals, poles, look-at targets and constraint controls follow; empty = rig origin' }),
    P.string('group', 'Folder', 'Components', { help: 'Parameter folder of the new controls on Rig Evaluate' }),
    P.float('size', 'Control Size', 0.08, { min: 0 }),
    P.color('color', 'Control Color', [0.55, 0.95, 0.45]),
  ],
  help:
    'Adds one component to the rig graph in the skeleton detail (or starts a new rig): FK controls on chosen joints, two-bone or FABRIK ' +
    'IK with a goal and pole control, a look-at target, a spline IK chain driven by controls along it, or a parent / point / orient ' +
    'constraint to a control. Components evaluate in the order they are added, so add parents first.',
  cook([src], p, ctx) {
    needSkel(src);
    const b = new RigBuilder(src, rigOf(src)), pname = String(p.parent).trim();
    const parent = pname ? b.controlWire(pname) : null;
    if (pname && !parent && pname !== 'root') ctx.warn(`No control "${pname}": parented to the rig origin`);
    const look = { group: p.group || 'Components', size: p.size, color: p.color }, joint = String(p.joint).trim();
    if (p.type !== 'fk' && p.type !== 'spline' && !joint) throw new Error('Set the Joint');
    if (p.type === 'fk') {
      const js = b.sk.names.filter(globMatcher(p.joints));
      if (!js.length) throw new Error(`No joint matches "${p.joints}"`);
      fkComponent(b, js, look);
    } else if (p.type === 'ik') ikComponent(b, joint, { ...look, name: p.name || joint, parent, bones: p.bones, pole: p.pole });
    else if (p.type === 'lookat') lookAtComponent(b, joint, { ...look, name: (p.name || joint) + '_aim', parent, aim: new Vector3(p.aim[0], p.aim[1], p.aim[2]), dist: p.dist });
    else if (p.type === 'spline') splineComponent(b, String(p.joints).trim().split(/\s+/), { ...look, name: p.name || 'spline', count: p.count });
    else constraintComponent(b, p.type, joint, { ...look, target: String(p.target).trim(), parent });
    return withRig(src, b.rig());
  },
});

defineSop({
  type: 'rigcontrols', label: 'Rig Controls', category: 'Rigging', icon: 'rig', inputs: 1, minInputs: 1, inputLabels: ['Rigged skeleton'],
  parms: [
    P.string('controls', 'Controls', '*', { help: 'Glob patterns of control names (l_* *_ik cog)' }),
    P.menu('shape', 'Shape', ['keep', 'circle', 'box', 'sphere', 'arrow'], { menuLabels: ['Keep', 'Circle', 'Box', 'Sphere', 'Arrow'] }),
    P.float('size', 'Size Scale', 1, { min: 0 }),
    P.toggle('setcolor', 'Set Color', false),
    P.color('color', 'Color', [1, 0.8, 0.2], { hideWhen: (p) => !p.setcolor }),
  ],
  help: 'Sets the shape (circle, box, sphere, arrow), size and color of rig controls, as drawn by the Rig Animate State.',
  cook([src], p, ctx) {
    needRig(src);
    const out = src.clone(), match = globMatcher(p.controls || '*');
    let n = 0;
    for (const node of (out.detail[RIG_KEY] as Rig).nodes) {
      if (!node.control || !match(node.name)) continue;
      n++;
      if (p.shape !== 'keep') node.control.shape = p.shape as Shape;
      node.control.size *= p.size;
      if (p.setcolor) node.control.color = [...p.color];
    }
    if (!n) ctx.warn(`No control matches "${p.controls}"`);
    return out;
  },
});

defineSop({
  type: 'rigevaluate', label: 'Rig Evaluate', category: 'Rigging', icon: 'rig', inputs: 1, minInputs: 1, inputLabels: ['Rigged skeleton'],
  parms: [P.button('mkparms', 'Create Control Parameters', { help: 'Adds spare parameters for every control (<control>_t / _r) and rig parameter (IK/FK switches)' })],
  buttons: {
    mkparms: (node, scene) => {
      const c = node.inputConn(0);
      ensureRigParms(node, needRig(c ? scene.cook(c.node, scene.frame, c.out) : null));
      scene.touch();
    },
  },
  help:
    'Evaluates the rig graph in the skeleton detail and outputs the posed skeleton (connect it to Bone Deform as the animated pose). ' +
    'Control values are spare parameters named <control>_t (translate) and <control>_r (rotate, degrees) plus rig parameters such as ' +
    'l_arm_ikfk; keyframe them to animate. Create them with the button, or pose controls in the Scene View with Edit > Rig Animate ' +
    'State (K sets keys). Missing parameters count as zero (the rest pose).',
  cook([src], p) {
    const { sk, W, controls } = evalRig(needRig(src), src, p);
    const out = setPose(src.clone(), sk, W);
    out.detail[CONTROLS_KEY] = controls;
    return out;
  },
});

defineSop({
  type: 'motionmixer', label: 'Motion Mixer', category: 'Characters', icon: 'mixer', inputs: 4, minInputs: 1, inputLabels: ['Clip 1', 'Clip 2', 'Clip 3', 'Clip 4'],
  parms: [
    P.toggle('loop', 'Loop Clips', true, { help: 'Clips repeat while their track lasts' }),
    P.multi('tracks', 'Tracks', [
      P.string('clip#', 'Clip #', '1', { help: 'Clip name (Motion Clip "Clip Name") or input number' }),
      P.float('start#', 'Start Frame', 1),
      P.float('length#', 'Length', 48, { min: 1 }),
      P.float('speed#', 'Speed', 1),
      P.float('blendin#', 'Blend In', 0, { min: 0 }),
      P.float('blendout#', 'Blend Out', 0, { min: 0 }),
      P.float('weight#', 'Weight', 1, { min: 0 }),
    ], { default: 1 }),
  ],
  timeDependent: () => true,
  help:
    'Layers motion clips (Motion Clip outputs) on tracks: each track plays a clip from its start frame for its length at its speed, ' +
    'fading in and out over the blend frames. Overlapping tracks crossfade joint by joint in local space with their weights ' +
    'normalized to sum to 1; between tracks the nearest one holds. Edit the tracks in the Motion Mixer pane. Output detail ' +
    "mixer:weights lists each track's weight at the current frame.",
  cook(inputs, p, ctx) {
    const names = inputs.map((g) => clipInfo(g)?.name ?? ''), tracks: Track[] = [], slot: number[] = [];
    (p.tracks as Record<string, any>[]).forEach((t, i) => {
      const key = String(t.clip).trim();
      if (!key) return;
      const idx = /^\d+$/.test(key) ? +key - 1 : names.indexOf(key);
      if (!inputs[idx]?.numPoints) return void ctx.warn(`Track ${i + 1}: no clip "${key}"`);
      if (!names[idx]) throw new Error(`Input ${idx + 1} is not a motion clip (use Motion Clip)`);
      tracks.push({ clip: idx, start: t.start, length: Math.max(1e-3, t.length), speed: t.speed, blendin: Math.max(0, t.blendin), blendout: Math.max(0, t.blendout), weight: Math.max(0, t.weight) });
      slot.push(i);
    });
    if (!tracks.length) throw new Error('No tracks: add a track with a clip name or input number');
    const { pose, weights } = mixClips(inputs, tracks, ctx.frame, p.loop);
    const w = new Array<number>(p.tracks.length).fill(0);
    slot.forEach((s, k) => (w[s] = weights[k]));
    pose.detail['mixer:weights'] = w;
    return pose;
  },
});

// ================================================================================ examples

examples['Autorig and animate'] = (s) => {
  const obj = buildObject(s, 'rigged_character', {
    character: { type: 'testcharacter', x: 0, y: 0, parms: { clip: 'idle' } },
    capture: { type: 'jointcaptureproximity', x: -160, y: 80, inputs: ['character:0', 'character:1'] },
    autorigbuilder1: { type: 'autorigbuilder', x: 140, y: 80, inputs: ['character:1'] },
    rigevaluate1: { type: 'rigevaluate', x: 140, y: 150, inputs: ['autorigbuilder1'] },
    bonedeform1: { type: 'bonedeform', x: 0, y: 230, inputs: ['capture', 'character:1', 'rigevaluate1'] },
  });
  const net = obj.net!, ev = net.byName('rigevaluate1')!;
  ensureRigParms(ev, needRig(s.cook(net.byName('autorigbuilder1')!)));
  const key = (parm: string, keys: [number, number[]][]) => keys.forEach(([f, v]) => v.forEach((x, k) => s.setKey(ev, parm + 'xyz'[k], f, x)));
  key('cog_t', [[1, [0, 0, 0]], [24, [0, -0.08, 0.04]], [48, [0, 0, 0]], [72, [0, -0.08, 0.04]], [96, [0, 0, 0]]]);
  key('l_hand_ik_t', [[1, [0, 0, 0]], [24, [-0.1, 0.55, 0.25]], [36, [0.05, 0.6, 0.2]], [48, [-0.1, 0.55, 0.25]], [72, [0, 0, 0]]]);
  key('head_aim_t', [[1, [0, 0, 0]], [30, [0.5, 0.15, 0]], [60, [-0.5, 0, 0]], [90, [0, 0, 0]]]);
  key('r_foot_ik_t', [[1, [0, 0, 0]], [36, [0, 0.12, 0.3]], [60, [0, 0, 0]]]);
};

examples['Motion mixer'] = (s) =>
  buildObject(s, 'motion_mix', {
    walk_char: { type: 'testcharacter', x: -150, y: 0, parms: { clip: 'walk' } },
    run_char: { type: 'testcharacter', x: 0, y: 0, parms: { clip: 'run' } },
    walk: { type: 'motionclip', x: -150, y: 70, inputs: ['walk_char:2'], parms: { clipname: 'walk', start: 1, end: 32 } },
    run: { type: 'motionclip', x: 0, y: 70, inputs: ['run_char:2'], parms: { clipname: 'run', start: 1, end: 18 } },
    capture: { type: 'jointcaptureproximity', x: -300, y: 70, inputs: ['walk_char:0', 'walk_char:1'] },
    motionmixer1: {
      type: 'motionmixer', x: -75, y: 150, inputs: ['walk', 'run'],
      parms: { tracks: 2, clip1: 'walk', start1: 1, length1: 72, blendout1: 16, clip2: 'run', start2: 56, length2: 185, blendin2: 16 },
    },
    bonedeform1: { type: 'bonedeform', x: -150, y: 230, inputs: ['capture', 'walk_char:1', 'motionmixer1'] },
  });
