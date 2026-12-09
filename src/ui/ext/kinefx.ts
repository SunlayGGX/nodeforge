// UI extensions of the kinefx pack: skeleton drawing in the Scene View, glTF loading, Rigging / Characters / Crowds shelves.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Geometry } from '../../core/geometry.ts';
import { characterHooks } from '../../nodes/kinefx.ts';
import { isSkeletonGeo, skelOf } from '../../kinefx/skeleton.ts';
import { pickFile } from '../dom.ts';
import { appendToObject, createSop, registerShelfTool } from '../shelf_registry.ts';
import { viewportHooks } from '../viewport_hooks.ts';

// ------------------------------------------------------------------------------- skeleton drawing

/** Bones as octahedra from parent to child (wide end near the parent), joints as small spheres. */
function drawSkeleton(geo: Geometry, ghost: boolean): THREE.Object3D[] {
  const sk = skelOf(geo), P = geo.P, a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), u = new THREE.Vector3(), v = new THREE.Vector3();
  const tri: number[] = [], edges: number[] = [], lens: number[] = [];
  for (let j = 0; j < sk.n; j++) {
    const p = sk.parent[j];
    if (p < 0) continue;
    a.fromArray(P, p * 3), b.fromArray(P, j * 3), d.subVectors(b, a);
    const len = d.length();
    if (len < 1e-9) continue;
    lens.push(len);
    d.divideScalar(len);
    u.set(1, 0, 0).addScaledVector(d, -d.x);
    if (u.lengthSq() < 1e-4) u.set(0, 0, 1).addScaledVector(d, -d.z);
    u.normalize().multiplyScalar(len * 0.09);
    v.crossVectors(d, u);
    const c = a.clone().addScaledVector(d, len * 0.18), ring = [0, 1, 2, 3].map((k) => c.clone().addScaledVector(k % 2 ? v : u, k < 2 ? 1 : -1));
    for (let k = 0; k < 4; k++) {
      const m0 = ring[k], m1 = ring[(k + 1) % 4];
      tri.push(...a.toArray(), ...m1.toArray(), ...m0.toArray(), ...b.toArray(), ...m0.toArray(), ...m1.toArray());
      edges.push(...a.toArray(), ...m0.toArray(), ...b.toArray(), ...m0.toArray(), ...m0.toArray(), ...m1.toArray());
    }
  }
  const out: THREE.Object3D[] = [];
  const op = ghost ? 0.25 : 1;
  if (tri.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(tri, 3));
    g.computeVertexNormals();
    out.push(new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: 0x3f6fae, transparent: true, opacity: 0.55 * op, side: THREE.DoubleSide, depthWrite: false })));
    const e = new THREE.BufferGeometry();
    e.setAttribute('position', new THREE.Float32BufferAttribute(edges, 3));
    out.push(new THREE.LineSegments(e, new THREE.LineBasicMaterial({ color: 0xa9d2ff, transparent: op < 1, opacity: op })));
  }
  lens.sort((x, y) => x - y);
  const r = Math.max(1e-3, (lens[lens.length >> 1] ?? 0.1) * 0.07);
  const joints = new THREE.InstancedMesh(new THREE.SphereGeometry(r, 10, 6), new THREE.MeshLambertMaterial({ color: 0xffc94d, transparent: op < 1, opacity: op }), sk.n);
  const m = new THREE.Matrix4();
  for (let j = 0; j < sk.n; j++) joints.setMatrixAt(j, m.makeTranslation(P[j * 3], P[j * 3 + 1], P[j * 3 + 2]));
  out.push(joints);
  return out;
}

viewportHooks.geometry.push((geo, ctx) => (isSkeletonGeo(geo) ? drawSkeleton(geo, ctx.ghost) : []));

// ------------------------------------------------------------------------------- glTF loading (Character Import)

characterHooks.load = async (src) => {
  const loader = new GLTFLoader();
  if (src.startsWith('data:')) return loader.parseAsync(await (await fetch(src)).arrayBuffer(), '');
  if (src.trimStart().startsWith('{')) return loader.parseAsync(src, '');
  return loader.loadAsync(src);
};
characterHooks.pick = async () => {
  const f = await pickFile('.glb,.gltf');
  if (!f) return null;
  return new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
};
// shortcut: refresh through the debug handle (ui/ext modules get no App); add an app hook to viewport_hooks if more packs need it
characterHooks.onLoad = () => (globalThis as { nf?: { app?: { emit(e: string): void } } }).nf?.app?.emit('changed');

// ------------------------------------------------------------------------------- shelves

const tool = (shelf: string, label: string, type: string, icon: string, create = false) =>
  registerShelfTool({ shelf, label, icon, requires: `sop/${type}`, run: (app) => void (create ? createSop(app, type) : appendToObject(app, type)) });

tool('Rigging', 'Skeleton', 'skeleton', 'skeleton', true);
tool('Rigging', 'Rig Doctor', 'rigdoctor', 'skeleton');
tool('Rigging', 'Rig Pose', 'rigpose', 'bone');
tool('Rigging', 'IK Chains', 'ikchains', 'bone');
tool('Rigging', 'Rig Match Pose', 'rigmatchpose', 'bone');
tool('Rigging', 'Skeleton Blend', 'skeletonblend', 'bone');
tool('Rigging', 'Joint Capture', 'jointcaptureproximity', 'bone');
tool('Rigging', 'Bone Deform', 'bonedeform', 'bone');
tool('Characters', 'Test Character', 'testcharacter', 'skeleton', true);
tool('Characters', 'Character Import', 'characterimport', 'file', true);
tool('Characters', 'Motion Clip', 'motionclip', 'clip');
tool('Characters', 'Clip Evaluate', 'motionclipevaluate', 'clip');
tool('Crowds', 'Agent', 'agent', 'agent');
tool('Crowds', 'Crowd Source', 'crowdsource', 'agent');
tool('Crowds', 'Crowd Solver', 'crowdsolver', 'agent');
registerShelfTool({ shelf: 'Crowds', label: 'Crowd Example', icon: 'agent', run: (app) => void app.run('example.Crowd') });
