// Crowd agents: an agent definition is a skinned character baked to K frames per clip. Agents are packed prims whose
// payload is one of those shared frame geometries, so a crowd of thousands only holds clips × K meshes.
import { Matrix4, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { PointIndex } from '../core/spatial.ts';
import { clipFrames, clipInfo, clipWorlds } from './clip.ts';
import { nameIndex } from './skeleton.ts';
import { deform } from './skin.ts';

export type AgentClip = { name: string; frames: Geometry[]; seconds: number; speed: number };
export type AgentDef = { name: string; clips: AgentClip[] };

// payload geometry → its agent definition (packed refs survive clones, so any downstream node can find it)
const payloads = new WeakMap<Geometry, { def: AgentDef; clip: number; frame: number }>();
export const agentOf = (g: Geometry | undefined) => (g ? payloads.get(g) : undefined);

/** Bakes each clip to `K` skinned frames of `mesh` (captured) using the capture `bind` matrices. */
export function bakeAgent(name: string, mesh: Geometry, bind: Matrix4[], clips: Geometry[], K: number, keepColor: boolean): AgentDef {
  const def: AgentDef = { name, clips: [] }, names = (mesh.detail.capture_names ?? []) as string[];
  const src = mesh.clone();
  if (!keepColor) delete src.points.Cd, delete src.primAttribs.Cd, delete src.vertexAttribs.Cd;
  for (const clip of clips) {
    const info = clipInfo(clip);
    if (!info) throw new Error('Agent clip inputs must be Motion Clips');
    const len = clipFrames(info), frames: Geometry[] = [];
    for (let k = 0; k < K; k++) {
      const { sk, W } = clipWorlds(clip, (k / K) * len), idx = nameIndex(sk);
      const g = deform(src, bind, names.map((n) => (idx.has(n) ? W[idx.get(n)!] : null)));
      for (const a of ['capture_idx', 'capture_w']) delete g.points[a];
      g.detail = {};
      payloads.set(g, { def, clip: def.clips.length, frame: k });
      frames.push(g);
    }
    def.clips.push({ name: info.name, frames, seconds: len / info.fps, speed: info.speed });
  }
  return def;
}

/** The shared frame geometry for `clip` at `t` seconds (looping). */
export function agentFrame(def: AgentDef, clip: number, t: number): Geometry {
  const c = def.clips[clip], u = t / c.seconds;
  return c.frames[Math.floor((u - Math.floor(u)) * c.frames.length) % c.frames.length];
}

/** Row-major 3x3: rotation about Y by `h` radians (heading 0 faces +Z), uniformly scaled. */
export const headingMatrix = (h: number, s: number): number[] => [Math.cos(h) * s, 0, Math.sin(h) * s, 0, s, 0, -Math.sin(h) * s, 0, Math.cos(h) * s];

// ------------------------------------------------------------------------------- environment

/** Ground height lookup: triangles bucketed on an XZ grid; returns null off the terrain. */
export class Terrain {
  private tris: number[] = [];
  private cells = new Map<string, number[]>();
  private size = 1;
  private P: number[];
  constructor(geo: Geometry) {
    const g = geo.hasPacked() ? geo.unpack() : geo, P = g.P;
    for (const p of g.prims) if (p.closed && p.pts.length >= 3) for (let k = 1; k + 1 < p.pts.length; k++) this.tris.push(p.pts[0], p.pts[k], p.pts[k + 1]);
    const nt = this.tris.length / 3, b = g.bbox();
    this.size = Math.max(1e-3, Math.sqrt(((b.max.x - b.min.x) * (b.max.z - b.min.z)) / Math.max(1, nt)) * 2);
    this.P = P;
    for (let t = 0; t < nt; t++) {
      const [x0, x1, z0, z1] = this.ext(t);
      for (let i = Math.floor(x0 / this.size); i <= Math.floor(x1 / this.size); i++)
        for (let k = Math.floor(z0 / this.size); k <= Math.floor(z1 / this.size); k++) {
          const key = i + ',' + k;
          (this.cells.get(key) ?? this.cells.set(key, []).get(key)!).push(t);
        }
    }
  }
  private ext(t: number): number[] {
    const P = this.P, a = this.tris[t * 3] * 3, b = this.tris[t * 3 + 1] * 3, c = this.tris[t * 3 + 2] * 3;
    return [Math.min(P[a], P[b], P[c]), Math.max(P[a], P[b], P[c]), Math.min(P[a + 2], P[b + 2], P[c + 2]), Math.max(P[a + 2], P[b + 2], P[c + 2])];
  }
  height(x: number, z: number): number | null {
    const P = this.P;
    for (const t of this.cells.get(Math.floor(x / this.size) + ',' + Math.floor(z / this.size)) ?? []) {
      const a = this.tris[t * 3] * 3, b = this.tris[t * 3 + 1] * 3, c = this.tris[t * 3 + 2] * 3;
      const d = (P[b + 2] - P[c + 2]) * (P[a] - P[c]) + (P[c] - P[b]) * (P[a + 2] - P[c + 2]);
      if (Math.abs(d) < 1e-12) continue;
      const u = ((P[b + 2] - P[c + 2]) * (x - P[c]) + (P[c] - P[b]) * (z - P[c + 2])) / d;
      const v = ((P[c + 2] - P[a + 2]) * (x - P[c]) + (P[a] - P[c]) * (z - P[c + 2])) / d;
      if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) return u * P[a + 1] + v * P[b + 1] + (1 - u - v) * P[c + 1];
    }
    return null;
  }
}

export type Circle = { x: number; z: number; r: number };
/** Obstacles as XZ bounding circles of their connected pieces. */
export function obstacleCircles(geo: Geometry): Circle[] {
  // shortcut: one circle per connected piece is coarse for long walls; split walls into pieces or switch to segment distance
  const g = geo.hasPacked() ? geo.unpack() : geo, P = g.P, n = g.numPoints;
  const parent = Array.from({ length: n }, (_, i) => i), find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const p of g.prims) for (let k = 1; k < p.pts.length; k++) parent[find(p.pts[k])] = find(p.pts[0]);
  const box = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i), b = box.get(r) ?? [Infinity, -Infinity, Infinity, -Infinity];
    box.set(r, [Math.min(b[0], P[i * 3]), Math.max(b[1], P[i * 3]), Math.min(b[2], P[i * 3 + 2]), Math.max(b[3], P[i * 3 + 2])]);
  }
  return [...box.values()].map((b) => ({ x: (b[0] + b[1]) / 2, z: (b[2] + b[3]) / 2, r: Math.hypot(b[1] - b[0], b[3] - b[2]) / 2 }));
}

// ------------------------------------------------------------------------------- steering

export type Agent = { x: number; y: number; z: number; vx: number; vz: number; h: number; clip: number; t: number; speed: number; scale: number; wa: number; goal: number };
export type CrowdParms = {
  goals: Vector3[]; path: boolean; arrive: number; wander: number; sepradius: number; sepstrength: number; mindist: number;
  avoid: number; turnrate: number; maxaccel: number; runthreshold: number; walk: number; run: number; idle: number;
};

/** One solver step: seek/path + wander + separation + obstacle steering, then hard spacing and terrain projection. */
export function stepCrowd(agents: Agent[], def: AgentDef, prm: CrowdParms, obstacles: Circle[], terrain: Terrain | null, dt: number, rand: () => number): void {
  const n = agents.length, pos = new Float64Array(n * 3);
  agents.forEach((a, i) => ((pos[i * 3] = a.x), (pos[i * 3 + 2] = a.z)));
  const index = new PointIndex(pos, Math.max(prm.sepradius, 1e-3));
  for (let i = 0; i < n; i++) {
    const a = agents[i];
    let goal = prm.goals[prm.path ? a.goal : a.goal % prm.goals.length];
    let gx = goal.x - a.x, gz = goal.z - a.z, dist = Math.hypot(gx, gz);
    if (prm.path && dist < prm.arrive && a.goal < prm.goals.length - 1) {
      goal = prm.goals[++a.goal];
      (gx = goal.x - a.x), (gz = goal.z - a.z), (dist = Math.hypot(gx, gz));
    }
    const last = !prm.path || a.goal === prm.goals.length - 1;
    const want = dist > 1e-6 ? a.speed * (last ? Math.min(1, dist / Math.max(prm.arrive, 1e-3)) : 1) : 0;
    a.wa = Math.max(-1, Math.min(1, a.wa + (rand() - 0.5) * 4 * dt));
    const wan = a.wa * prm.wander, c = Math.cos(wan), s = Math.sin(wan);
    let dx = dist > 1e-6 ? (gx / dist) * want : 0, dz = dist > 1e-6 ? (gz / dist) * want : 0;
    [dx, dz] = [dx * c + dz * s, -dx * s + dz * c];
    // separation from neighbours
    for (const j of index.within(a.x, 0, a.z, prm.sepradius)) {
      if (j === i) continue;
      const ox = a.x - agents[j].x, oz = a.z - agents[j].z, d = Math.hypot(ox, oz) || 1e-6, k = (1 - d / prm.sepradius) * prm.sepstrength * a.speed;
      (dx += (ox / d) * k), (dz += (oz / d) * k);
    }
    // obstacles: push away and slide around the side we're already heading to
    for (const o of obstacles) {
      const ox = a.x - o.x, oz = a.z - o.z, d = Math.hypot(ox, oz) || 1e-6, gap = d - o.r;
      if (gap > prm.avoid) continue;
      const k = (1 - Math.max(0, gap) / prm.avoid) * a.speed * 2, nx = ox / d, nz = oz / d;
      const side = nz * dx - nx * dz >= 0 ? 1 : -1;
      (dx += (nx * 0.5 + nz * side) * k), (dz += (nz * 0.5 - nx * side) * k);
    }
    let sx = dx - a.vx, sz = dz - a.vz;
    const sl = Math.hypot(sx, sz), lim = prm.maxaccel * dt;
    if (sl > lim) (sx *= lim / sl), (sz *= lim / sl);
    a.vx += sx, a.vz += sz;
    const sp = Math.hypot(a.vx, a.vz), cap = a.speed * 1.5;
    if (sp > cap) (a.vx *= cap / sp), (a.vz *= cap / sp);
  }
  const px = agents.map((a) => a.x), pz = agents.map((a) => a.z);
  for (const a of agents) (a.x += a.vx * dt), (a.z += a.vz * dt);
  // hard spacing (position-based): a few relaxation passes, then out of obstacles
  for (let it = 0; it < 4; it++) {
    agents.forEach((a, i) => ((pos[i * 3] = a.x), (pos[i * 3 + 2] = a.z)));
    const idx = new PointIndex(pos, Math.max(prm.mindist, 1e-3));
    for (let i = 0; i < n; i++)
      for (const j of idx.within(agents[i].x, 0, agents[i].z, prm.mindist)) {
        if (j <= i) continue;
        const a = agents[i], b = agents[j], ox = a.x - b.x, oz = a.z - b.z, d = Math.hypot(ox, oz);
        if (d >= prm.mindist) continue;
        const nx = d > 1e-9 ? ox / d : Math.cos(i), nz = d > 1e-9 ? oz / d : Math.sin(i), m = (prm.mindist - d) / 2 + 1e-4;
        (a.x += nx * m), (a.z += nz * m), (b.x -= nx * m), (b.z -= nz * m);
      }
  }
  agents.forEach((a, i) => {
    for (const o of obstacles) {
      const ox = a.x - o.x, oz = a.z - o.z, d = Math.hypot(ox, oz) || 1e-6, rr = o.r + prm.mindist / 2;
      if (d < rr) (a.x = o.x + (ox / d) * rr), (a.z = o.z + (oz / d) * rr);
    }
    a.vx = (a.x - px[i]) / dt, a.vz = (a.z - pz[i]) / dt;
    if (terrain) a.y = terrain.height(a.x, a.z) ?? a.y;
    const sp = Math.hypot(a.vx, a.vz);
    if (sp > 0.05) {
      let turn = Math.atan2(a.vx, a.vz) - a.h;
      turn = Math.atan2(Math.sin(turn), Math.cos(turn));
      const lim = (prm.turnrate * Math.PI / 180) * dt;
      a.h += Math.max(-lim, Math.min(lim, turn));
    }
    // clip by speed, keeping the cycle phase when switching
    const next = sp > prm.runthreshold && prm.run >= 0 ? prm.run : sp < 0.15 && prm.idle >= 0 ? prm.idle : prm.walk >= 0 ? prm.walk : a.clip;
    if (next !== a.clip) (a.t = (a.t / def.clips[a.clip].seconds) * def.clips[next].seconds), (a.clip = next);
    const c = def.clips[a.clip];
    // shortcut: no foot planting; the clip plays at speed / natural speed so feet slide little
    a.t += c.speed > 1e-3 ? (dt * sp) / (c.speed * a.scale) : dt;
  });
}
