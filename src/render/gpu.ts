// GPU path tracer ("Karma XPU" style): the CPU tracer's algorithm as a WebGL2 fragment shader. The BVH, triangles,
// materials, lights and images live in RGBA32F data textures (fetched by linear texel index), fog volumes in 3D textures.
// Each pass traces one path per pixel and adds beauty/albedo/normal+depth into ping-pong float render targets (MRT);
// the frame is read back and developed (tonemap, AOVs, denoise) by aov.ts, exactly like the CPU engine's.
// packScene() and fragmentShader() are pure (tested in Node); GpuJob needs a browser.
import { BVH } from './bvh.ts';
import { develop, type Frame } from './aov.ts';
import { EMIT_K, majorant } from './medium.ts';
import { loadTextures } from './textures.ts';
import type { RenderScene } from './scene_export.ts';
import type { Tex } from './tracer.ts';
import type { RenderProgress, RenderRequest } from './worker.ts';

/** Data texture width; texel i is at (i % TEX_W, i / TEX_W). */
export const TEX_W = 2048;
export const NODE_TEXELS = 2, TRI_TEXELS = 9, MAT_TEXELS = 6, LIGHT_TEXELS = 5;
export const MAX_GPU_VOLUMES = 8;
const LIGHT_TYPES = ['point', 'distant', 'spot', 'area', 'sun'];

export type Packed = {
  /** per BVH node: (min xyz, first child or first triangle), (max xyz, triangle count; 0 = inner node) */ nodes: Float32Array;
  /** per triangle in BVH order: (v0, material), (edge1, 0), (edge2, 0), (n0, u0), (n1, v0), (n2, u1), (Cd0, v1), (Cd1, u2), (Cd2, v2) */ tris: Float32Array;
  /** per material: (basecolor, usePointColor), (rough, metallic, reflect, ior), (transmission, opac, 0, 0), (emit, 0), base texture (offset, w, h, 0), rough texture (same) */ mats: Float32Array;
  /** per light: (color, type), (pos, shadow), (dir, cosOuter), (u, cosInner), (v, 0) */ lights: Float32Array;
  /** all images, one texel (rgb, 1) per pixel, rows top first */ images: Float32Array;
  /** env map (offset, w, h); w = 0 when there is none */ env: number[];
  numTris: number; numLights: number;
};

/** A float array holding `texels` RGBA texels, padded to whole TEX_W rows. */
const texels = (n: number) => new Float32Array(Math.max(1, Math.ceil(n / TEX_W)) * TEX_W * 4);

export function packScene(rs: RenderScene, bvh: BVH, textures: Record<string, Tex>): Packed {
  const nTri = rs.mat.length;
  const nodes = texels(bvh.nodes * NODE_TEXELS);
  for (let i = 0; i < bvh.nodes; i++) {
    for (let a = 0; a < 3; a++) nodes[i * 8 + a] = bvh.bounds[i * 6 + a], nodes[i * 8 + 4 + a] = bvh.bounds[i * 6 + 3 + a];
    nodes[i * 8 + 3] = bvh.child[i];
    nodes[i * 8 + 7] = bvh.count[i];
  }
  const tris = texels(nTri * TRI_TEXELS), P = rs.pos;
  for (let j = 0; j < nTri; j++) {
    const s = bvh.order[j], o = j * TRI_TEXELS * 4, uv = rs.uv;
    for (let a = 0; a < 3; a++) {
      tris[o + a] = P[s * 9 + a];
      tris[o + 4 + a] = P[s * 9 + 3 + a] - P[s * 9 + a];
      tris[o + 8 + a] = P[s * 9 + 6 + a] - P[s * 9 + a];
      for (let k = 0; k < 3; k++) tris[o + 12 + k * 4 + a] = rs.nrm[s * 9 + k * 3 + a], tris[o + 24 + k * 4 + a] = rs.col[s * 9 + k * 3 + a];
    }
    tris[o + 3] = rs.mat[s];
    for (let k = 0; k < 6; k++) tris[o + 15 + k * 4] = uv[s * 6 + k]; // the w slots of texels 3..8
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
  const mats = texels(rs.materials.length * MAT_TEXELS);
  rs.materials.forEach((m, i) => {
    mats.set([...m.basecolor.slice(0, 3), m.usePointColor ? 1 : 0, m.rough, m.metallic, m.reflect, m.ior, m.transmission, m.opac, 0, 0, ...m.emit.slice(0, 3), 0,
      ...ref(m.texture), 0, ...ref(m.roughTexture), 0], i * MAT_TEXELS * 4);
  });
  const lights = texels(rs.lights.length * LIGHT_TEXELS);
  rs.lights.forEach((l, i) => {
    lights.set([...l.color, Math.max(0, LIGHT_TYPES.indexOf(l.type)), ...l.pos, l.shadow ? 1 : 0, ...l.dir, l.cosOuter, ...l.u, l.cosInner, ...l.v, 0], i * LIGHT_TEXELS * 4);
  });
  return { nodes, tris, mats, lights, images, env: ref(rs.env.map), numTris: nTri, numLights: rs.lights.length };
}

export const VERTEX_SHADER = `#version 300 es
void main() { vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0; gl_Position = vec4(p, 0.0, 1.0); }`;

/** The path tracing fragment shader for `nv` fog volumes (sampler3D uniforms need constant indices, so they are generated). */
export function fragmentShader(nv: number): string {
  const vols = Array.from({ length: nv }, (_, i) => i);
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
#define W ${TEX_W}
#define NV ${nv}
const float PI = 3.14159265358979;
uniform sampler2D uNodes, uTris, uMats, uLights, uImg, uPrev0, uPrev1, uPrev2;
uniform int uNumTris, uNumLights, uMaxDepth, uFrame;
uniform uint uSeed;
uniform ivec2 uRes;
uniform float uEps, uLens, uFocus, uMaj;
uniform vec3 uCamPos, uCamX, uCamY, uCamZ, uEnvColor;
uniform vec2 uTan;
uniform mat3 uEnvRot;
uniform ivec3 uEnvMap;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;

vec4 fetch(sampler2D s, int i) { return texelFetch(s, ivec2(i % W, i / W), 0); }
uint rs;
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rnd() { rs = pcg(rs); return float(rs >> 8) / 16777216.0; }
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// ---------------------------------------------------------------- BVH (same traversal order as bvh.ts)
float hT, hU, hV;
int hTri;
bool trace(vec3 o, vec3 d, float tmax, bool anyHit) {
  if (uNumTris == 0) return false;
  vec3 inv = 1.0 / vec3(d.x == 0.0 ? 1e-20 : d.x, d.y == 0.0 ? 1e-20 : d.y, d.z == 0.0 ? 1e-20 : d.z);
  vec3 ad = abs(d);
  int ax = ad.x >= ad.y && ad.x >= ad.z ? 0 : ad.y >= ad.z ? 1 : 2;
  bool neg = d[ax] < 0.0;
  int stack[64];
  int sp = 0;
  stack[sp++] = 0;
  float best = tmax, bu = 0.0, bv = 0.0;
  int hit = -1;
  while (sp > 0) {
    int node = stack[--sp];
    vec4 a = fetch(uNodes, node * 2), b = fetch(uNodes, node * 2 + 1);
    vec3 t0 = (a.xyz - o) * inv, t1 = (b.xyz - o) * inv, mn = min(t0, t1), mx = max(t0, t1);
    float lo = max(max(mn.x, mn.y), mn.z), hi = min(min(mx.x, mx.y), mx.z);
    if (!(hi >= lo && hi > 0.0 && lo < best)) continue;
    int c = int(b.w), first = int(a.w);
    if (c == 0) {
      bool nearLeft = (fetch(uNodes, first * 2)[ax] <= fetch(uNodes, first * 2 + 2)[ax]) != neg;
      if (sp < 63) { stack[sp++] = nearLeft ? first + 1 : first; stack[sp++] = nearLeft ? first : first + 1; }
      continue;
    }
    for (int j = first; j < first + c; j++) {
      vec3 v0 = fetch(uTris, j * 9).xyz, e1 = fetch(uTris, j * 9 + 1).xyz, e2 = fetch(uTris, j * 9 + 2).xyz;
      vec3 p = cross(d, e2);
      float det = dot(e1, p);
      if (det == 0.0) continue;
      float id = 1.0 / det;
      vec3 tv = o - v0;
      float u = dot(tv, p) * id;
      if (u < 0.0 || u > 1.0) continue;
      vec3 q = cross(tv, e1);
      float v = dot(d, q) * id;
      if (v < 0.0 || u + v > 1.0) continue;
      float t = dot(e2, q) * id;
      if (t > 0.0 && t < best) {
        if (anyHit) return true;
        best = t; hit = j; bu = u; bv = v;
      }
    }
  }
  if (hit < 0) return false;
  hT = best; hU = bu; hV = bv; hTri = hit;
  return true;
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
bool lightSample(int i, vec3 p, out vec3 wi, out float dist, out vec3 Li, out bool shadow) {
  vec4 l0 = fetch(uLights, i * 5), l1 = fetch(uLights, i * 5 + 1), l2 = fetch(uLights, i * 5 + 2), l3 = fetch(uLights, i * 5 + 3), l4 = fetch(uLights, i * 5 + 4);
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
float visible(vec3 p, vec3 wi, float dist) {
  if (trace(p, wi, dist - 2.0 * uEps, true)) return 0.0;
  return transmittance(p, wi, dist);
}
vec3 toWorld(vec3 n, float x, float y, float z) {
  float s = n.z >= 0.0 ? 1.0 : -1.0, a = -1.0 / (s + n.z), b = n.x * n.y * a;
  vec3 t = vec3(1.0 + s * n.x * n.x * a, s * b, -s * n.x), bt = vec3(b, s + n.y * n.y * a, -n.y);
  return t * x + bt * y + n * z;
}
vec3 ggx(vec3 n, float a2) {
  float r1 = rnd() * 2.0 * PI, r2 = rnd();
  float c = sqrt((1.0 - r2) / (1.0 + (a2 - 1.0) * r2)), s = sqrt(max(0.0, 1.0 - c * c));
  return normalize(toWorld(n, s * cos(r1), s * sin(r1), c));
}
vec3 schlick(vec3 f0, float c) { return f0 + (1.0 - f0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0); }
float G1(float x, float a2) { return 2.0 * x / (x + sqrt(a2 + (1.0 - a2) * x * x)); }
vec3 offsetP(vec3 p, vec3 side, vec3 ng) { return p + ng * (dot(side, ng) >= 0.0 ? uEps : -uEps); }

vec3 aA, aN;
float aZ;
bool aSet;
void setAov(vec3 alb, vec3 n, vec3 p) {
  if (aSet) return;
  aA = alb; aN = n; aZ = -dot(p - uCamPos, uCamZ); aSet = true;
}

vec3 radiance(vec3 o, vec3 d) {
  vec3 L = vec3(0.0), tr = vec3(1.0);
  bool diffuseSeen = false;
  int depth = 0;
  for (int guard = 0; guard < 64; guard++) {
    bool hit = trace(o, d, 1e30, false);
#if NV > 0
    {
      // delta tracking up to the surface: emission at every tentative collision, scattering at real ones
      vec2 iv = volInterval(o, d, hit ? hT : 1e30);
      bool sc = false;
      float t = iv.x;
      for (int s = 0; s < 4096; s++) {
        t -= log(1.0 - rnd()) / uMaj;
        if (!(t < iv.y)) break;
        vec3 x = o + d * t;
        mediumAt(x);
        L += tr * mEmit / uMaj;
        if (rnd() * uMaj >= mSigma) continue;
        vec3 alb = mAlb;
        setAov(alb, vec3(0.0), x);
        tr *= alb;
        for (int i = 0; i < uNumLights; i++) {
          vec3 wi, Li; float dist; bool sh;
          if (!lightSample(i, x, wi, dist, Li, sh)) continue;
          L += tr * Li * (sh ? visible(x, wi, dist) : 1.0) / (4.0 * PI);
        }
        float z = 1.0 - 2.0 * rnd(), r = sqrt(max(0.0, 1.0 - z * z)), ph = 2.0 * PI * rnd();
        o = x; d = vec3(r * cos(ph), r * sin(ph), z);
        sc = diffuseSeen = true;
        break;
      }
      if (sc) {
        if (++depth > uMaxDepth) break;
        if (depth > 3) { float q = min(0.95, max(tr.r, max(tr.g, tr.b))); if (rnd() >= q) break; tr /= q; }
        continue;
      }
    }
#endif
    if (!hit) { L += tr * envAt(d); break; }
    int j = hTri;
    float u = hU, v = hV, w0 = 1.0 - u - v;
    vec4 t0 = fetch(uTris, j * 9), t1 = fetch(uTris, j * 9 + 1), t2 = fetch(uTris, j * 9 + 2);
    vec4 n0 = fetch(uTris, j * 9 + 3), n1 = fetch(uTris, j * 9 + 4), n2 = fetch(uTris, j * 9 + 5);
    vec4 c0 = fetch(uTris, j * 9 + 6), c1 = fetch(uTris, j * 9 + 7), c2 = fetch(uTris, j * 9 + 8);
    vec3 p = o + d * hT, ng = normalize(cross(t1.xyz, t2.xyz)), ns = n0.xyz * w0 + n1.xyz * u + n2.xyz * v;
    vec3 n = dot(ns, ns) > 0.0 ? normalize(ns) : ng;
    if (dot(n, ng) < 0.0) n = -n;
    bool front = dot(d, ng) < 0.0;
    if (!front) { ng = -ng; n = -n; } // two-sided: normals face the incoming ray
    if (dot(n, d) > 0.0) n = ng;
    int mi = int(t0.w);
    vec4 m0 = fetch(uMats, mi * 6), m1 = fetch(uMats, mi * 6 + 1), m2 = fetch(uMats, mi * 6 + 2), m3 = fetch(uMats, mi * 6 + 3), m4 = fetch(uMats, mi * 6 + 4), m5 = fetch(uMats, mi * 6 + 5);
    vec3 albedo = m0.rgb;
    float rough = m1.x, metallic = m1.y, ior = m1.w;
    if (m0.w > 0.5) albedo *= c0.xyz * w0 + c1.xyz * u + c2.xyz * v;
    vec2 uv = vec2(n0.w, n1.w) * w0 + vec2(n2.w, c0.w) * u + vec2(c1.w, c2.w) * v;
    if (m4.y > 0.0) albedo *= img(ivec3(m4.xyz), uv);
    if (m5.y > 0.0) rough *= img(ivec3(m5.xyz), uv).r;
    if (m2.y < 1.0 && rnd() >= m2.y) { o = offsetP(p, d, ng); continue; } // cutout: pass straight through
    setAov(albedo, n, p);
    L += tr * m3.rgb;
    if (++depth > uMaxDepth) break;
    if (diffuseSeen) rough = max(rough, 0.5); // blur glossy lobes after a diffuse bounce (fireflies)
    vec3 wo = -d;
    float alpha = max(0.002, rough * rough), a2 = alpha * alpha, tw = m2.x * (1.0 - metallic);
    if (tw > 0.0 && rnd() < tw) {
      vec3 hm = rough > 0.01 ? ggx(n, a2) : n;
      float eta = front ? 1.0 / ior : ior, ci = abs(dot(wo, hm)), s2 = eta * eta * (1.0 - ci * ci);
      float ct = s2 < 1.0 ? sqrt(1.0 - s2) : 0.0;
      float rs_ = (eta * ci - ct) / (eta * ci + ct), rp = (ci - eta * ct) / (ci + eta * ct);
      float F = s2 >= 1.0 ? 1.0 : (rs_ * rs_ + rp * rp) / 2.0;
      if (rnd() < F) d = normalize(2.0 * ci * hm - wo);
      else { d = normalize(-wo * eta + hm * (eta * ci - ct)); tr *= albedo; }
      o = offsetP(p, d, ng);
    } else {
      float f0 = (ior - 1.0) / (ior + 1.0);
      vec3 F0 = mix(vec3(f0 * f0 * m1.z), albedo, metallic);
      float nv = max(1e-4, dot(n, wo));
      vec3 Fv = schlick(F0, nv), kd = (1.0 - metallic) * (1.0 - Fv) * albedo;
      vec3 po = offsetP(p, ng, ng);
      for (int i = 0; i < uNumLights; i++) {
        vec3 wi, Li; float dist; bool sh;
        if (!lightSample(i, p, wi, dist, Li, sh)) continue;
        float nl = dot(n, wi);
        if (nl <= 0.0 || dot(wi, ng) <= 0.0) continue;
        float vis = sh ? visible(po, wi, dist) : 1.0;
        if (vis <= 0.0) continue;
        vec3 hv = normalize(wi + wo);
        float nh = max(0.0, dot(n, hv)), dn = nh * nh * (a2 - 1.0) + 1.0;
        float spec = a2 / (PI * dn * dn) * G1(nv, a2) * G1(nl, a2) / (4.0 * nv * nl);
        L += tr * (kd / PI + spec * schlick(F0, dot(wo, hv))) * Li * nl * vis;
      }
      float ws = lum(Fv), wd = lum(kd);
      if (ws + wd <= 0.0) break;
      float ps = wd > 0.0 ? min(0.9, max(0.25, ws / (ws + wd))) : 1.0;
      if (rnd() < ps) {
        vec3 hm = ggx(n, a2);
        float vh = dot(wo, hm);
        if (vh <= 0.0) break;
        d = normalize(2.0 * vh * hm - wo);
        float nl = dot(n, d), nh = dot(n, hm);
        if (nl <= 0.0 || nh <= 0.0) break;
        tr *= schlick(F0, vh) * (G1(nv, a2) * G1(nl, a2) * vh / (nv * nh * ps));
      } else {
        float r1 = rnd() * 2.0 * PI, r2 = rnd(), r = sqrt(r2);
        d = normalize(toWorld(n, r * cos(r1), r * sin(r1), sqrt(1.0 - r2)));
        tr *= kd / (1.0 - ps);
        diffuseSeen = true;
      }
      o = offsetP(p, d, ng);
    }
    if (depth > 3) { float q = min(0.95, max(tr.r, max(tr.g, tr.b))); if (rnd() >= q) break; tr /= q; }
  }
  return L;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy); // row 0 = top image row, so readPixels returns the image top row first
  rs = pcg(uint(px.x) + pcg(uint(px.y) + pcg(uint(uFrame) + pcg(uSeed))));
  float cx = ((float(px.x) + rnd()) / float(uRes.x) * 2.0 - 1.0) * uTan.x, cy = (1.0 - (float(px.y) + rnd()) / float(uRes.y) * 2.0) * uTan.y;
  vec3 d = normalize(uCamX * cx + uCamY * cy - uCamZ), o = uCamPos;
  if (uLens > 0.0) {
    float f = uFocus * length(vec3(cx, cy, 1.0)), r = uLens * sqrt(rnd()), a = 2.0 * PI * rnd();
    o = uCamPos + uCamX * (r * cos(a)) + uCamY * (r * sin(a));
    d = normalize(uCamPos + d * f - o);
  }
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

/** One context and its compiled programs (by volume count) are kept between jobs: compiling takes seconds on D3D. */
type Ctx = { gl: WebGL2RenderingContext; progs: Map<number, WebGLProgram>; busy: boolean };
let shared: Ctx | null = null;

function newCtx(): Ctx {
  const gl = document.createElement('canvas').getContext('webgl2', { antialias: false, depth: false, alpha: false });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw new Error('WebGL2 with float render targets is not available');
  gl.bindVertexArray(gl.createVertexArray()); // attribute-less full-screen triangle
  return { gl, progs: new Map(), busy: true };
}

/** Compiles without blocking the page where KHR_parallel_shader_compile exists. */
async function program(c: Ctx, nv: number): Promise<WebGLProgram> {
  const gl = c.gl, have = c.progs.get(nv);
  if (have) return have;
  const prog = gl.createProgram()!, shaders = [[gl.VERTEX_SHADER, VERTEX_SHADER], [gl.FRAGMENT_SHADER, fragmentShader(nv)]] as const;
  const sh = shaders.map(([type, src]) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(prog, s);
    return s;
  });
  gl.linkProgram(prog);
  const ext = gl.getExtension('KHR_parallel_shader_compile');
  while (ext && !gl.getProgramParameter(prog, ext.COMPLETION_STATUS_KHR)) await new Promise((r) => setTimeout(r, 30));
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('GPU shader: ' + (sh.map((s) => gl.getShaderInfoLog(s)).join(' ').trim() || gl.getProgramInfoLog(prog)));
  c.progs.set(nv, prog);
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
    const rs = req.scene, textures = await loadTextures(rs);
    if (this.stopped) return;
    const t0 = performance.now(), { width: w, height: h } = rs;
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
    const pk = packScene(rs, new BVH(rs.pos), textures);
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    for (const a of [pk.nodes, pk.tris, pk.images]) if (a.length / 4 / TEX_W > maxTex) throw new Error('Scene too large for the GPU engine; use CPU');

    const prog = await program(ctx, vols.length);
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
    dataTex('uNodes', pk.nodes), dataTex('uTris', pk.tris), dataTex('uMats', pk.mats), dataTex('uLights', pk.lights), dataTex('uImg', pk.images);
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

    const c = rs.camera, e = rs.env;
    let m = 1;
    for (let i = 0; i < rs.pos.length; i++) m = Math.max(m, Math.abs(rs.pos[i]));
    gl.uniform1i(U('uNumTris'), pk.numTris);
    gl.uniform1i(U('uNumLights'), pk.numLights);
    gl.uniform1i(U('uMaxDepth'), req.maxDepth);
    gl.uniform1ui(U('uSeed'), req.seed ?? 0);
    gl.uniform2i(U('uRes'), w, h);
    gl.uniform1f(U('uEps'), 1e-4 * m);
    gl.uniform3fv(U('uCamPos'), c.pos), gl.uniform3fv(U('uCamX'), c.x), gl.uniform3fv(U('uCamY'), c.y), gl.uniform3fv(U('uCamZ'), c.z);
    gl.uniform2f(U('uTan'), c.tanX, c.tanY);
    gl.uniform1f(U('uLens'), c.lens ?? 0);
    gl.uniform1f(U('uFocus'), c.focus ?? 1);
    gl.uniform3fv(U('uEnvColor'), e.color);
    gl.uniformMatrix3fv(U('uEnvRot'), true, e.rot);
    gl.uniform3i(U('uEnvMap'), pk.env[0], pk.env[1], pk.env[2]);
    gl.viewport(0, 0, w, h);

    let cur = 0, passes = 0, batch = 1, shown = 0, last = t0, submitted = t0;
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
        const frame = read(), p: RenderProgress = { pixels: develop(frame, 'beauty', { exposure: req.exposure }), width: w, height: h, samples: passes, ms: now - t0, done, frame };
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
