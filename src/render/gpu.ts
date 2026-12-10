// GPU path tracer ("Karma XPU" style): the CPU tracer's algorithm as a WebGL2 fragment shader. The two-level BVH
// (accel.ts), primitives (triangles, spheres, tubes), instances, materials, lights, light links, the environment CDF
// and images live in RGBA32F data textures (fetched by linear texel index), fog volumes in 3D textures. Material
// graphs become generated GLSL. Each pass traces one path per pixel and adds beauty/albedo/normal+depth into
// ping-pong float render targets (MRT); the frame is read back and developed by aov.ts, exactly like the CPU engine's.
// packScene() and fragmentShader() are pure (tested in Node); GpuJob needs a browser.
import { Accel } from './accel.ts';
import { develop, type Frame } from './aov.ts';
import { displaceScene } from './displace.ts';
import { envDist, lightMasks } from './env.ts';
import { EMIT_K, majorant } from './medium.ts';
import { MX_GLSL, MX_TARGETS, mxGlsl } from './mx.ts';
import { loadTextures } from './textures.ts';
import { sampleTex, type Tex } from './tracer.ts';
import type { RenderScene } from './scene_export.ts';
import type { RenderProgress, RenderRequest } from './worker.ts';

/** Data texture width; texel i is at (i % TEX_W, i / TEX_W). */
export const TEX_W = 2048;
export const NODE_TEXELS = 2, PRIM_TEXELS = 9, MAT_TEXELS = 9, LIGHT_TEXELS = 5, INST_TEXELS = 11;
export const MAX_GPU_VOLUMES = 8;
const LIGHT_TYPES = ['point', 'distant', 'spot', 'area', 'sun'];

export type Packed = {
  /** all BLAS nodes, then the TLAS: (min xyz, first child | first prim/instance slot), (max xyz, count; 0 = inner) */ nodes: Float32Array;
  /**
   * per prim slot (BLAS leaf order). Triangle: (v0, mat), (e1, 0), (e2, obj), (n0, u0), (n1, v0), (n2, u1), (Cd0, v1), (Cd1, u2), (Cd2, v2).
   * Sphere: (c, mat), (0, 1), (r, 0, 0, obj), (vel, 0), -, -, (Cd, 0). Tube: (p0, mat), (p1, 2), (r, 0, 0, obj), (vel0), (vel1), -, (Cd0), (Cd1).
   * Then, with motion, 3 texels of triangle vertex velocities per slot from off.vel.
   */
  prims: Float32Array;
  /**
   * materials (MAT_TEXELS each): (basecolor, usePointColor), (rough, metallic, reflect, ior), (transmission, opac, sssRadius, 0),
   * (emit, 0), base texture (offset, w, h, 0), rough texture, (coat, coatRough, sheen, sss), (sheenColor, 0), (sssColor, 0);
   * lights at off.light: (color, type), (pos, shadow), (dir, cosOuter), (u, cosInner), (v, 0); light-link masks at off.link (4 per texel);
   * instances at off.inst (TLAS leaf order): inverse rows at open (3) and close (3), forward rows (3), (BLAS root or -1, material, object, 0), (Cd, 0);
   * environment CDF at off.cdf (marginal h + 1, then conditional rows of w + 1; 4 per texel)
   */
  data: Float32Array;
  /** all images, one texel (rgb, 1) per pixel, rows top first */ images: Float32Array;
  off: { vel: number; light: number; link: number; inst: number; cdf: number };
  /** env map (offset, w, h); w = 0 when there is none */ env: number[];
  /** traversal start: the TLAS root with instances, else the world BLAS root (-1 = empty) */ tlasRoot: number;
  envTotal: number; numLights: number; linked: boolean; motion: boolean;
  /** generated GLSL: per-material graph evaluation (empty without graphs) */ graphs: string; sss: boolean;
  /** primitive kinds and instancing present (the shader compiles only what is used) */ sph: boolean; tub: boolean; inst: boolean;
};

/** Shader feature switches of a packed scene. */
export const shaderOpts = (pk: Packed) => ({ graphs: pk.graphs, envIS: pk.envTotal > 0, sss: pk.sss, sph: pk.sph, tub: pk.tub, inst: pk.inst, motion: pk.motion, links: pk.linked });

/** A float array holding `texels` RGBA texels, padded to whole TEX_W rows. */
const texels = (n: number) => new Float32Array(Math.max(1, Math.ceil(n / TEX_W)) * TEX_W * 4);

export function packScene(rs: RenderScene, acc: Accel, textures: Record<string, Tex>): Packed {
  let nNodes = acc.tlas.nodes, nPrims = 0;
  for (const b of acc.blas) nNodes += b.bvh.nodes, nPrims += b.bvh.order.length;
  const motion = !!rs.motion, velOff = nPrims * PRIM_TEXELS;
  const nodes = texels(nNodes * NODE_TEXELS), prims = texels(velOff + (motion ? nPrims * 3 : 0)), roots: number[] = [];
  let no = 0, po = 0;
  for (const { bvh, g, nt, ns } of acc.blas) {
    roots.push(bvh.order.length ? no : -1);
    for (let i = 0; i < bvh.nodes; i++) {
      const k = (no + i) * 8;
      for (let a = 0; a < 3; a++) nodes[k + a] = bvh.bounds[i * 6 + a], nodes[k + 4 + a] = bvh.bounds[i * 6 + 3 + a];
      nodes[k + 3] = (bvh.count[i] ? po : no) + bvh.child[i];
      nodes[k + 7] = bvh.count[i];
    }
    const S = g.spheres, C = g.tubes;
    for (let j = 0; j < bvh.order.length; j++) {
      const p = bvh.order[j], o = (po + j) * PRIM_TEXELS * 4, set = (t: number, v: ArrayLike<number>) => prims.set(v, o + t * 4);
      if (p < nt) {
        const s = p * 9, P = g.pos;
        for (let a = 0; a < 3; a++) {
          prims[o + a] = P[s + a], prims[o + 4 + a] = P[s + 3 + a] - P[s + a], prims[o + 8 + a] = P[s + 6 + a] - P[s + a];
          for (let k = 0; k < 3; k++) prims[o + 12 + k * 4 + a] = g.nrm[s + k * 3 + a], prims[o + 24 + k * 4 + a] = g.col[s + k * 3 + a];
        }
        prims[o + 3] = g.mat[p], prims[o + 11] = g.obj?.[p] ?? -1;
        for (let k = 0; k < 6; k++) prims[o + 15 + k * 4] = g.uv[p * 6 + k]; // the w slots of texels 3..8
        if (motion && g.vel) for (let k = 0; k < 3; k++) prims.set(g.vel.subarray(s + k * 3, s + k * 3 + 3), (velOff + (po + j) * 3 + k) * 4);
      } else if (p < nt + ns) {
        const i = p - nt;
        set(0, [S!.p[i * 4], S!.p[i * 4 + 1], S!.p[i * 4 + 2], S!.mat[i]]), set(1, [0, 0, 0, 1]), set(2, [S!.p[i * 4 + 3], 0, 0, S!.obj[i]]);
        if (S!.vel) set(3, S!.vel.subarray(i * 3, i * 3 + 3));
        set(6, S!.col.subarray(i * 3, i * 3 + 3));
      } else {
        const i = p - nt - ns, q = C!.p;
        set(0, [q[i * 8], q[i * 8 + 1], q[i * 8 + 2], C!.mat[i]]), set(1, [q[i * 8 + 4], q[i * 8 + 5], q[i * 8 + 6], 2]), set(2, [(q[i * 8 + 3] + q[i * 8 + 7]) / 2, 0, 0, C!.obj[i]]);
        if (C!.vel) set(3, C!.vel.subarray(i * 6, i * 6 + 3)), set(4, C!.vel.subarray(i * 6 + 3, i * 6 + 6));
        set(6, C!.col.subarray(i * 6, i * 6 + 3)), set(7, C!.col.subarray(i * 6 + 3, i * 6 + 6));
      }
    }
    no += bvh.nodes, po += bvh.order.length;
  }
  const T = acc.tlas, tlasRoot = no;
  for (let i = 0; i < T.nodes; i++) {
    const k = (no + i) * 8;
    for (let a = 0; a < 3; a++) nodes[k + a] = T.bounds[i * 6 + a], nodes[k + 4 + a] = T.bounds[i * 6 + 3 + a];
    nodes[k + 3] = T.count[i] ? T.child[i] : no + T.child[i];
    nodes[k + 7] = T.count[i];
  }

  // images: one linear buffer, each texture referenced by (offset, w, h)
  const refs = new Map<string, number[]>();
  let size = 0;
  for (const [url, t] of Object.entries(textures)) refs.set(url, [size, t.w, t.h]), (size += t.w * t.h);
  const images = texels(size);
  for (const [url, t] of Object.entries(textures)) {
    const off = refs.get(url)![0];
    for (let i = 0; i < t.w * t.h; i++) for (let c = 0; c < 3; c++) images[(off + i) * 4 + c] = t.data[i * 3 + c], images[(off + i) * 4 + 3] = 1;
  }
  const ref = (url: string) => refs.get(url) ?? [0, 0, 0];

  // small tables share one texture
  const masks = lightMasks(rs), em = rs.env.map ? textures[rs.env.map] : undefined, dist = em ? envDist(em) : null;
  const nI = T.order.length, nm = rs.materials.length, nl = rs.lights.length;
  const off = { vel: velOff, light: nm * MAT_TEXELS, link: 0, inst: 0, cdf: 0 };
  off.link = off.light + nl * LIGHT_TEXELS;
  off.inst = off.link + Math.ceil((masks?.length ?? 0) / 4);
  off.cdf = off.inst + nI * INST_TEXELS;
  const data = texels(off.cdf + (dist ? Math.ceil((dist.marg.length + dist.cond.length) / 4) : 0));
  rs.materials.forEach((m, i) => {
    data.set([...m.basecolor.slice(0, 3), m.usePointColor ? 1 : 0, m.rough, m.metallic, m.reflect, m.ior, m.transmission, m.opac, m.sssRadius ?? 0.1, 0, ...m.emit.slice(0, 3), 0,
      ...ref(m.texture), 0, ...ref(m.roughTexture), 0, m.coat ?? 0, m.coatRough ?? 0.1, m.sheen ?? 0, m.sss ?? 0, ...(m.sheenColor ?? [1, 1, 1]).slice(0, 3), 0, ...(m.sssColor ?? [0.8, 0.8, 0.8]).slice(0, 3), 0], i * MAT_TEXELS * 4);
  });
  rs.lights.forEach((l, i) => {
    data.set([...l.color, Math.max(0, LIGHT_TYPES.indexOf(l.type)), ...l.pos, l.shadow ? 1 : 0, ...l.dir, l.cosOuter, ...l.u, l.cosInner, ...l.v, 0], (off.light + i * LIGHT_TEXELS) * 4);
  });
  if (masks) data.set(masks, off.link * 4);
  for (let j = 0; j < nI; j++) {
    const k = T.order[j], o = (off.inst + j * INST_TEXELS) * 4;
    data.set(acc.inv.subarray(k * 12, k * 12 + 12), o);
    data.set((acc.inv1 ?? acc.inv).subarray(k * 12, k * 12 + 12), o + 12);
    data.set(acc.fwd.subarray(k * 12, k * 12 + 12), o + 24);
    data.set([roots[acc.ib[k]], acc.imat[k], acc.iobj[k], 0, ...acc.icd.subarray(k * 3, k * 3 + 3), 0], o + 36);
  }
  if (dist) data.set(dist.marg, off.cdf * 4), data.set(dist.cond, off.cdf * 4 + dist.marg.length);

  // material graphs → GLSL, one branch per material
  const imgCode = (file: string, uv: string) => { const r = refs.get(file); return r ? `img(ivec3(${r[0]}, ${r[1]}, ${r[2]}), ${uv})` : 'vec3(0.0)'; };
  const branches = rs.materials.map((m, i) => {
    const lines = Object.entries(m.graph ?? {}).filter(([k]) => MX_TARGETS[k]).map(([k, e]) => `s.${MX_TARGETS[k][0]} = ${mxGlsl(e, imgCode)}${MX_TARGETS[k][1] === 1 ? '.x' : ''};`);
    return lines.length ? `if (mi == ${i}) { ${lines.join(' ')} }` : '';
  }).filter(Boolean);
  const all = [rs, ...(rs.protos ?? [])], inst = T.order.length > 1;
  return {
    nodes, prims, data, images, off, env: ref(rs.env.map), envTotal: dist?.total ?? 0, tlasRoot: inst ? tlasRoot : roots[0], numLights: nl, linked: !!masks, motion,
    graphs: branches.length ? `void graphEval(int mi, vec3 sP, vec3 sN, vec2 sUV, vec3 sCd, vec3 sT, vec3 sB, inout Sh s) {\n  ${branches.join('\n  else ')}\n}` : '',
    sss: rs.materials.some((m) => (m.sss ?? 0) > 0 || !!m.graph?.subsurface),
    sph: all.some((g) => !!g.spheres?.mat.length), tub: all.some((g) => !!g.tubes?.mat.length), inst,
  };
}

export const VERTEX_SHADER = `#version 300 es
void main() { vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0; gl_Position = vec4(p, 0.0, 1.0); }`;

/** The path tracing fragment shader for `nv` fog volumes (sampler3D uniforms need constant indices, so they are generated). */
export function fragmentShader(nv: number, o: Partial<ReturnType<typeof shaderOpts>> = {}): string {
  const vols = Array.from({ length: nv }, (_, i) => i), on = (x?: boolean) => (x ? 1 : 0);
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
#define W ${TEX_W}
#define NV ${nv}
#define ENVIS ${on(o.envIS)}
#define SSS ${on(o.sss)}
#define SPH ${on(o.sph)}
#define TUB ${on(o.tub)}
#define INST ${on(o.inst)}
#define MOTION ${on(o.motion)}
#define LINKS ${on(o.links)}
const float PI = 3.14159265358979;
uniform sampler2D uNodes, uPrims, uData, uImg, uPrev0, uPrev1, uPrev2;
uniform int uNumLights, uMaxDepth, uFrame, uTlasRoot, uMotion, uLinked, uVelOff, uLightOff, uLinkOff, uInstOff, uCdfOff;
uniform uint uSeed;
uniform ivec2 uRes;
uniform ivec4 uRegion;
uniform float uEps, uLens, uFocus, uMaj, uEnvTotal;
uniform vec3 uCamPos, uCamX, uCamY, uCamZ, uEnvColor;
uniform vec2 uTan;
uniform mat3 uEnvRot;
uniform ivec3 uEnvMap;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;

vec4 fetch(sampler2D s, int i) { return texelFetch(s, ivec2(i % W, i / W), 0); }
vec4 dat(int i) { return fetch(uData, i); }
uint rs;
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rnd() { rs = pcg(rs); return float(rs >> 8) / 16777216.0; }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float gTime;

// ---------------------------------------------------------------- two-level BVH (same layout as accel.ts)
// Feature switches (INST, SPH, TUB, MOTION) compile only what the scene uses: D3D compiles big loops very slowly.
float hT, hU, hV;
int hPrim, hInst;
#if INST
void instRows(int k, out vec4 r0, out vec4 r1, out vec4 r2) {
  int b = uInstOff + k * ${INST_TEXELS};
  r0 = dat(b); r1 = dat(b + 1); r2 = dat(b + 2);
#if MOTION
  r0 = mix(r0, dat(b + 3), gTime); r1 = mix(r1, dat(b + 4), gTime); r2 = mix(r2, dat(b + 5), gTime);
#endif
}
#endif
#if SPH
float sphereHit(vec3 oc, vec3 d, float dd, float r, float tmax) {
  float b = dot(oc, d), c = dot(oc, oc) - r * r, h = b * b - dd * c;
  if (h < 0.0) return -1.0;
  float sq = sqrt(h), t = (-b - sq) / dd;
  if (t <= 0.0) t = (-b + sq) / dd;
  return t > 0.0 && t < tmax ? t : -1.0;
}
#endif
#if TUB
float capsuleHit(vec3 o, vec3 d, float dd, vec3 pa, vec3 pb, float r) {
  vec3 ba = pb - pa, oa = o - pa;
  float baba = dot(ba, ba), bard = dot(ba, d), baoa = dot(ba, oa), rdoa = dot(d, oa), oaoa = dot(oa, oa);
  float a = baba * dd - bard * bard, b = baba * rdoa - baoa * bard, c = baba * oaoa - baoa * baoa - r * r * baba, h = b * b - a * c;
  if (h < 0.0) return -1.0;
  if (a > 1e-12 * baba * dd) {
    float t = (-b - sqrt(h)) / a, y = baoa + t * bard;
    if (y > 0.0 && y < baba) return t;
  }
  // end caps: the nearer entry into the spheres at a and b (rays along the axis only hit caps)
  vec3 ob = o - pb;
  float ba2 = dot(d, oa), ha = ba2 * ba2 - dd * (dot(oa, oa) - r * r), bb2 = dot(d, ob), hb = bb2 * bb2 - dd * (dot(ob, ob) - r * r);
  float ta = ha > 0.0 ? (-ba2 - sqrt(ha)) / dd : -1.0, tb = hb > 0.0 ? (-bb2 - sqrt(hb)) / dd : -1.0;
  return ta > 0.0 && (tb <= 0.0 || ta < tb) ? ta : tb;
}
#endif
// Both levels in one loop with one stack: a TLAS leaf (one instance) moves the ray into the instance's space and
// pushes an exit marker (-1) under the payload's BLAS root. Without instances: the world BLAS only.
bool trace(vec3 ow, vec3 dw, float tmax, bool anyHit) {
  // no continue after changing the ray: D3D11 (FXC) miscompiles that loop shape
  vec3 o = ow, d = dw, inv = 1.0 / vec3(d.x == 0.0 ? 1e-20 : d.x, d.y == 0.0 ? 1e-20 : d.y, d.z == 0.0 ? 1e-20 : d.z), ad = abs(d);
  int ax = ad.x >= ad.y && ad.x >= ad.z ? 0 : ad.y >= ad.z ? 1 : 2, inst = 0, sp = 0;
  bool neg = d[ax] < 0.0, hit = false;
  float best = tmax, dd = dot(d, d);
  int stack[64];
#if INST
  bool inB = false;
#else
  if (uTlasRoot < 0) return false;
#endif
  stack[sp++] = uTlasRoot; // the TLAS root, or the world BLAS root without instances
  while (sp > 0) {
    int e = stack[--sp];
#if INST
    if (e < 0) { // leave the instance
      inB = false; o = ow; d = dw;
      inv = 1.0 / vec3(d.x == 0.0 ? 1e-20 : d.x, d.y == 0.0 ? 1e-20 : d.y, d.z == 0.0 ? 1e-20 : d.z); ad = abs(d);
      ax = ad.x >= ad.y && ad.x >= ad.z ? 0 : ad.y >= ad.z ? 1 : 2; neg = d[ax] < 0.0; dd = dot(d, d);
    } else
#endif
    {
      vec4 a = fetch(uNodes, e * 2), b = fetch(uNodes, e * 2 + 1);
      vec3 t0 = (a.xyz - o) * inv, t1 = (b.xyz - o) * inv, mn = min(t0, t1), mx = max(t0, t1);
      float lo = max(max(mn.x, mn.y), mn.z), hi = min(min(mx.x, mx.y), mx.z);
      if (hi >= lo && hi > 0.0 && lo < best) {
        int c = int(b.w), first = int(a.w);
        if (c == 0) {
          bool nearLeft = (fetch(uNodes, first * 2)[ax] <= fetch(uNodes, first * 2 + 2)[ax]) != neg;
          if (sp < 62) { stack[sp++] = nearLeft ? first + 1 : first; stack[sp++] = nearLeft ? first : first + 1; }
        }
#if INST
        else if (!inB) { // a TLAS leaf holds one instance: enter its space, the exit marker (-1) goes under its BLAS root
          int root = int(dat(uInstOff + first * ${INST_TEXELS} + 9).x);
          if (root >= 0 && sp < 62) {
            vec4 r0, r1, r2;
            instRows(first, r0, r1, r2);
            vec4 oh = vec4(ow, 1.0);
            o = vec3(dot(r0, oh), dot(r1, oh), dot(r2, oh)); d = vec3(dot(r0.xyz, dw), dot(r1.xyz, dw), dot(r2.xyz, dw));
            inv = 1.0 / vec3(d.x == 0.0 ? 1e-20 : d.x, d.y == 0.0 ? 1e-20 : d.y, d.z == 0.0 ? 1e-20 : d.z); ad = abs(d);
            ax = ad.x >= ad.y && ad.x >= ad.z ? 0 : ad.y >= ad.z ? 1 : 2; neg = d[ax] < 0.0; dd = dot(d, d);
            inB = true; inst = first;
            stack[sp++] = -1; stack[sp++] = root;
          }
        }
#endif
        else {
          for (int j = first; j < first + c; j++) {
            vec4 p0 = fetch(uPrims, j * 9), p1 = fetch(uPrims, j * 9 + 1);
            float t = -1.0, u = 0.0, v = 0.0;
#if SPH || TUB
            int kind = int(p1.w);
            if (kind == 0) {
#endif
              vec3 v0 = p0.xyz, e1 = p1.xyz, e2 = fetch(uPrims, j * 9 + 2).xyz;
#if MOTION
              vec3 w0 = fetch(uPrims, uVelOff + j * 3).xyz, w1 = fetch(uPrims, uVelOff + j * 3 + 1).xyz, w2 = fetch(uPrims, uVelOff + j * 3 + 2).xyz;
              v0 += w0 * gTime; e1 += (w1 - w0) * gTime; e2 += (w2 - w0) * gTime;
#endif
              vec3 pv = cross(d, e2);
              float det = dot(e1, pv);
              if (det != 0.0) {
                float id = 1.0 / det;
                vec3 tv = o - v0, q = cross(tv, e1);
                u = dot(tv, pv) * id; v = dot(d, q) * id;
                if (u >= 0.0 && u <= 1.0 && v >= 0.0 && u + v <= 1.0) t = dot(e2, q) * id;
              }
#if SPH || TUB
            }
#endif
#if SPH
            else if (kind == 1) {
              vec3 cc = p0.xyz;
#if MOTION
              cc += fetch(uPrims, j * 9 + 3).xyz * gTime;
#endif
              t = sphereHit(o - cc, d, dd, fetch(uPrims, j * 9 + 2).x, best);
            }
#endif
#if TUB
            else {
              vec3 pa = p0.xyz, pb = p1.xyz;
#if MOTION
              pa += fetch(uPrims, j * 9 + 3).xyz * gTime; pb += fetch(uPrims, j * 9 + 4).xyz * gTime;
#endif
              t = capsuleHit(o, d, dd, pa, pb, fetch(uPrims, j * 9 + 2).x);
            }
#endif
            if (t > 0.0 && t < best) {
              best = t; hPrim = j; hInst = inst; hU = u; hV = v; hit = true;
              if (anyHit) return true;
            }
          }
        }
      }
    }
  }
  hT = best;
  return hit;
}

// world-space shading data of the last hit
vec3 sP, sNg, sN, sCd, sT, sB;
vec2 sUV;
int sMat, sObj;
void surface(vec3 o, vec3 d) {
  int j = hPrim, b9 = j * 9;
#if INST
  int k = hInst, ib = uInstOff + k * ${INST_TEXELS};
  vec4 r0, r1, r2;
  instRows(k, r0, r1, r2);
  vec4 oh = vec4(o, 1.0);
  vec3 q = vec3(dot(r0, oh), dot(r1, oh), dot(r2, oh)) + vec3(dot(r0.xyz, d), dot(r1.xyz, d), dot(r2.xyz, d)) * hT;
#else
  vec3 q = o + d * hT;
#endif
  vec4 p0 = fetch(uPrims, b9), p1 = fetch(uPrims, b9 + 1), p2 = fetch(uPrims, b9 + 2);
  vec3 ng, n, cd, T = vec3(0.0), B = vec3(0.0);
  vec2 uv = vec2(0.0);
  sMat = int(p0.w); sObj = int(p2.w);
#if SPH || TUB
  int kind = int(p1.w);
  if (kind == 0) {
#endif
    vec3 e1 = p1.xyz, e2 = p2.xyz;
#if MOTION
    vec3 w0 = fetch(uPrims, uVelOff + j * 3).xyz, w1 = fetch(uPrims, uVelOff + j * 3 + 1).xyz, w2 = fetch(uPrims, uVelOff + j * 3 + 2).xyz;
    e1 += (w1 - w0) * gTime; e2 += (w2 - w0) * gTime;
#endif
    vec4 n0 = fetch(uPrims, b9 + 3), n1 = fetch(uPrims, b9 + 4), n2 = fetch(uPrims, b9 + 5), c0 = fetch(uPrims, b9 + 6), c1 = fetch(uPrims, b9 + 7), c2 = fetch(uPrims, b9 + 8);
    float u = hU, v = hV, w = 1.0 - u - v;
    ng = cross(e1, e2); n = n0.xyz * w + n1.xyz * u + n2.xyz * v; cd = c0.xyz * w + c1.xyz * u + c2.xyz * v;
    vec2 uv0 = vec2(n0.w, n1.w), uv1 = vec2(n2.w, c0.w), uv2 = vec2(c1.w, c2.w), d1 = uv1 - uv0, d2 = uv2 - uv0;
    uv = uv0 * w + uv1 * u + uv2 * v;
    float det = d1.x * d2.y - d1.y * d2.x;
    if (det != 0.0) { T = (e1 * d2.y - e2 * d1.y) / det; B = (e2 * d1.x - e1 * d2.x) / det; }
#if SPH || TUB
  }
#endif
#if SPH
  else if (kind == 1) {
    vec3 cc = p0.xyz;
#if MOTION
    cc += fetch(uPrims, b9 + 3).xyz * gTime;
#endif
    ng = n = q - cc; cd = fetch(uPrims, b9 + 6).xyz;
  }
#endif
#if TUB
  else {
    vec3 pa = p0.xyz, pb = p1.xyz;
#if MOTION
    pa += fetch(uPrims, b9 + 3).xyz * gTime; pb += fetch(uPrims, b9 + 4).xyz * gTime;
#endif
    vec3 ba = pb - pa;
    float s = clamp(dot(q - pa, ba) / max(1e-30, dot(ba, ba)), 0.0, 1.0);
    ng = n = q - pa - ba * s; cd = mix(fetch(uPrims, b9 + 6).xyz, fetch(uPrims, b9 + 7).xyz, s); uv = vec2(s, 0.0); T = ba;
  }
#endif
#if INST
  // normals by the inverse transpose, tangents by the forward matrix
  vec4 i9 = dat(ib + 9), f0 = dat(ib + 6), f1 = dat(ib + 7), f2 = dat(ib + 8);
  if (i9.y >= 0.0) sMat = int(i9.y);
  if (i9.z >= 0.0) sObj = int(i9.z);
  cd *= dat(ib + 10).rgb;
  ng = ng.x * r0.xyz + ng.y * r1.xyz + ng.z * r2.xyz;
  n = n.x * r0.xyz + n.y * r1.xyz + n.z * r2.xyz;
  T = vec3(dot(f0.xyz, T), dot(f1.xyz, T), dot(f2.xyz, T)); B = vec3(dot(f0.xyz, B), dot(f1.xyz, B), dot(f2.xyz, B));
#endif
  sNg = normalize(ng);
  sN = dot(n, n) > 0.0 ? normalize(n) : sNg;
  sT = dot(T, T) > 0.0 ? normalize(T) : vec3(0.0);
  sB = dot(B, B) > 0.0 ? normalize(B) : vec3(0.0);
  sCd = cd; sP = o + d * hT; sUV = uv;
}

// ---------------------------------------------------------------- volumes
#if NV > 0
uniform vec4 uVolX[NV * 3], uVolP[NV];
uniform vec3 uVolC[NV];
${vols.map((i) => `uniform sampler3D uVol${i};`).join('\n')}
vec4 volTex(int i, vec3 p) {
${vols.map((i) => `  if (i == ${i}) return texture(uVol${i}, p);`).join('\n')}
  return vec4(0.0);
}
vec3 fire(float t) {
  t = clamp(t, 0.0, 1.5);
  return vec3(1.0, 0.35, 0.08) * smoothstep(0.0, 0.35, t) + vec3(0.0, 0.45, 0.22) * smoothstep(0.3, 0.9, t) + vec3(0.0, 0.2, 0.6) * smoothstep(0.9, 1.5, t);
}
float mSigma;
vec3 mAlb, mEmit;
void mediumAt(vec3 x) {
  float s = 0.0;
  vec3 a = vec3(0.0), e = vec3(0.0);
  vec4 h = vec4(x, 1.0);
  for (int i = 0; i < NV; i++) {
    vec3 u = vec3(dot(uVolX[i * 3], h), dot(uVolX[i * 3 + 1], h), dot(uVolX[i * 3 + 2], h));
    if (any(lessThan(u, vec3(0.0))) || any(greaterThan(u, vec3(1.0)))) continue;
    vec4 t = volTex(i, u);
    float sv = max(0.0, t.r) * uVolP[i].x;
    s += sv;
    a += sv * uVolC[i];
    if (t.g > 0.0) e += fire(t.g) * t.g * uVolP[i].y * ${EMIT_K.toFixed(1)};
  }
  mSigma = s;
  mAlb = s > 0.0 ? a / s : vec3(0.0);
  mEmit = e;
}
vec2 volInterval(vec3 o, vec3 d, float tmax) {
  float lo = 1e30, hi = -1e30;
  for (int i = 0; i < NV; i++) {
    float a = 0.0, b = tmax;
    for (int r = 0; r < 3; r++) {
      vec4 m = uVolX[i * 3 + r];
      float oo = dot(m, vec4(o, 1.0)), dd = dot(m.xyz, d);
      if (dd == 0.0) { if (oo < 0.0 || oo > 1.0) b = -1.0; continue; }
      float t0 = -oo / dd, t1 = (1.0 - oo) / dd;
      a = max(a, min(t0, t1));
      b = min(b, max(t0, t1));
    }
    if (a < b) { lo = min(lo, a); hi = max(hi, b); }
  }
  return vec2(lo, hi);
}
float transmittance(vec3 o, vec3 d, float tmax) {
  vec2 iv = volInterval(o, d, tmax);
  float T = 1.0, t = iv.x;
  for (int s = 0; s < 4096 && T > 1e-4; s++) {
    t -= log(1.0 - rnd()) / uMaj;
    if (!(t < iv.y)) break;
    mediumAt(o + d * t);
    T *= max(0.0, 1.0 - mSigma / uMaj);
  }
  return T > 1e-4 ? T : 0.0;
}
#else
float transmittance(vec3 o, vec3 d, float tmax) { return 1.0; }
#endif

// ---------------------------------------------------------------- shading
vec3 img(ivec3 r, vec2 uv) {
  float fw = float(r.y), fh = float(r.z);
  int x = int(mod(floor(uv.x * fw), fw)), y = int(mod(floor((1.0 - uv.y) * fh), fh));
  return fetch(uImg, r.x + y * r.y + x).rgb;
}
vec3 envAt(vec3 d) {
  if (uEnvMap.y == 0) return uEnvColor;
  vec3 r = uEnvRot * d;
  return img(uEnvMap, vec2(0.5 + atan(r.x, -r.z) / (2.0 * PI), 1.0 - acos(clamp(r.y, -1.0, 1.0)) / PI)) * uEnvColor;
}
float mis(float a, float b) { return a * a / (a * a + b * b); }
#if ENVIS
float cdf(int i) { vec4 t = dat(uCdfOff + (i >> 2)); int c = i & 3; return c == 0 ? t.x : c == 1 ? t.y : c == 2 ? t.z : t.w; }
int findCdf(int lo, int hi, float x) { for (int k = 0; k < 32 && hi - lo > 1; k++) { int m = (lo + hi) >> 1; if (cdf(m) <= x) lo = m; else hi = m; } return lo; }
/** pdf of an env-space direction: texel luminance × sin(row center) / total, over the texel's solid angle */
float envPdf(vec3 de) {
  float th = acos(clamp(de.y, -1.0, 1.0)), s = sin(th);
  if (s <= 0.0) return 0.0;
  int w = uEnvMap.y, h = uEnvMap.z;
  int col = min(w - 1, int(floor((0.5 + atan(de.x, -de.z) / (2.0 * PI)) * float(w))) % w), row = min(h - 1, int(floor(th / PI * float(h))));
  float l = lum(fetch(uImg, uEnvMap.x + row * w + col).rgb) * sin(PI * (float(row) + 0.5) / float(h));
  return l / uEnvTotal * float(w * h) / (2.0 * PI * PI * s);
}
bool sampleEnv(out vec3 wi, out float pdf) {
  float r1 = rnd(), r2 = rnd();
  int w = uEnvMap.y, h = uEnvMap.z, y = findCdf(0, h, r1), o = h + 1 + y * (w + 1), x = findCdf(o, o + w, r2) - o;
  float m0 = cdf(y), m1 = cdf(y + 1), c0 = cdf(o + x), c1 = cdf(o + x + 1);
  float fy = min(0.999, (r1 - m0) / max(1e-12, m1 - m0)), fx = min(0.999, (r2 - c0) / max(1e-12, c1 - c0));
  float th = PI * (float(y) + fy) / float(h), ph = ((float(x) + fx) / float(w) - 0.5) * 2.0 * PI, s = sin(th);
  vec3 de = vec3(s * sin(ph), cos(th), -s * cos(ph));
  pdf = envPdf(de);
  wi = transpose(uEnvRot) * de;
  return pdf > 0.0;
}
#endif
bool lightSample(int i, vec3 p, out vec3 wi, out float dist, out vec3 Li, out bool shadow) {
  int b = uLightOff + i * 5;
  vec4 l0 = dat(b), l1 = dat(b + 1), l2 = dat(b + 2), l3 = dat(b + 3), l4 = dat(b + 4);
  int type = int(l0.w);
  shadow = l1.w > 0.5;
  if (type == 1 || type == 4) { wi = -l2.xyz; dist = 1e30; Li = l0.rgb * PI; return true; }
  vec3 lp = l1.xyz;
  if (type == 3) { float r1 = rnd() * 2.0 - 1.0, r2 = rnd() * 2.0 - 1.0; lp += l3.xyz * r1 + l4.xyz * r2; }
  vec3 dl = lp - p;
  float d2 = dot(dl, dl);
  dist = sqrt(d2);
  wi = dl / dist;
  float k = PI / d2, cosL = -dot(wi, l2.xyz); // intensity I gives irradiance π·I/d²
  if (type == 2) k *= smoothstep(l2.w, max(l3.w, l2.w + 1e-6), cosL);
  if (type == 3) k *= max(0.0, cosL);
  Li = l0.rgb * k;
  return Li.r + Li.g + Li.b > 0.0;
}
int objMask(int obj) {
#if LINKS
  if (obj < 0) return 0xffffff;
  vec4 t = dat(uLinkOff + (obj >> 2));
  int c = obj & 3;
  return int(c == 0 ? t.x : c == 1 ? t.y : c == 2 ? t.z : t.w);
#else
  return 0xffffff;
#endif
}
vec3 toWorld(vec3 n, float x, float y, float z) {
  float s = n.z >= 0.0 ? 1.0 : -1.0, a = -1.0 / (s + n.z), b = n.x * n.y * a;
  vec3 t = vec3(1.0 + s * n.x * n.x * a, s * b, -s * n.x), bt = vec3(b, s + n.y * n.y * a, -n.y);
  return t * x + bt * y + n * z;
}
vec3 cosDir(vec3 n) { float r1 = rnd() * 2.0 * PI, r2 = rnd(), r = sqrt(r2); return normalize(toWorld(n, r * cos(r1), r * sin(r1), sqrt(1.0 - r2))); }
vec3 ggx(vec3 n, float a2) {
  float r1 = rnd() * 2.0 * PI, r2 = rnd();
  float c = sqrt((1.0 - r2) / (1.0 + (a2 - 1.0) * r2)), s = sqrt(max(0.0, 1.0 - c * c));
  return normalize(toWorld(n, s * cos(r1), s * sin(r1), c));
}
vec3 schlick(vec3 f0, float c) { return f0 + (1.0 - f0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0); }
float schlick1(float f0, float c) { return f0 + (1.0 - f0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0); }
float G1(float x, float a2) { return 2.0 * x / (x + sqrt(a2 + (1.0 - a2) * x * x)); }
float ggxD(float nh, float a2) { float dn = nh * nh * (a2 - 1.0) + 1.0; return a2 / (PI * dn * dn); }
vec3 offsetP(vec3 p, vec3 side, vec3 ng) { return p + ng * (dot(side, ng) >= 0.0 ? uEps : -uEps); }

struct Sh { vec3 albedo; float rough, metallic, reflect, ior, opac, transmission; vec3 emit; float coat, coatRough, sheen; vec3 sheenColor; float sss, sssRadius; vec3 sssColor, n; };
${MX_GLSL}
${o.graphs ?? ''}
Sh material(int mi, vec3 n) {
  int b = mi * ${MAT_TEXELS};
  vec4 m0 = dat(b), m1 = dat(b + 1), m2 = dat(b + 2), m4 = dat(b + 4), m5 = dat(b + 5), m6 = dat(b + 6);
  Sh s;
  s.albedo = m0.rgb;
  if (m0.w > 0.5) s.albedo *= sCd;
  if (m4.y > 0.0) s.albedo *= img(ivec3(m4.xyz), sUV);
  s.rough = m1.x;
  if (m5.y > 0.0) s.rough *= img(ivec3(m5.xyz), sUV).r;
  s.metallic = m1.y; s.reflect = m1.z; s.ior = m1.w; s.transmission = m2.x; s.opac = m2.y; s.sssRadius = m2.z; s.emit = dat(b + 3).rgb;
  s.coat = m6.x; s.coatRough = m6.y; s.sheen = m6.z; s.sss = m6.w; s.sheenColor = dat(b + 7).rgb; s.sssColor = dat(b + 8).rgb; s.n = n;
${o.graphs ? `  graphEval(mi, sP, n, sUV, sCd, sT, sB, s);
  s.rough = clamp(s.rough, 0.0, 1.0); s.metallic = clamp(s.metallic, 0.0, 1.0); s.opac = clamp(s.opac, 0.0, 1.0); s.transmission = clamp(s.transmission, 0.0, 1.0);
  s.coat = clamp(s.coat, 0.0, 1.0); s.coatRough = clamp(s.coatRough, 0.0, 1.0); s.sheen = clamp(s.sheen, 0.0, 1.0); s.sss = clamp(s.sss, 0.0, 1.0);` : ''}
  return s;
}

// scattering at a path vertex: mode 0 = surface BSDF (clear coat over GGX specular over Lambert + sheen),
// 1 = white Lambert (subsurface exits), 2 = isotropic phase function (fog)
struct Bs { vec3 n, wo, F0, kd, ksh; float nv, a2, ca2, coat, base, sss, pc, ps, pd; int mode; };
vec3 bsF(Bs b, vec3 wi) { // BSDF × cos
  if (b.mode == 2) return vec3(0.25 / PI);
  float nl = dot(b.n, wi);
  if (nl <= 0.0) return vec3(0.0);
  if (b.mode == 1) return vec3(nl / PI);
  vec3 hv = normalize(wi + b.wo);
  float nh = max(0.0, dot(b.n, hv)), lh = max(0.0, dot(wi, hv)), vh = dot(b.wo, hv);
  float spec = ggxD(nh, b.a2) * G1(b.nv, b.a2) * G1(nl, b.a2) / (4.0 * b.nv * nl);
  float coat = b.coat > 0.0 ? ggxD(nh, b.ca2) * G1(b.nv, b.ca2) * G1(nl, b.ca2) / (4.0 * b.nv * nl) * b.coat * schlick1(0.04, vh) : 0.0;
  return (b.kd * (1.0 - b.sss) / PI + b.ksh * pow(1.0 - lh, 5.0) + spec * schlick(b.F0, vh) * b.base + coat) * nl;
}
float bsPdf(Bs b, vec3 wi) {
  if (b.mode == 2) return 0.25 / PI;
  float nl = dot(b.n, wi);
  if (nl <= 0.0) return 0.0;
  if (b.mode == 1) return nl / PI;
  vec3 hv = normalize(wi + b.wo);
  float nh = max(0.0, dot(b.n, hv)), vh = max(1e-6, abs(dot(b.wo, hv)));
  return (b.pc * ggxD(nh, b.ca2) + b.ps * ggxD(nh, b.a2)) * nh / (4.0 * vh) + b.pd * nl / PI;
}
#if SSS
vec3 ssAlbedo(vec3 A) { A = clamp(A, 0.0, 0.999); vec3 k = 4.09712 + 4.20863 * A - sqrt(9.59217 + 41.6808 * A + 17.7126 * A * A); return 1.0 - k * k; }
#endif

vec3 aA, aN;
float aZ;
bool aSet;
void setAov(vec3 alb, vec3 n, vec3 p) {
  if (aSet) return;
  aA = alb; aN = n; aZ = -dot(p - uCamPos, uCamZ); aSet = true;
}

// One trace() call site: D3D inlines every call (and compiles the pixel shader at the first draw), so each extra
// site multiplies compile time. Every iteration traces one ray: a pending shadow ray of the last vertex's next-event
// estimation (lights, then one MIS-weighted environment sample), else the path's next segment. A subsurface random
// walk is a state of this loop too (free flights inside the mesh until a hit = the exit).
vec3 radiance(vec3 o, vec3 d) {
  vec3 L = vec3(0.0), tr = vec3(1.0), sssAlb = vec3(0.0);
  bool diffuseSeen = false, envOk = true, inSss = false, ending = false;
  float lastPdf = 0.0, sssR = 1.0;
  int depth = 0, steps = 0;
  Bs nb; // pending next-event estimation: vertex, normal, throughput, light mask, environment allowed
  vec3 nPo = vec3(0.0), nNg = vec3(0.0), nTr = vec3(0.0), sWi = vec3(0.0), sC = vec3(0.0);
  int nMask = 0, nIdx = 0, nCount = 0;
  bool nEnv = false;
  float sDist = 0.0;
  for (int guard = 0; guard < 1024; guard++) {
    bool shadow = false;
    while (nIdx < nCount) {
      int i = nIdx++;
      vec3 wi, Li;
      float dist = 1e30;
      bool sh = true;
      if (i < uNumLights) {
        if (i < 23 && ((nMask >> i) & 1) == 0) continue;
        if (!lightSample(i, nPo, wi, dist, Li, sh)) continue;
      } else {
#if ENVIS
        float pdf;
        if (!nEnv || !sampleEnv(wi, pdf)) continue;
        Li = envAt(wi) * mis(pdf, bsPdf(nb, wi)) / pdf;
#endif
      }
      if (nb.mode != 2 && dot(wi, nNg) <= 0.0) continue;
      vec3 f = bsF(nb, wi);
      if (f.r + f.g + f.b <= 0.0) continue;
      if (!sh) { L += nTr * f * Li; continue; }
      sWi = wi; sDist = dist; sC = nTr * f * Li; shadow = true;
      break;
    }
    if (!shadow && ending) break;
    float tmax = shadow ? sDist - 2.0 * uEps : inSss ? -log(1.0 - rnd()) * sssR : 1e30;
    bool hit = trace(shadow ? nPo : o, shadow ? sWi : d, tmax, shadow);
    if (shadow) {
      if (!hit) L += sC * transmittance(nPo, sWi, sDist);
      continue;
    }
    bool stop = false, doNee = false, scattered = false;
    Bs b;
    b.mode = 0;
    vec3 po = o, png = vec3(0.0), neeTr = tr;
    int mask = 0xffffff;
#if NV > 0
    if (!inSss) {
      // delta tracking up to the surface: emission at every tentative collision, scattering at real ones
      vec2 iv = volInterval(o, d, hit ? hT : 1e30);
      float t = iv.x;
      for (int s = 0; s < 4096; s++) {
        t -= log(1.0 - rnd()) / uMaj;
        if (!(t < iv.y)) break;
        vec3 x = o + d * t;
        mediumAt(x);
        L += tr * mEmit / uMaj;
        if (rnd() * uMaj >= mSigma) continue;
        setAov(mAlb, vec3(0.0), x);
        tr *= mAlb;
        b.mode = 2; po = x; doNee = true; neeTr = tr; envOk = true;
        float z = 1.0 - 2.0 * rnd(), r = sqrt(max(0.0, 1.0 - z * z)), ph = 2.0 * PI * rnd();
        o = x; d = vec3(r * cos(ph), r * sin(ph), z);
        lastPdf = 0.25 / PI; scattered = diffuseSeen = true;
        if (++depth > uMaxDepth) stop = true;
        break;
      }
    }
#endif
    if (inSss && !hit) {
#if SSS
      // inside: scatter isotropically after the free flight
      o += d * tmax;
      tr *= sssAlb;
      float q = max(tr.r, max(tr.g, tr.b));
      if (++steps > 256 || (q < 0.1 && rnd() >= q * 10.0)) break;
      if (q < 0.1) tr /= q * 10.0;
      float z = 1.0 - 2.0 * rnd(), r = sqrt(max(0.0, 1.0 - z * z)), ph = 2.0 * PI * rnd();
      d = vec3(r * cos(ph), r * sin(ph), z);
      continue;
#endif
    } else if (!scattered) {
      if (!hit) {
        float w = 1.0;
#if ENVIS
        if (lastPdf > 0.0) w = mis(lastPdf, envPdf(uEnvRot * d));
#endif
        if (envOk) L += tr * envAt(d) * w;
        break;
      }
      surface(o, d);
      if (inSss) {
        // the walk leaves the surface here: lit like a white Lambert surface, continues diffusely
        vec3 xn = dot(sNg, d) < 0.0 ? -sNg : sNg;
        inSss = false;
        po = sP + xn * uEps; png = xn; mask = objMask(sObj); envOk = (mask & 0x800000) != 0;
        b.n = xn; b.mode = 1; doNee = true; neeTr = tr;
        d = cosDir(xn); o = po; lastPdf = dot(xn, d) / PI; diffuseSeen = true;
      } else {
        vec3 p = sP, ng = sNg, n = sN;
        if (dot(n, ng) < 0.0) n = -n;
        bool front = dot(d, ng) < 0.0;
        if (!front) { ng = -ng; n = -n; } // two-sided: normals face the incoming ray
        if (dot(n, d) > 0.0) n = ng;
        int obj = sObj;
        Sh s = material(sMat, n);
        if (s.opac < 1.0 && rnd() >= s.opac) { o = offsetP(p, d, ng); continue; } // cutout: pass straight through
        if (dot(s.n, d) < 0.0) n = normalize(s.n); // graph normal (normal map), while it faces the viewer
        setAov(s.albedo, n, p);
        L += tr * s.emit;
        if (++depth > uMaxDepth) break;
        mask = objMask(obj);
        envOk = (mask & 0x800000) != 0;
        float rough = s.rough, coatRough = s.coatRough;
        if (diffuseSeen) { rough = max(rough, 0.5); coatRough = max(coatRough, 0.5); } // blur glossy lobes after a diffuse bounce (fireflies)
        vec3 wo = -d;
        float alpha = max(0.002, rough * rough), a2 = alpha * alpha, ca = max(0.002, coatRough * coatRough), tw = s.transmission * (1.0 - s.metallic);
        if (tw > 0.0 && rnd() < tw) {
          vec3 hm = rough > 0.01 ? ggx(n, a2) : n;
          float eta = front ? 1.0 / s.ior : s.ior, ci = abs(dot(wo, hm)), s2 = eta * eta * (1.0 - ci * ci);
          float ct = s2 < 1.0 ? sqrt(1.0 - s2) : 0.0;
          float rs_ = (eta * ci - ct) / (eta * ci + ct), rp = (ci - eta * ct) / (ci + eta * ct);
          float F = s2 >= 1.0 ? 1.0 : (rs_ * rs_ + rp * rp) / 2.0;
          if (rnd() < F) d = normalize(2.0 * ci * hm - wo);
          else { d = normalize(-wo * eta + hm * (eta * ci - ct)); tr *= s.albedo; }
          o = offsetP(p, d, ng);
          lastPdf = 0.0;
        } else {
          float f0 = (s.ior - 1.0) / (s.ior + 1.0);
          b.n = n; b.wo = wo; b.F0 = mix(vec3(f0 * f0 * s.reflect), s.albedo, s.metallic); b.nv = max(1e-4, dot(n, wo));
          vec3 Fv = schlick(b.F0, b.nv);
          float wc = s.coat * schlick1(0.04, b.nv);
          b.base = 1.0 - wc;
          float dm = (1.0 - s.metallic) * b.base;
          b.sss = s.sss > 0.0 && s.sssRadius > 0.0 && SSS == 1 ? s.sss : 0.0;
          b.kd = dm * (1.0 - Fv) * s.albedo; b.ksh = s.sheenColor * s.sheen * dm;
          b.a2 = a2; b.ca2 = ca * ca; b.coat = s.coat;
          float ws = lum(Fv) * b.base, wd = lum(b.kd) * (1.0 - b.sss) + lum(dm * (1.0 - Fv) * s.sssColor) * b.sss + lum(b.ksh);
          if (wc + ws + wd <= 0.0) break;
          // lobe probabilities, kept away from 0: rarely picked lobes get huge weights (sparkles)
          b.pc = wc > 0.0 ? clamp(wc / (wc + ws + wd), 0.05, 0.5) : 0.0;
          b.ps = (1.0 - b.pc) * (wd > 0.0 ? clamp(ws / (ws + wd), 0.25, 0.9) : 1.0);
          b.pd = 1.0 - b.pc - b.ps;
          po = offsetP(p, ng, ng); png = ng; doNee = true; neeTr = tr;
          float r = rnd();
          if (r < b.pc + b.ps) {
            bool coat = r < b.pc;
            float aa = coat ? b.ca2 : a2;
            vec3 hm = ggx(n, aa);
            float vh = dot(wo, hm);
            vec3 dn = normalize(2.0 * vh * hm - wo);
            float nl = dot(n, dn), nh = dot(n, hm);
            if (vh <= 0.0 || nl <= 0.0 || nh <= 0.0) stop = true;
            else {
              d = dn;
              tr *= (coat ? vec3(s.coat * schlick1(0.04, vh)) : schlick(b.F0, vh) * b.base) * (G1(b.nv, aa) * G1(nl, aa) * vh / (b.nv * nh * (coat ? b.pc : b.ps)));
              lastPdf = bsPdf(b, d);
              o = offsetP(p, d, ng);
            }
          }
#if SSS
          else if (b.sss > 0.0 && rnd() < b.sss) {
            // subsurface: enter, then walk (the inSss state above) until the walk leaves the mesh
            tr *= dm * (1.0 - Fv) / b.pd;
            sssAlb = ssAlbedo(s.sssColor); sssR = s.sssRadius; inSss = true; steps = 0;
            o = p - ng * uEps; d = cosDir(-ng);
          }
#endif
          else {
            d = cosDir(n);
            float shk = PI * pow(1.0 - max(0.0, dot(d, normalize(d + wo))), 5.0);
            tr *= (b.kd * (1.0 - b.sss) + b.ksh * shk) / (b.pd * (1.0 - b.sss));
            lastPdf = bsPdf(b, d);
            o = offsetP(p, d, ng);
            diffuseSeen = true;
          }
        }
      }
    }
    if (doNee) { nb = b; nPo = po; nNg = png; nTr = neeTr; nMask = mask; nEnv = envOk; nIdx = 0; nCount = uNumLights + ENVIS; }
    if (stop) ending = true; // finish this vertex's shadow rays first
    else if (!inSss && depth > 3) { float q = min(0.95, max(tr.r, max(tr.g, tr.b))); if (rnd() >= q) ending = true; else tr /= q; }
  }
  return L;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy); // row 0 = top image row, so readPixels returns the image top row first
  if (any(lessThan(px, uRegion.xy)) || any(greaterThanEqual(px, uRegion.zw))) {
    o0 = texelFetch(uPrev0, px, 0); o1 = texelFetch(uPrev1, px, 0); o2 = texelFetch(uPrev2, px, 0);
    return;
  }
  rs = pcg(uint(px.x) + pcg(uint(px.y) + pcg(uint(uFrame) + pcg(uSeed))));
  float cx = ((float(px.x) + rnd()) / float(uRes.x) * 2.0 - 1.0) * uTan.x, cy = (1.0 - (float(px.y) + rnd()) / float(uRes.y) * 2.0) * uTan.y;
  vec3 d = normalize(uCamX * cx + uCamY * cy - uCamZ), o = uCamPos;
  if (uLens > 0.0) {
    float f = uFocus * length(vec3(cx, cy, 1.0)), r = uLens * sqrt(rnd()), a = 2.0 * PI * rnd();
    o = uCamPos + uCamX * (r * cos(a)) + uCamY * (r * sin(a));
    d = normalize(uCamPos + d * f - o);
  }
  gTime = uMotion != 0 ? rnd() : 0.0;
  aSet = false;
  vec3 L = radiance(o, d);
  if (any(isnan(L)) || any(isinf(L))) L = vec3(0.0);
  o0 = texelFetch(uPrev0, px, 0) + vec4(min(L, vec3(64.0)), 1.0);
  o1 = texelFetch(uPrev1, px, 0) + (aSet ? vec4(aA, 0.0) : vec4(0.0));
  o2 = texelFetch(uPrev2, px, 0) + (aSet ? vec4(aN, aZ) : vec4(0.0));
}
`;
}

let avail: boolean | undefined;
/** WebGL2 with renderable float textures. */
export function gpuAvailable(): boolean {
  if (avail === undefined) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      avail = !!gl?.getExtension('EXT_color_buffer_float');
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      avail = false;
    }
  }
  return avail;
}

/** One context and its compiled programs (by shader source) are kept between jobs: compiling takes seconds on D3D. */
type Ctx = { gl: WebGL2RenderingContext; progs: Map<string, WebGLProgram>; busy: boolean };
let shared: Ctx | null = null;

function newCtx(): Ctx {
  const gl = document.createElement('canvas').getContext('webgl2', { antialias: false, depth: false, alpha: false });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw new Error('WebGL2 with float render targets is not available');
  gl.bindVertexArray(gl.createVertexArray()); // attribute-less full-screen triangle
  return { gl, progs: new Map(), busy: true };
}

/** Compiles without blocking the page where KHR_parallel_shader_compile exists. */
async function program(c: Ctx, src: string): Promise<WebGLProgram> {
  const gl = c.gl, have = c.progs.get(src);
  if (have) return have;
  const prog = gl.createProgram()!, shaders = [[gl.VERTEX_SHADER, VERTEX_SHADER], [gl.FRAGMENT_SHADER, src]] as const;
  const sh = shaders.map(([type, s]) => {
    const x = gl.createShader(type)!;
    gl.shaderSource(x, s);
    gl.compileShader(x);
    gl.attachShader(prog, x);
    return x;
  });
  gl.linkProgram(prog);
  const ext = gl.getExtension('KHR_parallel_shader_compile');
  while (ext && !gl.getProgramParameter(prog, ext.COMPLETION_STATUS_KHR)) await new Promise((r) => setTimeout(r, 30));
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('GPU shader: ' + (sh.map((s) => gl.getShaderInfoLog(s)).join(' ').trim() || gl.getProgramInfoLog(prog)));
  if (c.progs.size > 8) c.progs.clear(); // shortcut: graph edits make new sources; keep a few
  c.progs.set(src, prog);
  return prog;
}

/** Progressive GPU render job; same interface as the CPU RenderJob. */
export class GpuJob {
  readonly done: Promise<RenderProgress | null>;
  error = '';
  private finish!: (p: RenderProgress | null) => void;
  private stopped = false;
  private cleanup: (() => void) | null = null;

  constructor(req: RenderRequest, onProgress?: (p: RenderProgress) => void) {
    this.done = new Promise((r) => (this.finish = r));
    this.run(req, onProgress).catch((e) => {
      this.error = (e as Error).message || String(e);
      this.stop();
    });
  }

  stop(result: RenderProgress | null = null): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cleanup?.();
    this.finish(result);
  }

  private async run(req: RenderRequest, onProgress?: (p: RenderProgress) => void): Promise<void> {
    const t0 = performance.now(), textures = await loadTextures(req.scene);
    if (this.stopped) return;
    const rs = displaceScene(req.scene, (f, u, v) => (textures[f] ? sampleTex(textures[f], u, v) : [0, 0, 0]));
    const { width: w, height: h } = rs;
    // a second job running at the same time (e.g. a ROP render beside the Render View) gets a throwaway context
    const ctx = shared && !shared.busy && !shared.gl.isContextLost() ? shared : newCtx(), gl = ctx.gl;
    if (!shared || shared.gl.isContextLost()) shared = ctx;
    ctx.busy = true;
    const own: WebGLTexture[] = [], fbs: WebGLFramebuffer[] = [];
    let fence: WebGLSync | null = null;
    this.cleanup = () => {
      if (fence) gl.deleteSync(fence);
      own.forEach((t) => gl.deleteTexture(t));
      fbs.forEach((f) => gl.deleteFramebuffer(f));
      if (ctx === shared) ctx.busy = false;
      else gl.getExtension('WEBGL_lose_context')?.loseContext();
    };
    const vols = (rs.volumes ?? []).slice(0, MAX_GPU_VOLUMES); // shortcut: extra volumes are dropped on the GPU, use CPU for more
    const tb = performance.now(), acc = new Accel(rs), pk = packScene(rs, acc, textures);
    const all = [rs, ...(rs.protos ?? [])];
    const stats: Record<string, number> = {
      triangles: all.reduce((s, g) => s + g.mat.length, 0), spheres: all.reduce((s, g) => s + (g.spheres?.mat.length ?? 0), 0),
      tubes: all.reduce((s, g) => s + (g.tubes?.mat.length ?? 0), 0), instances: rs.instances?.proto.length ?? 0, payloads: rs.protos?.length ?? 0,
      lights: rs.lights.length + (rs.env.map ? 1 : 0), buildMs: performance.now() - tb,
      gpuMB: (pk.nodes.length + pk.prims.length + pk.data.length + pk.images.length) * 4 / 1048576,
    };
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    for (const a of [pk.nodes, pk.prims, pk.data, pk.images]) if (a.length / 4 / TEX_W > maxTex) throw new Error('Scene too large for the GPU engine; use CPU');

    const tc = performance.now(), prog = await program(ctx, fragmentShader(vols.length, shaderOpts(pk)));
    stats.compileMs = performance.now() - tc;
    if (this.stopped) return;
    gl.useProgram(prog);
    const U = (n: string) => gl.getUniformLocation(prog, n);

    let unit = 0;
    const bind = (name: string, target: number, tex: WebGLTexture) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target, tex);
      gl.uniform1i(U(name), unit++);
    };
    const tex = () => own[own.push(gl.createTexture()!) - 1];
    const dataTex = (name: string, data: Float32Array) => {
      const t = tex();
      bind(name, gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, TEX_W, data.length / 4 / TEX_W, 0, gl.RGBA, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    };
    dataTex('uNodes', pk.nodes), dataTex('uPrims', pk.prims), dataTex('uData', pk.data), dataTex('uImg', pk.images);
    vols.forEach((v, i) => {
      const t = tex(), n = v.density.length, rg = new Float32Array(n * 2);
      for (let k = 0; k < n; k++) rg[k * 2] = v.density[k], rg[k * 2 + 1] = v.emit?.[k] ?? 0;
      bind(`uVol${i}`, gl.TEXTURE_3D, t);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RG16F, v.res[0], v.res[1], v.res[2], 0, gl.RG, gl.FLOAT, rg);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    });
    if (vols.length) {
      gl.uniform4fv(U('uVolX'), vols.flatMap((v) => v.xf));
      gl.uniform4fv(U('uVolP'), vols.flatMap((v) => [v.sigma, v.emitScale, 0, 0]));
      gl.uniform3fv(U('uVolC'), vols.flatMap((v) => v.color));
      gl.uniform1f(U('uMaj'), majorant(vols));
    }

    // ping-pong accumulation targets, 3 RGBA32F attachments each (beauty, albedo, normal + depth)
    const prevUnit = unit;
    gl.activeTexture(gl.TEXTURE0 + prevUnit); // don't disturb the data textures' units while creating the targets
    const targets = [0, 1].map(() => {
      const fb = fbs[fbs.push(gl.createFramebuffer()!) - 1], texs: WebGLTexture[] = [];
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      for (let k = 0; k < 3; k++) {
        const t = tex();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, t, 0);
        texs.push(t);
      }
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Float render targets are not supported');
      for (let k = 0; k < 3; k++) gl.clearBufferfv(gl.COLOR, k, [0, 0, 0, 0]);
      return { fb, texs };
    });
    ['uPrev0', 'uPrev1', 'uPrev2'].forEach((n, k) => gl.uniform1i(U(n), prevUnit + k));

    const c = rs.camera, e = rs.env, R = req.region ?? [0, 0, w, h];
    gl.uniform1i(U('uNumLights'), pk.numLights);
    gl.uniform1i(U('uMaxDepth'), req.maxDepth);
    gl.uniform1i(U('uTlasRoot'), pk.tlasRoot);
    gl.uniform1i(U('uMotion'), pk.motion ? 1 : 0);
    gl.uniform1i(U('uLinked'), pk.linked ? 1 : 0);
    for (const [k, v] of Object.entries({ uVelOff: pk.off.vel, uLightOff: pk.off.light, uLinkOff: pk.off.link, uInstOff: pk.off.inst, uCdfOff: pk.off.cdf })) gl.uniform1i(U(k), v);
    gl.uniform1ui(U('uSeed'), req.seed ?? 0);
    gl.uniform2i(U('uRes'), w, h);
    gl.uniform4i(U('uRegion'), R[0], R[1], R[2], R[3]);
    gl.uniform1f(U('uEps'), 1e-4 * acc.extent);
    gl.uniform1f(U('uEnvTotal'), pk.envTotal);
    gl.uniform3fv(U('uCamPos'), c.pos), gl.uniform3fv(U('uCamX'), c.x), gl.uniform3fv(U('uCamY'), c.y), gl.uniform3fv(U('uCamZ'), c.z);
    gl.uniform2f(U('uTan'), c.tanX, c.tanY);
    gl.uniform1f(U('uLens'), c.lens ?? 0);
    gl.uniform1f(U('uFocus'), c.focus ?? 1);
    gl.uniform3fv(U('uEnvColor'), e.color);
    gl.uniformMatrix3fv(U('uEnvRot'), true, e.rot);
    gl.uniform3i(U('uEnvMap'), pk.env[0], pk.env[1], pk.env[2]);
    gl.viewport(0, 0, w, h);

    const tr = performance.now();
    let cur = 0, passes = 0, batch = 1, shown = 0, last = tr, submitted = tr;
    const read = (): Frame => {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, targets[cur].fb);
      const bufs = [0, 1, 2].map((k) => {
        const b = new Float32Array(w * h * 4);
        gl.readBuffer(gl.COLOR_ATTACHMENT0 + k);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, b);
        return b;
      });
      return { w, h, beauty: bufs[0], albedo: bufs[1], aux: bufs[2] };
    };
    const tick = () => {
      if (this.stopped) return;
      if (fence) {
        if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) { setTimeout(tick, 2); return; }
        gl.deleteSync(fence);
        fence = null;
        // aim at ~30 ms of GPU work per batch, so the browser stays responsive
        batch = Math.max(1, Math.min(64, Math.round(batch * Math.min(2, 30 / Math.max(1, performance.now() - submitted)))));
      }
      const now = performance.now(), done = passes >= req.spp;
      if (done || (passes > shown && (!shown || now - last > 250))) {
        stats.renderMs = now - tr, stats.setupMs = tr - t0;
        const frame = read(), p: RenderProgress = { pixels: develop(frame, 'beauty', { exposure: req.exposure }), width: w, height: h, samples: passes, ms: now - t0, done, frame, stats: { ...stats } };
        shown = passes, last = now;
        onProgress?.(p);
        if (done) return this.stop(p);
      }
      for (let k = Math.min(batch, req.spp - passes); k > 0; k--) {
        const src = targets[cur], dst = targets[1 - cur];
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fb);
        src.texs.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + prevUnit + i); gl.bindTexture(gl.TEXTURE_2D, t); });
        gl.uniform1i(U('uFrame'), passes++);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        cur = 1 - cur;
      }
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      submitted = performance.now();
      setTimeout(tick, 0);
    };
    tick();
  }
}
