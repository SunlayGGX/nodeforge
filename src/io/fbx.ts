// FBX (binary 6.1+/7.x and ASCII 7.x) through three's FBXLoader, which parses synchronously and runs in Node.
// Meshes keep their node transforms (baked); FBXLoader triangulates polygons and splits vertices per corner, so corners
// are welded back by position and N / uv / Cd become vertex attributes.
import { LoadingManager, type Mesh } from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { Geometry } from '../core/geometry.ts';
import type { Loaded } from '../kinefx/import.ts';
import { latin1, weld } from './util.ts';

export const isFBX = (b: Uint8Array): boolean => /^Kaydara FBX Binary|^\s*; FBX|FBXHeaderExtension/.test(latin1(b.subarray(0, 4096)));

// texture loads are useless here: point them at an empty image instead of fetching files next to the page
const manager = new LoadingManager().setURLModifier(() => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');

/** Parsed FBX scene and clips (the `Loaded` shape of kinefx/import.ts, so Character Import's skinning code applies). */
export function parseFBX(bytes: Uint8Array): Loaded {
  // cameras read window.innerWidth and textures create <img>: give Node inert stand-ins for the parse only
  const g = globalThis as Record<string, unknown>, stub = typeof g.window === 'undefined';
  if (stub) Object.assign(g, { window: { innerWidth: 1, innerHeight: 1 }, document: { createElementNS: () => ({ addEventListener() {}, removeEventListener() {} }) } });
  try {
    const scene = new FBXLoader(manager).parse(bytes.slice().buffer, '');
    scene.updateMatrixWorld(true);
    return { scene, animations: scene.animations };
  } finally {
    if (stub) delete g.window, delete g.document;
  }
}

/** One welded mesh per FBX mesh node in world space, with a `name` prim attribute. */
export function readFBX(bytes: Uint8Array): Geometry {
  const out = new Geometry(), meshes: Mesh[] = [];
  parseFBX(bytes).scene.traverse((o) => void ((o as Mesh).isMesh && meshes.push(o as Mesh)));
  for (const m of meshes) {
    const bg = m.geometry, pos = bg.attributes.position;
    if (!pos) continue;
    const g = new Geometry(), corners = bg.index ? Array.from(bg.index.array) : Array.from({ length: pos.count }, (_, i) => i);
    const pts = weld(g, Array.from({ length: pos.count * 3 }, (_, i) => pos.getComponent(Math.floor(i / 3), i % 3)));
    for (let t = 0; t + 2 < corners.length; t += 3) g.addPrim([pts[corners[t]], pts[corners[t + 1]], pts[corners[t + 2]]]);
    for (const [name, key, size] of [['N', 'normal', 3], ['uv', 'uv', 2], ['Cd', 'color', 3]] as const) {
      const a = bg.attributes[key];
      if (!a) continue;
      const data: number[] = [];
      for (const c of corners.slice(0, g.numVertices)) {
        for (let k = 0; k < size; k++) data.push(a.getComponent(c, k));
        if (name === 'uv') data.push(0);
      }
      g.vertexAttribs[name] = { size: name === 'uv' ? 3 : size, data };
    }
    g.addStringAttrib('prim', 'name', m.name || 'mesh');
    out.append(g.transform(m.matrixWorld));
  }
  return out;
}
