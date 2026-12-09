// Node pack: kinefx — skeletons as geometry, rigging, motion clips, glTF characters and packed crowd agents.
// Helpers live in src/kinefx/*; conventions are documented in src/kinefx/skeleton.ts and skin.ts.
import { Color, Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { defineSop, P, type ParmDef } from '../core/scene.ts';
import { Geometry } from '../core/geometry.ts';
import { rng } from '../core/expr.ts';
import { buildObject, examples } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { BIPED, QUADRUPED, blendPose, buildSkeleton, chainSpec, fk, globMatcher, localsOf, nameIndex, rotateJoint, setPose, skelOf, worldOf } from '../kinefx/skeleton.ts';
import { characterMesh, characterPose, restBiped } from '../kinefx/character.ts';
import { bindMatrices, captureProximity, deform, posedMatrices, twoBoneIK } from '../kinefx/skin.ts';
import { bakeClip, evalClip } from '../kinefx/clip.ts';
import { Terrain, agentFrame, agentOf, bakeAgent, headingMatrix, obstacleCircles, stepCrowd, type Agent, type AgentDef } from '../kinefx/crowd.ts';
import { characterPoseAt, prepareCharacter, type Loaded } from '../kinefx/import.ts';

registerIcon('bone', '<path d="M5 19L9 11l4 4-8 4zM9 11l3-6 7-1-1 7-6 3"/><circle cx="5" cy="19" r="1.5"/><circle cx="19" cy="4" r="1.5"/>', '#8fd0ff');
registerIcon('skeleton', '<circle cx="12" cy="4" r="2"/><path d="M12 6v8M7 9h10M12 14l-4 6M12 14l4 6M7 9l-2 5M17 9l2 5"/>', '#8fd0ff');
registerIcon('agent', '<circle cx="7" cy="6" r="2"/><circle cx="17" cy="6" r="2"/><path d="M7 8v6l-2 6M7 14l2 6M17 8v6l-2 6M17 14l2 6M4 11h6M14 11h6"/>', '#ffb86b');
registerIcon('clip', '<rect x="3" y="6" width="18" height="12" rx="1"/><path d="M7 6v12M17 6v12M10 10l4 2-4 2z"/>', '#c7a6ff');

const DEG = Math.PI / 180;
const v3 = (a: number[]) => new Vector3(a[0], a[1], a[2]);
const needSkel = (g: Geometry, what = 'Input 1') => {
  if (!g.numPoints) throw new Error(`${what} has no joints`);
};

// ================================================================================ skeletons

defineSop({
  type: 'skeleton', label: 'Skeleton', category: 'Rigging', icon: 'skeleton', inputs: 0,
  parms: [
    P.menu('kind', 'Type', ['biped', 'quadruped', 'chain'], { menuLabels: ['Biped', 'Quadruped', 'Chain'] }),
    P.float('scale', 'Scale', 1, { help: 'The biped is 1.8 units tall at scale 1, the quadruped about 1.3' }),
    P.int('segments', 'Segments', 5, { min: 1, hideWhen: (p) => p.kind !== 'chain' }),
    P.float('length', 'Length', 2, { hideWhen: (p) => p.kind !== 'chain' }),
    P.vec3('dir', 'Direction', [0, 1, 0], { hideWhen: (p) => p.kind !== 'chain' }),
    P.vec3('t', 'Translate', [0, 0, 0]),
  ],
  help: 'Builds a joint hierarchy procedurally: a biped, a quadruped or a straight chain. Joints are points with name / transform / localtransform; bones are two-point polylines from parent to child.',
  cook(_, p) {
    if (p.kind === 'chain') return buildSkeleton(chainSpec(Math.max(1, p.segments), p.length * p.scale, p.dir), 1, p.t);
    return buildSkeleton(p.kind === 'quadruped' ? QUADRUPED : BIPED, p.scale, p.t);
  },
});

defineSop({
  type: 'testcharacter', label: 'Test Character', category: 'Characters', icon: 'skeleton', inputs: 0,
  outputs: 3, outputLabels: ['Rest geometry', 'Capture pose', 'Animated pose'],
  parms: [
    P.float('height', 'Height', 1.8),
    P.menu('clip', 'Motion', ['walk', 'run', 'idle'], { menuLabels: ['Walk', 'Run', 'Idle'] }),
    P.float('rate', 'Rate', 1, { help: 'Playback speed of the cycle' }),
    P.toggle('inplace', 'In Place', true, { help: 'Off: the root travels along +Z at the cycle speed (Motion Clip measures it as the agent speed)' }),
  ],
  timeDependent: () => true,
  help: 'A simple original low-poly humanoid with a matching biped skeleton and a procedural walk, run or idle cycle. Outputs the rest mesh, the capture (rest) pose and the animated pose.',
  cook(_, p, ctx) {
    // keep the rest outputs as the same objects across frames so capture / agent nodes downstream stay cached
    if (ctx.node.state?.height !== p.height) {
      const rest = restBiped(p.height);
      ctx.node.state = { height: p.height, rest, mesh: characterMesh(rest) };
    }
    const { rest, mesh } = ctx.node.state;
    return [mesh, rest, characterPose(rest, p.clip, ctx.frame, p.rate, p.inplace)];
  },
});

defineSop({
  type: 'rigdoctor', label: 'Rig Doctor', category: 'Rigging', icon: 'skeleton', inputs: 1, minInputs: 1,
  parms: [
    P.toggle('initxforms', 'Initialize Transforms', false, { help: 'Reset joint rotations to identity (keeps positions)' }),
    P.toggle('orient', 'Orient Joints', false, { help: '+Z aims at the child joint(s), +Y stays as close to world up as possible; leaf joints copy their parent' }),
    P.toggle('rename', 'Name Unnamed Joints', true),
  ],
  help: 'Checks and repairs a skeleton: adds missing transform / localtransform attributes, names unnamed joints, optionally resets or orients joint rotations. Warns about multiple roots and duplicate names.',
  cook([src], p, ctx) {
    needSkel(src);
    const g = src.clone();
    if (p.rename || !g.points.name) {
      const n = g.addStringAttrib('point', 'name').data;
      n.forEach((v, i) => (n[i] = v ? v : `joint${i}`));
    }
    const sk = skelOf(g), names = new Set(sk.names);
    let W = worldOf(g);
    if (p.initxforms) W = W.map((m) => new Matrix4().copyPosition(m));
    if (p.orient) {
      const up = new Vector3(), x = new Vector3(), y = new Vector3(), z = new Vector3();
      for (const j of sk.order) {
        const pos = new Vector3().setFromMatrixPosition(W[j]);
        if (!sk.children[j].length) {
          W[j] = (sk.parent[j] >= 0 ? new Matrix4().extractRotation(W[sk.parent[j]]) : new Matrix4()).setPosition(pos);
          continue;
        }
        z.set(0, 0, 0);
        for (const c of sk.children[j]) z.add(new Vector3().fromArray(g.P, c * 3));
        z.divideScalar(sk.children[j].length).sub(pos).normalize();
        up.set(0, 1, 0);
        if (Math.abs(z.dot(up)) > 0.95) up.set(0, 0, 1);
        x.crossVectors(up, z).normalize();
        y.crossVectors(z, x);
        W[j] = new Matrix4().makeBasis(x, y, z).setPosition(pos);
      }
    }
    const roots = sk.order.filter((j) => sk.parent[j] < 0).length;
    if (roots > 1) ctx.warn(`${roots} root joints`);
    else if (names.size < sk.n) ctx.warn('Duplicate joint names');
    return setPose(g, sk, W);
  },
});

const POSE_SLOTS = 6;
defineSop({
  type: 'rigpose', label: 'Rig Pose', category: 'Rigging', icon: 'bone', inputs: 1, minInputs: 1,
  parms: Array.from({ length: POSE_SLOTS }, (_, k): ParmDef[] => [
    P.string(`joint${k + 1}`, `Joint ${k + 1}`, '', { help: 'Joint name or space-separated glob patterns (l_* spine)' }),
    P.vec3(`r${k + 1}`, 'Rotate', [0, 0, 0], { hideWhen: (p) => !p[`joint${k + 1}`] }),
    P.vec3(`t${k + 1}`, 'Translate', [0, 0, 0], { hideWhen: (p) => !p[`joint${k + 1}`] }),
  ]).flat(),
  help: "Poses joints by name: each slot rotates (degrees, XYZ, in the joint's own frame) and translates the matching joints; children follow. Keyframe the Rotate / Translate channels to animate.",
  cook([src], p) {
    needSkel(src);
    const sk = skelOf(src), L = localsOf(sk, worldOf(src)), e = new Euler();
    for (let k = 1; k <= POSE_SLOTS; k++) {
      if (!String(p[`joint${k}`]).trim()) continue;
      const match = globMatcher(p[`joint${k}`]), r = p[`r${k}`], t = p[`t${k}`];
      const m = new Matrix4().makeTranslation(t[0], t[1], t[2]).multiply(new Matrix4().makeRotationFromEuler(e.set(r[0] * DEG, r[1] * DEG, r[2] * DEG)));
      sk.names.forEach((n, j) => match(n) && L[j].multiply(m));
    }
    return setPose(src.clone(), sk, fk(sk, L));
  },
});

const IK_SLOTS = 4;
defineSop({
  type: 'ikchains', label: 'IK Chains', category: 'Rigging', icon: 'bone', inputs: 3, minInputs: 1,
  inputLabels: ['Skeleton', 'Goals (points named like the tip joint)', 'Poles (points named like the middle joint)'],
  parms: [
    P.toggle('keeptip', 'Keep Tip Orientation', true, { help: 'The tip joint (foot, hand) keeps its world rotation' }),
    ...Array.from({ length: IK_SLOTS }, (_, k): ParmDef[] => {
      const off = (p: Record<string, any>) => !p[`tip${k + 1}`];
      return [
        P.string(`tip${k + 1}`, `Tip Joint ${k + 1}`, '', { help: 'End of a two-bone chain (its parent and grandparent bend)' }),
        P.vec3(`goal${k + 1}`, 'Goal', [0, 0, 0], { hideWhen: off, help: "Used when input 2 has no point with the tip joint's name" }),
        P.float(`twist${k + 1}`, 'Twist', 0, { hideWhen: off, help: 'Rotates the bend plane about the root→goal axis (degrees)' }),
        P.float(`blend${k + 1}`, 'Blend', 1, { hideWhen: off, min: 0, max: 1 }),
      ];
    }).flat(),
  ],
  help: 'Two-bone IK: for each tip joint, rotates its grandparent and parent so the tip reaches the goal. Goals come from input 2 (a point named like the tip joint) or the Goal parameter; the bend plane goes through a pole point from input 3 (named like the middle joint) or the current middle joint.',
  cook([src, goals = new Geometry(), poles = new Geometry()], p, ctx) {
    needSkel(src);
    const sk = skelOf(src), idx = nameIndex(sk);
    const gi = goals.numPoints ? nameIndex(skelOf(goals)) : null, pi = poles.numPoints ? nameIndex(skelOf(poles)) : null;
    let W = worldOf(src);
    for (let k = 1; k <= IK_SLOTS; k++) {
      const name = String(p[`tip${k}`]).trim();
      if (!name) continue;
      const tip = idx.get(name);
      if (tip === undefined) {
        ctx.warn(`No joint named "${name}"`);
        continue;
      }
      const goal = gi?.has(name) ? new Vector3().fromArray(goals.P, gi.get(name)! * 3) : v3(p[`goal${k}`]);
      const midName = sk.names[sk.parent[tip]] ?? '', pole = pi?.has(midName) ? new Vector3().fromArray(poles.P, pi.get(midName)! * 3) : null;
      const solved = twoBoneIK(sk, W, tip, goal, pole, p[`twist${k}`], p.keeptip);
      W = p[`blend${k}`] >= 1 ? solved : blendPose(sk, W, solved, Math.max(0, p[`blend${k}`]));
    }
    return setPose(src.clone(), sk, W);
  },
});

defineSop({
  type: 'rigmatchpose', label: 'Rig Match Pose', category: 'Rigging', icon: 'bone', inputs: 2, minInputs: 2, inputLabels: ['Skeleton', 'Reference skeleton'],
  parms: [P.string('joints', 'Joints', '*', { help: 'Glob patterns of joints to align' }), P.toggle('matchroot', 'Match Root Position', false)],
  help: "Rotates each joint so its bone points the same way as the same-named bone of the reference, keeping its own bone lengths. Use it to bring a skeleton into the reference's rest pose (e.g. A-pose to T-pose) or to copy a pose between rigs with different proportions.",
  cook([src, ref], p) {
    needSkel(src);
    needSkel(ref, 'Input 2');
    const sk = skelOf(src), rk = nameIndex(skelOf(ref)), match = globMatcher(p.joints || '*');
    const at = (W: Matrix4[], j: number) => new Vector3().setFromMatrixPosition(W[j]), ref3 = (j: number) => new Vector3().fromArray(ref.P, j * 3);
    let W = worldOf(src);
    if (p.matchroot) {
      const r = sk.order[0], k = rk.get(sk.names[r]);
      if (k !== undefined) {
        const d = ref3(k).sub(at(W, r)), m = new Matrix4().makeTranslation(d.x, d.y, d.z);
        W = W.map((w) => w.clone().premultiply(m));
      }
    }
    for (const j of sk.order) {
      const rj = rk.get(sk.names[j]), c = sk.children[j].find((c) => rk.has(sk.names[c]));
      if (rj === undefined || c === undefined || !match(sk.names[j])) continue;
      const a = at(W, c).sub(at(W, j)), b = ref3(rk.get(sk.names[c])!).sub(ref3(rj));
      if (a.lengthSq() < 1e-12 || b.lengthSq() < 1e-12) continue;
      W = rotateJoint(sk, W, j, new Quaternion().setFromUnitVectors(a.normalize(), b.normalize()), at(W, j));
    }
    return setPose(src.clone(), sk, W);
  },
});

defineSop({
  type: 'skeletonblend', label: 'Skeleton Blend', category: 'Rigging', icon: 'bone', inputs: 2, minInputs: 2, inputLabels: ['Pose A', 'Pose B'],
  parms: [P.float('blend', 'Blend', 0.5, { min: 0, max: 1 }), P.string('joints', 'Joints', '*', { help: 'Glob patterns of joints to blend (others keep pose A)' })],
  help: 'Blends two poses of the same skeleton (joints matched by name) in local space: translations lerp, rotations slerp.',
  cook([a, b], p) {
    needSkel(a);
    const sk = skelOf(a), bi = nameIndex(skelOf(b)), WA = worldOf(a), WB = worldOf(b), match = globMatcher(p.joints || '*');
    const mapped = sk.names.map((n, j) => (bi.has(n) ? WB[bi.get(n)!] : WA[j]));
    return setPose(a.clone(), sk, blendPose(sk, WA, mapped, (j) => (match(sk.names[j]) ? p.blend : 0)));
  },
});

// ================================================================================ capture and deform

defineSop({
  type: 'jointcaptureproximity', label: 'Joint Capture Proximity', category: 'Rigging', icon: 'bone', inputs: 2, minInputs: 2, inputLabels: ['Geometry', 'Capture pose'],
  parms: [P.int('maxinfluences', 'Max Influences', 4, { min: 1, max: 4 }), P.float('blend', 'Blend Distance', 0.05, { help: 'Joints whose bones are within this distance of the nearest bone share the point' })],
  help: 'Captures geometry to a skeleton by distance to its bones (a joint owns the bones to its children). Writes point attributes capture_idx (int[4]) and capture_w (float[4], sums to 1) plus detail capture_names / capture_bind.',
  cook([geo, skel], p) {
    needSkel(skel, 'Input 2');
    return captureProximity(geo, skel, p.maxinfluences, p.blend);
  },
});

defineSop({
  type: 'bonedeform', label: 'Bone Deform', category: 'Rigging', icon: 'bone', inputs: 3, minInputs: 1, inputLabels: ['Captured geometry', 'Capture pose', 'Animated pose'],
  parms: [P.menu('method', 'Method', ['linear', 'dualquat'], { menuLabels: ['Linear Blend Skinning', 'Dual Quaternion'] })],
  help: 'Deforms captured geometry from the capture pose to the animated pose (joints matched by name). Without a capture pose input the bind matrices stored by the capture are used. Dual quaternion skinning keeps volume at twisting joints.',
  cook([geo, cap, anim = new Geometry()], p, ctx) {
    if (!anim.numPoints) {
      ctx.warn('No animated pose (input 3)');
      return geo;
    }
    return deform(geo, bindMatrices(geo, cap), posedMatrices(geo, anim), p.method === 'dualquat');
  },
});

// ================================================================================ motion clips

defineSop({
  type: 'motionclip', label: 'Motion Clip', category: 'Characters', icon: 'clip', inputs: 1, minInputs: 1, inputLabels: ['Animated skeleton'],
  parms: [
    P.string('clipname', 'Clip Name', 'clip'),
    P.int('start', 'Start Frame', 1), P.int('end', 'End Frame', 32), P.float('step', 'Sample Step', 1),
    P.toggle('inplace', 'In Place', false, { help: "Removes the root's horizontal travel (its speed is still recorded for agents)" }),
  ],
  help: "Bakes a frame range of an animated skeleton into a clip: every sample's skeleton appended, with localtransform, plus detail clipinfo (name, fps, samples, measured speed). Evaluate it with Motion Clip Evaluate or use it as an agent clip.",
  cook(_, p, ctx) {
    // the input changes every frame, so cache the bake until a parameter anywhere changes (like the solvers)
    const key = JSON.stringify(p) + '|' + ctx.scene.version + '|' + ctx.fps;
    const s = ctx.node.state;
    if (s?.key === key) return s.geo;
    const geo = bakeClip((f) => {
      const g = ctx.input(0, f) as Geometry;
      needSkel(g);
      return g;
    }, p.start, p.end, p.step, ctx.fps, p.clipname, p.inplace);
    ctx.node.state = { key, geo };
    return geo;
  },
});

defineSop({
  type: 'motionclipevaluate', label: 'Motion Clip Evaluate', category: 'Characters', icon: 'clip', inputs: 1, minInputs: 1, inputLabels: ['Motion clip'],
  parms: [P.float('frame', 'Frame', '$F'), P.float('rate', 'Rate', 1), P.float('offset', 'Offset (frames)', 0), P.toggle('loop', 'Loop', true)],
  help: 'Samples a motion clip: clip time = (Frame - 1) × Rate + Offset, wrapped when looping, blending the nearest samples.',
  cook([clip], p) {
    return evalClip(clip, (p.frame - 1) * p.rate + p.offset, p.loop);
  },
});

// ================================================================================ glTF import

/** Browser-side glTF loading, installed by ui/ext/kinefx.ts (Node tests leave it null). */
export const characterHooks: { load: ((src: string) => Promise<Loaded>) | null; pick: (() => Promise<string | null>) | null; onLoad: (() => void) | null } = { load: null, pick: null, onLoad: null };
const loaded = new Map<string, Loaded | Error | 'pending'>();

defineSop({
  type: 'characterimport', label: 'Character Import', category: 'Characters', icon: 'file', inputs: 0, noCache: true,
  outputs: 3, outputLabels: ['Rest geometry', 'Capture pose', 'Animated pose'],
  parms: [
    P.file('file', 'File', '', { help: 'glTF loaded with the Load .glb/.gltf button (stored in the scene)' }),
    P.button('load', 'Load .glb/.gltf…'),
    P.string('url', 'Or URL', '', { help: 'Used when no file is loaded, e.g. /models/character.glb on the dev server' }),
    P.string('clip', 'Clip', '', { help: 'Animation name (empty = the first)' }),
    P.float('rate', 'Rate', 1), P.float('offset', 'Offset (s)', 0),
  ],
  buttons: {
    load: async (node, scene) => {
      const src = await characterHooks.pick?.();
      if (src) scene.setParm(node, 'file', src);
    },
  },
  help: "Loads a skinned glTF character (.glb / .gltf), like an FBX character import: output 1 is the rest mesh with capture weights, output 2 the capture (bind) pose, output 3 the animated pose at the current time. Bone Deform with the three outputs reproduces the file's skinning.",
  cook(_, p, ctx) {
    const src = p.file || p.url;
    if (!src) throw new Error('No file: use Load .glb/.gltf or type a URL');
    let hit = loaded.get(src);
    if (hit instanceof Error) throw hit;
    if (!hit) {
      if (!characterHooks.load) throw new Error('glTF import needs the browser');
      loaded.set(src, (hit = 'pending'));
      characterHooks.load(src).then((r) => loaded.set(src, r), (e) => loaded.set(src, new Error(`Could not load glTF: ${e?.message ?? e}`))).finally(() => characterHooks.onLoad?.());
    }
    if (hit === 'pending') {
      ctx.warn('Loading…');
      return [new Geometry(), new Geometry(), new Geometry()];
    }
    const pr = prepareCharacter(hit), t = ((ctx.frame - 1) * p.rate) / ctx.fps + p.offset, key = `${t}|${p.clip}`;
    // hand out the same geometries while nothing changes, so downstream caches hold (this node always cooks)
    const st = ctx.node.state?.src === hit && ctx.node.state.key === key ? ctx.node.state : (ctx.node.state = { src: hit, key, pose: characterPoseAt(hit, p.clip, t) });
    return [pr.rest, pr.capture, st.pose];
  },
});

// ================================================================================ crowds

defineSop({
  type: 'agent', label: 'Agent', category: 'Crowds', icon: 'agent', inputs: 6, minInputs: 3,
  inputLabels: ['Captured geometry', 'Capture pose', 'Clip 1', 'Clip 2', 'Clip 3', 'Clip 4'],
  parms: [
    P.string('agentname', 'Agent Name', 'agent'),
    P.int('bakeframes', 'Baked Frames per Clip', 24, { min: 1, help: 'Each clip is skinned at this many evenly spaced times; agents snap to the nearest' }),
    P.toggle('bakecolors', 'Keep Colors', true, { help: 'Off: the baked meshes have no Cd, so each agent shows its own color (Crowd Source color variation)' }),
  ],
  help: 'Builds an agent definition: the captured character is skinned to every clip (Motion Clip inputs) at a fixed number of frames. Outputs one packed agent whose payload is a baked frame; Crowd Source copies it with shared payloads.',
  cook([mesh, cap, ...clips], p) {
    if (!mesh.points.capture_idx) throw new Error('Input 1 needs capture weights (Joint Capture Proximity)');
    const def = bakeAgent(p.agentname, mesh, bindMatrices(mesh, cap), clips.filter((c) => c?.numPoints), Math.max(1, p.bakeframes), p.bakecolors);
    if (!def.clips.length) throw new Error('Connect at least one Motion Clip');
    const out = new Geometry();
    out.addPacked(def.clips[0].frames[0], 0, 0, 0);
    out.addStringAttrib('point', 'clip').data[0] = def.clips[0].name;
    out.addAttrib('point', 'cliptime', 1);
    out.addStringAttrib('prim', 'agentname').data[0] = def.name;
    out.detail.agentclips = def.clips.map((c) => c.name);
    return out;
  },
});

const findAgent = (g: Geometry): AgentDef => {
  for (const pr of g.prims) {
    const a = agentOf(pr.packed?.geo);
    if (a) return a.def;
  }
  throw new Error('Input 1 has no agents (use an Agent node)');
};

defineSop({
  type: 'crowdsource', label: 'Crowd Source', category: 'Crowds', icon: 'agent', inputs: 2, minInputs: 2, inputLabels: ['Agent', 'Points'],
  parms: [
    P.string('clips', 'Clips', '*', { help: 'Glob patterns of clip names, picked at random per agent' }),
    P.float('timevar', 'Time Offset Variation (s)', 1),
    P.float('heading', 'Heading', 0, { help: 'Degrees about Y; 0 faces +Z. Points with N face along N instead' }),
    P.float('headingvar', 'Heading Variation', 20),
    P.float('scalevar', 'Scale Variation', 0.08, { min: 0 }),
    P.color('color', 'Base Color', [0.7, 0.7, 0.7]),
    P.float('colorvar', 'Color Variation', 0.6, { min: 0, max: 1, help: 'Shows on agents baked without colors' }),
    P.int('seed', 'Seed', 1),
  ],
  help: "Places one packed agent on each point with a random clip, clip time, heading, scale and color. All agents share the agent's baked frame meshes, so large crowds stay cheap. Point attributes: clip, cliptime, heading, pscale, Cd, agentid.",
  cook([agent, pts], p) {
    const def = findAgent(agent), match = globMatcher(p.clips || '*');
    const allowed = def.clips.map((_, i) => i).filter((i) => match(def.clips[i].name));
    if (!allowed.length) throw new Error(`No clip matches "${p.clips}"`);
    const r = rng(p.seed), out = new Geometry(), N = pts.points.N?.size === 3 ? pts.points.N.data : null, col = new Color(), base = new Color(p.color[0], p.color[1], p.color[2]);
    const clip = out.addStringAttrib('point', 'clip'), ct = out.addAttrib('point', 'cliptime', 1), hd = out.addAttrib('point', 'heading', 1);
    const ps = out.addAttrib('point', 'pscale', 1), Cd = out.addAttrib('point', 'Cd', 3), id = out.addAttrib('point', 'agentid', 1, [], 'int');
    for (let i = 0; i < pts.numPoints; i++) {
      const c = allowed[Math.floor(r() * allowed.length) % allowed.length], t = r() * p.timevar;
      const h = (N && Math.hypot(N[i * 3], N[i * 3 + 2]) > 1e-6 ? Math.atan2(N[i * 3], N[i * 3 + 2]) : p.heading * DEG) + (r() * 2 - 1) * p.headingvar * DEG;
      const s = Math.max(0.05, 1 + (r() * 2 - 1) * p.scalevar);
      out.addPacked(agentFrame(def, c, t), pts.P[i * 3], pts.P[i * 3 + 1], pts.P[i * 3 + 2], headingMatrix(h, s));
      col.setHSL(r(), 0.55, 0.5).lerp(base, 1 - p.colorvar);
      (clip.data[i] = def.clips[c].name), (ct.data[i] = t), (hd.data[i] = h), (ps.data[i] = s), (id.data[i] = i);
      (Cd.data[i * 3] = col.r), (Cd.data[i * 3 + 1] = col.g), (Cd.data[i * 3 + 2] = col.b);
    }
    return out;
  },
});

defineSop({
  type: 'crowdsolver', label: 'Crowd Solver', category: 'Crowds', icon: 'agent', inputs: 4, minInputs: 1,
  inputLabels: ['Agents', 'Obstacles', 'Terrain', 'Goals or path'],
  parms: [
    P.int('startframe', 'Start Frame', 1),
    P.vec3('goal', 'Goal', [0, 0, 10], { help: 'Used without input 4. Input 4 points are goals (agent i → point i mod n); a polyline is a path to follow' }),
    P.float('speed', 'Speed', 1.3, { folder: 'Motion' }), P.float('speedvar', 'Speed Variation', 0.3, { folder: 'Motion' }),
    P.float('maxaccel', 'Max Acceleration', 3, { folder: 'Motion' }), P.float('turnrate', 'Turn Rate (deg/s)', 240, { folder: 'Motion' }),
    P.float('arrive', 'Arrival Radius', 1.5, { folder: 'Motion' }), P.float('wander', 'Wander', 0.3, { folder: 'Motion', help: 'Radians of random heading drift' }),
    P.float('sepradius', 'Separation Radius', 1.2, { folder: 'Avoidance' }), P.float('sepstrength', 'Separation Strength', 1, { folder: 'Avoidance' }),
    P.float('mindist', 'Min Distance', 0.6, { folder: 'Avoidance', help: 'Agents are pushed apart to at least this distance every frame' }),
    P.float('avoid', 'Obstacle Look-ahead', 1.5, { folder: 'Avoidance' }),
    P.string('walkclip', 'Walk Clip', 'walk', { folder: 'Clips' }), P.string('runclip', 'Run Clip', 'run', { folder: 'Clips' }), P.string('idleclip', 'Idle Clip', 'idle', { folder: 'Clips' }),
    P.float('runthreshold', 'Run Above Speed', 2, { folder: 'Clips' }),
    P.int('seed', 'Seed', 1),
  ],
  timeDependent: () => true,
  help: "Steers packed agents from Crowd Source: seek a goal or follow a path, wander, keep apart (steering plus a hard minimum distance), steer around obstacle pieces (input 2), stand on a terrain (input 3, projected straight down) and switch walk / run / idle clips by speed. Clips play at speed ÷ the clip's natural speed; feet are not planted.",
  cook([crowd, obst = new Geometry(), terr = new Geometry(), goalGeo = new Geometry()], p, ctx) {
    const key = JSON.stringify(p) + '|' + ctx.scene.version;
    let s = ctx.node.state;
    if (!s || s.key !== key || ctx.frame < s.frame) {
      const def = findAgent(crowd), r = rng(p.seed), clipIdx = (n: string) => def.clips.findIndex((c) => c.name === n);
      const terrain = terr.prims.length ? new Terrain(terr) : null, H = crowd.points.heading?.data, T = crowd.points.cliptime?.data, S = crowd.points.pscale?.data;
      const agents: Agent[] = [], prims: number[] = [];
      crowd.prims.forEach((pr, pi) => {
        const a = agentOf(pr.packed?.geo);
        if (!a || a.def !== def) return;
        const pt = pr.pts[0], x = crowd.P[pt * 3], z = crowd.P[pt * 3 + 2];
        agents.push({
          x, y: terrain?.height(x, z) ?? crowd.P[pt * 3 + 1], z, vx: 0, vz: 0, h: H?.[pt] ?? 0, clip: a.clip, t: T?.[pt] ?? 0,
          speed: Math.max(0.1, p.speed * (1 + (r() * 2 - 1) * p.speedvar)), scale: S?.[pt] ?? 1, wa: 0, goal: 0,
        });
        prims.push(pi);
      });
      const path = goalGeo.prims.find((q) => !q.closed && q.pts.length > 1);
      const goals = path ? path.pts.map((i) => new Vector3().fromArray(goalGeo.P, i * 3)) : goalGeo.numPoints ? Array.from({ length: goalGeo.numPoints }, (_, i) => new Vector3().fromArray(goalGeo.P, i * 3)) : [v3(p.goal)];
      agents.forEach((a, i) => (a.goal = path ? 0 : i));
      s = ctx.node.state = {
        key, frame: p.startframe, def, agents, prims, r, terrain, obstacles: obst.numPoints ? obstacleCircles(obst) : [],
        prm: { goals, path: !!path, arrive: p.arrive, wander: p.wander, sepradius: p.sepradius, sepstrength: p.sepstrength, mindist: p.mindist, avoid: Math.max(1e-3, p.avoid), turnrate: p.turnrate, maxaccel: p.maxaccel, runthreshold: p.runthreshold, walk: clipIdx(p.walkclip), run: clipIdx(p.runclip), idle: clipIdx(p.idleclip) },
      };
    }
    while (s.frame < ctx.frame) {
      s.frame++;
      stepCrowd(s.agents, s.def, s.prm, s.obstacles, s.terrain, 1 / ctx.fps, s.r);
    }
    const out = crowd.clone(), clip = out.addStringAttrib('point', 'clip'), ct = out.addAttrib('point', 'cliptime', 1), hd = out.addAttrib('point', 'heading', 1), v = out.addAttrib('point', 'v', 3);
    (s.agents as Agent[]).forEach((a, k) => {
      const pr = out.prims[s.prims[k]], pt = pr.pts[0];
      pr.packed = { geo: agentFrame(s.def, a.clip, a.t), m: headingMatrix(a.h, a.scale) };
      (out.P[pt * 3] = a.x), (out.P[pt * 3 + 1] = a.y), (out.P[pt * 3 + 2] = a.z);
      (v.data[pt * 3] = a.vx), (v.data[pt * 3 + 2] = a.vz);
      (clip.data[pt] = s.def.clips[a.clip].name), (ct.data[pt] = a.t), (hd.data[pt] = a.h);
    });
    return out;
  },
});

// ================================================================================ examples

examples['Character walk'] = (s) =>
  buildObject(s, 'character', {
    testcharacter1: { type: 'testcharacter', x: 0, y: 0, parms: { clip: 'walk' } },
    capture: { type: 'jointcaptureproximity', x: -120, y: 80, inputs: ['testcharacter1:0', 'testcharacter1:1'] },
    look_around: { type: 'rigpose', x: 120, y: 80, inputs: ['testcharacter1:2'], parms: { joint1: 'head', r1: [0, '30 * sin($F * 0.08)', 0] } },
    wave: { type: 'ikchains', x: 120, y: 150, inputs: ['look_around'], parms: { tip1: 'r_hand', goal1: ['-0.42 + 0.12 * sin($F * 0.3)', 1.72, 0.12], twist1: -30 } },
    bonedeform1: { type: 'bonedeform', x: 0, y: 230, inputs: ['capture', 'testcharacter1:1', 'wave'] },
  });

examples['Crowd'] = (s) =>
  buildObject(s, 'crowd', {
    walk_char: { type: 'testcharacter', x: -300, y: 0, parms: { clip: 'walk', inplace: false } },
    run_char: { type: 'testcharacter', x: -150, y: 0, parms: { clip: 'run', inplace: false } },
    idle_char: { type: 'testcharacter', x: 0, y: 0, parms: { clip: 'idle' } },
    walk: { type: 'motionclip', x: -300, y: 70, inputs: ['walk_char:2'], parms: { clipname: 'walk', start: 1, end: 32, inplace: true } },
    run: { type: 'motionclip', x: -150, y: 70, inputs: ['run_char:2'], parms: { clipname: 'run', start: 1, end: 18, inplace: true } },
    idle: { type: 'motionclip', x: 0, y: 70, inputs: ['idle_char:2'], parms: { clipname: 'idle', start: 1, end: 72 } },
    capture: { type: 'jointcaptureproximity', x: -450, y: 70, inputs: ['walk_char:0', 'walk_char:1'] },
    agent1: { type: 'agent', x: -220, y: 150, inputs: ['capture', 'walk_char:1', 'walk', 'run', 'idle'], parms: { bakeframes: 16, bakecolors: false } },
    start_points: { type: 'grid', x: 0, y: 150, parms: { size: [9, 5], rows: 6, cols: 10, t: [0, 0, -9] } },
    crowdsource1: { type: 'crowdsource', x: -110, y: 220, inputs: ['agent1', 'start_points'] },
    box1: { type: 'box', x: 180, y: 220, parms: { size: [2, 1.4, 2], t: [-2.2, 0.7, 0] } },
    box2: { type: 'box', x: 300, y: 220, parms: { size: [1.6, 2, 1.6], t: [2.4, 1, 2.5] } },
    merge_boxes: { type: 'merge', x: 240, y: 290, inputs: ['box1', 'box2'] },
    obstacles: { type: 'color', x: 240, y: 360, inputs: ['merge_boxes'], parms: { color: [0.55, 0.5, 0.45] } },
    ground: { type: 'grid', x: 420, y: 220, parms: { size: [14, 26], rows: 28, cols: 50, t: [0, 0, 1] } },
    mountain1: { type: 'mountain', x: 420, y: 290, inputs: ['ground'], parms: { height: 0.6, elementsize: 8 } },
    terrain: { type: 'color', x: 420, y: 360, inputs: ['mountain1'], parms: { color: [0.32, 0.42, 0.26] } },
    crowdsolver1: { type: 'crowdsolver', x: -110, y: 430, inputs: ['crowdsource1', 'obstacles', 'terrain'], parms: { goal: [0, 0, 11], speed: 1.5, speedvar: 0.5 } },
    OUT: { type: 'merge', x: 100, y: 500, inputs: ['crowdsolver1', 'obstacles', 'terrain'] },
  });
