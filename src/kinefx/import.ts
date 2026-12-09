// glTF character → rest geometry (captured), capture-pose skeleton and animated pose. Takes an already loaded
// three.js scene (GLTFLoader runs in the browser, see ui/ext/kinefx.ts); everything here is three core, so Node-safe.
import { AnimationMixer, Matrix4, type AnimationClip, type Bone, type BufferGeometry, type Mesh, type Object3D, type SkinnedMesh } from 'three';
import { Geometry } from '../core/geometry.ts';
import { MAX_INF } from './skin.ts';
import { setPose, skelOf } from './skeleton.ts';

export type Loaded = { scene: Object3D; animations: AnimationClip[] };
type Prepared = { rest: Geometry; capture: Geometry; bones: Bone[]; skel: Geometry; mixers: Map<string, AnimationMixer> };
const prepared = new WeakMap<Loaded, Prepared>();

const boneAncestor = (o: Object3D | null, set: Map<Bone, number>): number => {
  for (let p = o; p; p = p.parent) if (set.has(p as Bone)) return set.get(p as Bone)!;
  return -1;
};

/** Bones, rest mesh and capture pose of a loaded glTF (computed once per load, before any posing). */
export function prepareCharacter(src: Loaded): Prepared {
  let pr = prepared.get(src);
  if (pr) return pr;
  src.scene.updateMatrixWorld(true);
  const meshes: Mesh[] = [], bones: Bone[] = [], idx = new Map<Bone, number>();
  src.scene.traverse((o) => void ((o as Mesh).isMesh && meshes.push(o as Mesh)));
  for (const m of meshes) for (const b of (m as SkinnedMesh).isSkinnedMesh ? (m as SkinnedMesh).skeleton.bones : []) if (!idx.has(b)) idx.set(b, bones.push(b) - 1);
  src.scene.traverse((o) => void ((o as Bone).isBone && !idx.has(o as Bone) && idx.set(o as Bone, bones.push(o as Bone) - 1)));
  const bind: (Matrix4 | null)[] = bones.map(() => null);
  const rest = new Geometry(), ci = rest.addAttrib('point', 'capture_idx', MAX_INF, [-1, -1, -1, -1], 'int'), cw = rest.addAttrib('point', 'capture_w', MAX_INF), Cd = rest.addAttrib('point', 'Cd', 3);
  for (const m of meshes) {
    const g = m.geometry as BufferGeometry, pos = g.attributes.position, col = g.attributes.color;
    if (!pos) continue;
    const skinned = (m as SkinnedMesh).isSkinnedMesh ? (m as SkinnedMesh) : null;
    const local = skinned ? skinned.skeleton.bones.map((b) => idx.get(b)!) : [];
    if (skinned)
      skinned.skeleton.boneInverses.forEach((inv, k) => {
        const j = local[k];
        bind[j] ??= inv.clone().multiply(skinned.bindMatrix).multiply(m.matrixWorld.clone().invert());
      });
    const rigid = skinned ? -1 : boneAncestor(m.parent, idx);
    if (rigid >= 0) bind[rigid] ??= bones[rigid].matrixWorld.clone().invert();
    const mc = ((Array.isArray(m.material) ? m.material[0] : m.material) as { color?: { r: number; g: number; b: number } } | undefined)?.color;
    const base = rest.numPoints, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
    for (let v = 0; v < pos.count; v++) {
      const p = rest.addPoint(pos.getX(v), pos.getY(v), pos.getZ(v));
      if (col) Cd.data.splice(p * 3, 3, col.getX(v), col.getY(v), col.getZ(v));
      else if (mc) Cd.data.splice(p * 3, 3, mc.r, mc.g, mc.b);
      else Cd.data.splice(p * 3, 3, 0.8, 0.8, 0.8);
      if (skinned && si && sw) {
        let sum = 0;
        for (let k = 0; k < Math.min(MAX_INF, si.itemSize); k++) sum += sw.getComponent(v, k);
        for (let k = 0; k < Math.min(MAX_INF, si.itemSize); k++) {
          const w = sw.getComponent(v, k);
          ci.data[p * MAX_INF + k] = w > 0 ? local[si.getComponent(v, k)] ?? -1 : -1;
          cw.data[p * MAX_INF + k] = w > 0 && sum > 0 ? w / sum : 0;
        }
      } else if (rigid >= 0) (ci.data[p * MAX_INF] = rigid), (cw.data[p * MAX_INF] = 1);
    }
    const piece = new Geometry();
    piece.points.P.data = rest.P.slice(base * 3);
    piece.transform(m.matrixWorld);
    for (let k = 0; k < piece.P.length; k++) rest.P[base * 3 + k] = piece.P[k];
    const ix = g.index;
    // shortcut: vertices stay split at UV seams (no welding), normals and UVs are not imported
    for (let t = 0; t + 2 < (ix ? ix.count : pos.count); t += 3) {
      const a = ix ? ix.getX(t) : t, b = ix ? ix.getX(t + 1) : t + 1, c = ix ? ix.getX(t + 2) : t + 2;
      rest.addPrim([base + a, base + b, base + c]);
    }
  }
  const binds = bones.map((b, j) => bind[j] ?? b.matrixWorld.clone().invert());
  const names = bones.map((b, j) => b.name || `bone${j}`);
  rest.detail.capture_names = names;
  rest.detail.capture_bind = binds.flatMap((m) => m.toArray());
  const skel = new Geometry(), name = skel.addStringAttrib('point', 'name');
  bones.forEach((b, j) => (name.data[skel.addPoint(0, 0, 0)] = names[j]));
  bones.forEach((b, j) => {
    const p = boneAncestor(b.parent, idx);
    if (p >= 0) skel.addPrim([p, j], false);
  });
  const capture = setPose(skel.clone(), skelOf(skel), binds.map((m) => m.clone().invert()));
  prepared.set(src, (pr = { rest, capture, bones, skel, mixers: new Map() }));
  return pr;
}

/** Bone world matrices with clip `clipName` (or the first clip) at `time` seconds, looping. */
export function characterPoseAt(src: Loaded, clipName: string, time: number): Geometry {
  const pr = prepareCharacter(src), clip = src.animations.find((a) => a.name === clipName) ?? src.animations[0];
  if (!clip) return pr.capture;
  let mixer = pr.mixers.get(clip.name);
  if (!mixer) {
    for (const m of pr.mixers.values()) m.stopAllAction();
    pr.mixers.clear(); // one active clip at a time on the shared scene
    pr.mixers.set(clip.name, (mixer = new AnimationMixer(src.scene)));
    mixer.clipAction(clip).play();
  }
  mixer.setTime(clip.duration > 0 ? time % clip.duration : 0);
  src.scene.updateMatrixWorld(true);
  return setPose(pr.skel.clone(), skelOf(pr.skel), pr.bones.map((b) => b.matrixWorld.clone()));
}
