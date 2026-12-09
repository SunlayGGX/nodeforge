// Rigid bodies with XPBD (Müller et al. 2020, "Detailed Rigid Body Simulation with Extended Position Based Dynamics").
// Shapes: hull vertices for contacts + convex planes (piece faces when convex, else a 26-DOP) for point-in-shape tests.

export type PieceDesc = {
  /** Rest world positions of the piece's points (flat xyz). */
  P: number[];
  /** Faces as point indices into P. */
  faces: number[][];
  density: number; bounce: number; friction: number; active: boolean;
  v: number[]; w: number[];
};

const DOP: number[][] = [];
for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) if (i || j || k) { const l = Math.hypot(i, j, k); DOP.push([i / l, j / l, k / l]); }

/** Mass properties and collision shape of one piece (local frame = world axes, origin at the center of mass). */
export function pieceShape(d: PieceDesc) {
  const P = d.P, n = P.length / 3;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], avg = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) (lo[c] = Math.min(lo[c], P[i * 3 + c])), (hi[c] = Math.max(hi[c], P[i * 3 + c])), (avg[c] += P[i * 3 + c] / n);
  const ext = [0, 1, 2].map((c) => Math.max(hi[c] - lo[c], 1e-4)), size = Math.hypot(ext[0], ext[1], ext[2]);
  // closed (every edge used twice) meshes get divergence-theorem volume and centroid
  const edges = new Map<number, number>();
  for (const f of d.faces) for (let k = 0; k < f.length; k++) { const a = f[k], b = f[(k + 1) % f.length], key = Math.min(a, b) * n + Math.max(a, b); edges.set(key, (edges.get(key) ?? 0) + 1); }
  const closed = d.faces.length > 0 && [...edges.values()].every((c) => c === 2);
  let vol = 0;
  const com = [0, 0, 0];
  if (closed)
    for (const f of d.faces)
      for (let k = 1; k < f.length - 1; k++) {
        const a = f[0] * 3, b = f[k] * 3, c = f[k + 1] * 3;
        const v6 = P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) + P[a + 1] * (P[b + 2] * P[c] - P[b] * P[c + 2]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
        vol += v6 / 6;
        for (let t = 0; t < 3; t++) com[t] += (v6 / 6) * (P[a + t] + P[b + t] + P[c + t]) / 4;
      }
  if (closed && vol > 1e-3 * ext[0] * ext[1] * ext[2]) for (let t = 0; t < 3; t++) com[t] /= vol;
  else (vol = ext[0] * ext[1] * ext[2]), com.splice(0, 3, ...avg);
  // contact points: the piece's points plus samples along its edges, so overlapping faces and crossing edges find contacts
  const step = Math.min(...ext.filter((e) => e > 1e-3), size) / 3, samples: number[] = [];
  for (const key of edges.keys()) {
    const a = Math.floor(key / n) * 3, b = (key % n) * 3, k = Math.min(8, Math.floor(Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]) / step));
    for (let j = 1; j <= k; j++) for (let c = 0; c < 3; c++) samples.push(P[a + c] + ((P[b + c] - P[a + c]) * j) / (k + 1));
  }
  const nv = n + samples.length / 3, verts = new Float64Array(nv * 3);
  for (let i = 0; i < nv; i++) for (let c = 0; c < 3; c++) verts[i * 3 + c] = (i < n ? P[i * 3 + c] : samples[(i - n) * 3 + c]) - com[c];
  // convex closed pieces collide with their own face planes, anything else with a 26-DOP around its points
  let planes: number[] = [];
  if (closed) {
    for (const f of d.faces) {
      let nx = 0, ny = 0, nz = 0;
      for (let k = 0; k < f.length; k++) {
        const a = f[k] * 3, b = f[(k + 1) % f.length] * 3;
        nx += (verts[a + 1] - verts[b + 1]) * (verts[a + 2] + verts[b + 2]);
        ny += (verts[a + 2] - verts[b + 2]) * (verts[a] + verts[b]);
        nz += (verts[a] - verts[b]) * (verts[a + 1] + verts[b + 1]);
      }
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-12) continue;
      nx /= l, ny /= l, nz /= l;
      const dd = nx * verts[f[0] * 3] + ny * verts[f[0] * 3 + 1] + nz * verts[f[0] * 3 + 2];
      let dup = false;
      for (let p = 0; p < planes.length && !dup; p += 4) dup = planes[p] * nx + planes[p + 1] * ny + planes[p + 2] * nz > 0.9999 && Math.abs(planes[p + 3] - dd) < 1e-5 * size;
      if (!dup) planes.push(nx, ny, nz, dd);
    }
    for (let p = 0; p < planes.length; p += 4)
      for (let i = 0; i < n; i++) if (planes[p] * verts[i * 3] + planes[p + 1] * verts[i * 3 + 1] + planes[p + 2] * verts[i * 3 + 2] - planes[p + 3] > 1e-4 * size) planes = [];
  }
  if (!planes.length)
    for (const [a, b, c] of DOP) {
      let m = -Infinity;
      for (let i = 0; i < n; i++) m = Math.max(m, a * verts[i * 3] + b * verts[i * 3 + 1] + c * verts[i * 3 + 2]);
      planes.push(a, b, c, m);
    }
  let rad = 0;
  for (let i = 0; i < n; i++) rad = Math.max(rad, Math.hypot(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]));
  const mass = Math.max(1e-6, d.density * vol);
  // shortcut: inertia of the bounding box, not of the actual shape
  const I = [mass * (ext[1] ** 2 + ext[2] ** 2) / 12, mass * (ext[0] ** 2 + ext[2] ** 2) / 12, mass * (ext[0] ** 2 + ext[1] ** 2) / 12];
  return { com, mass, I, verts, planes, rad };
}

export type RbdStep = {
  substeps: number; gravity: number[]; ground: boolean; groundY: number;
  lindamp: number; angdamp: number; sleep: boolean;
};

export class RbdSim {
  readonly nb: number;
  x: Float64Array; q: Float64Array; v: Float64Array; w: Float64Array;
  private xp: Float64Array; private qp: Float64Array;
  private im: Float64Array; private iI: Float64Array;
  private bounce: Float64Array; private fric: Float64Array;
  dynamic: Uint8Array;
  asleep: Uint8Array;
  private still: Int32Array;
  private vOff: Int32Array; private verts: Float64Array;
  private pOff: Int32Array; private planes: Float64Array;
  private rad: Float64Array;
  /** Body origin offset: rest world position = x + R * local, local = rest - com. */
  com: Float64Array;
  // contact buffers (grown on demand)
  private cap = 0; private nc = 0;
  private cI!: Int32Array; private cF!: Float64Array;

  constructor(pieces: PieceDesc[]) {
    const nb = (this.nb = pieces.length);
    const shapes = pieces.map(pieceShape);
    const f = (k: number) => new Float64Array(nb * k);
    this.x = f(3), this.q = f(4), this.v = f(3), this.w = f(3), this.xp = f(3), this.qp = f(4), this.im = f(1), this.iI = f(3);
    this.bounce = f(1), this.fric = f(1), this.rad = f(1), this.com = f(3);
    this.dynamic = new Uint8Array(nb), this.asleep = new Uint8Array(nb), this.still = new Int32Array(nb);
    this.vOff = new Int32Array(nb + 1), this.pOff = new Int32Array(nb + 1);
    shapes.forEach((s, b) => ((this.vOff[b + 1] = this.vOff[b] + s.verts.length / 3), (this.pOff[b + 1] = this.pOff[b] + s.planes.length / 4)));
    this.verts = new Float64Array(this.vOff[nb] * 3), this.planes = new Float64Array(this.pOff[nb] * 4);
    shapes.forEach((s, b) => {
      const d = pieces[b];
      this.verts.set(s.verts, this.vOff[b] * 3), this.planes.set(s.planes, this.pOff[b] * 4);
      for (let c = 0; c < 3; c++) (this.x[b * 3 + c] = this.com[b * 3 + c] = s.com[c]), (this.v[b * 3 + c] = d.v[c]), (this.w[b * 3 + c] = d.w[c]);
      this.q[b * 4 + 3] = 1;
      this.dynamic[b] = d.active ? 1 : 0;
      this.im[b] = d.active ? 1 / s.mass : 0;
      for (let c = 0; c < 3; c++) this.iI[b * 3 + c] = d.active ? 1 / s.I[c] : 0;
      this.bounce[b] = d.bounce, this.fric[b] = d.friction, this.rad[b] = s.rad;
    });
    this.grow(256);
  }

  private grow(cap: number) {
    const I = new Int32Array(cap * 2), F = new Float64Array(cap * 13);
    if (this.cI) I.set(this.cI), F.set(this.cF);
    this.cI = I, this.cF = F, this.cap = cap;
  }

  private moving(b: number) {
    return b >= 0 && this.dynamic[b] && !this.asleep[b];
  }

  /** Advances one frame of length dt. */
  step(dt: number, o: RbdStep) {
    const sub = Math.max(1, Math.round(o.substeps)), h = dt / sub;
    for (let s = 0; s < sub; s++) {
      this.integrate(h, o);
      this.detect(o);
      this.solvePositions();
      this.updateVelocities(h);
      this.solveVelocities(h, Math.hypot(o.gravity[0], o.gravity[1], o.gravity[2]));
    }
    if (!o.sleep) return;
    const fps = 1 / dt;
    for (let b = 0; b < this.nb; b++) {
      if (!this.moving(b)) continue;
      const sv = this.v[b * 3] ** 2 + this.v[b * 3 + 1] ** 2 + this.v[b * 3 + 2] ** 2, sw = this.w[b * 3] ** 2 + this.w[b * 3 + 1] ** 2 + this.w[b * 3 + 2] ** 2;
      this.still[b] = sv < 0.05 ** 2 && sw < 0.05 ** 2 ? this.still[b] + 1 : 0;
      if (this.still[b] > fps / 2) (this.asleep[b] = 1), this.v.fill(0, b * 3, b * 3 + 3), this.w.fill(0, b * 3, b * 3 + 3);
    }
  }

  private integrate(h: number, o: RbdStep) {
    const { x, q, v, w } = this, ld = Math.max(0, 1 - o.lindamp * h), ad = Math.max(0, 1 - o.angdamp * h);
    this.xp.set(x), this.qp.set(q);
    for (let b = 0; b < this.nb; b++) {
      if (!this.moving(b)) continue;
      const j = b * 3, k = b * 4;
      for (let c = 0; c < 3; c++) (v[j + c] = (v[j + c] + o.gravity[c] * h) * ld), (x[j + c] += v[j + c] * h), (w[j + c] *= ad);
      spin(q, k, w[j] * h, w[j + 1] * h, w[j + 2] * h);
    }
  }

  /** Vertices below the ground and vertices inside other bodies' planes become contacts. */
  private detect(o: RbdStep) {
    this.nc = 0;
    const { x, q, verts, vOff } = this;
    for (let a = 0; a < this.nb; a++) {
      if (!o.ground || !this.moving(a)) continue;
      for (let i = vOff[a]; i < vOff[a + 1]; i++) {
        rot(q, a * 4, verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2], T0);
        const py = x[a * 3 + 1] + T0[1];
        if (py < o.groundY) this.add(a, -1, i, x[a * 3] + T0[0], o.groundY, x[a * 3 + 2] + T0[2], 0, 1, 0);
      }
    }
    for (let a = 0; a < this.nb; a++)
      for (let b = a + 1; b < this.nb; b++) {
        if (!this.moving(a) && !this.moving(b)) continue;
        const dx = x[a * 3] - x[b * 3], dy = x[a * 3 + 1] - x[b * 3 + 1], dz = x[a * 3 + 2] - x[b * 3 + 2], r = this.rad[a] + this.rad[b];
        if (dx * dx + dy * dy + dz * dz > r * r) continue;
        this.inside(a, b), this.inside(b, a);
      }
  }

  /** Contacts for vertices of body A inside body B; the face normal is picked from the previous substep's configuration. */
  private inside(A: number, B: number) {
    const { x, q, xp, qp, verts, planes, vOff, pOff } = this, rb2 = this.rad[B] ** 2;
    for (let i = vOff[A]; i < vOff[A + 1]; i++) {
      const lx = verts[i * 3], ly = verts[i * 3 + 1], lz = verts[i * 3 + 2];
      rot(q, A * 4, lx, ly, lz, T0);
      rotInv(q, B * 4, x[A * 3] + T0[0] - x[B * 3], x[A * 3 + 1] + T0[1] - x[B * 3 + 1], x[A * 3 + 2] + T0[2] - x[B * 3 + 2], T1);
      if (T1[0] ** 2 + T1[1] ** 2 + T1[2] ** 2 > rb2) continue;
      let out = false;
      for (let p = pOff[B]; p < pOff[B + 1] && !out; p++) out = planes[p * 4] * T1[0] + planes[p * 4 + 1] * T1[1] + planes[p * 4 + 2] * T1[2] > planes[p * 4 + 3];
      if (out) continue;
      rot(qp, A * 4, lx, ly, lz, T0);
      rotInv(qp, B * 4, xp[A * 3] + T0[0] - xp[B * 3], xp[A * 3 + 1] + T0[1] - xp[B * 3 + 1], xp[A * 3 + 2] + T0[2] - xp[B * 3 + 2], T2);
      let best = pOff[B], bs = -Infinity;
      for (let p = pOff[B]; p < pOff[B + 1]; p++) {
        const s = planes[p * 4] * T2[0] + planes[p * 4 + 1] * T2[1] + planes[p * 4 + 2] * T2[2] - planes[p * 4 + 3];
        if (s > bs) (bs = s), (best = p);
      }
      const nx = planes[best * 4], ny = planes[best * 4 + 1], nz = planes[best * 4 + 2];
      const depth = planes[best * 4 + 3] - (nx * T1[0] + ny * T1[1] + nz * T1[2]);
      rot(q, B * 4, nx, ny, nz, T0);
      if (this.asleep[B] && this.moving(A) && this.v[A * 3] ** 2 + this.v[A * 3 + 1] ** 2 + this.v[A * 3 + 2] ** 2 > 0.25) (this.asleep[B] = 0), (this.still[B] = 0);
      this.add(A, B, i, T1[0] + nx * depth, T1[1] + ny * depth, T1[2] + nz * depth, T0[0], T0[1], T0[2]);
    }
  }

  /** Contact layout: I = [A, B]; F = [vertex local (3), point on B (B local or world for ground) (3), normal (3), lambdaN, vnPre, bounce, friction]. */
  private add(A: number, B: number, vi: number, bx: number, by: number, bz: number, nx: number, ny: number, nz: number) {
    if (this.nc >= this.cap) this.grow(this.cap * 2);
    const c = this.nc++, F = this.cF, o = c * 13;
    this.cI[c * 2] = A, this.cI[c * 2 + 1] = B;
    F[o] = this.verts[vi * 3], F[o + 1] = this.verts[vi * 3 + 1], F[o + 2] = this.verts[vi * 3 + 2];
    F[o + 3] = bx, F[o + 4] = by, F[o + 5] = bz, F[o + 6] = nx, F[o + 7] = ny, F[o + 8] = nz, F[o + 9] = 0;
    this.pointVel(A, B, o);
    F[o + 10] = nx * (V0[0] - V1[0]) + ny * (V0[1] - V1[1]) + nz * (V0[2] - V1[2]);
    F[o + 11] = B >= 0 ? (this.bounce[A] + this.bounce[B]) / 2 : this.bounce[A];
    F[o + 12] = B >= 0 ? (this.fric[A] + this.fric[B]) / 2 : this.fric[A];
  }

  /** World contact offsets (RA, RB) and points (PA, PB) for contact at F offset o, from current or previous poses. */
  private points(A: number, B: number, o: number, prev = false) {
    const F = this.cF, x = prev ? this.xp : this.x, q = prev ? this.qp : this.q;
    rot(q, A * 4, F[o], F[o + 1], F[o + 2], RA);
    for (let c = 0; c < 3; c++) PA[c] = x[A * 3 + c] + RA[c];
    if (B < 0) {
      RB[0] = RB[1] = RB[2] = 0, PB[0] = F[o + 3], PB[1] = F[o + 4], PB[2] = F[o + 5];
      return;
    }
    rot(q, B * 4, F[o + 3], F[o + 4], F[o + 5], RB);
    for (let c = 0; c < 3; c++) PB[c] = x[B * 3 + c] + RB[c];
  }

  /** Velocities of both contact points into V0 / V1. */
  private pointVel(A: number, B: number, o: number) {
    this.points(A, B, o);
    this.velAt(A, RA, V0), this.velAt(B, RB, V1);
  }
  private velAt(b: number, R: Float64Array, V: Float64Array) {
    const { v, w } = this, j = b * 3;
    if (b < 0 || !this.moving(b)) return void (V[0] = V[1] = V[2] = 0);
    V[0] = v[j] + w[j + 1] * R[2] - w[j + 2] * R[1];
    V[1] = v[j + 1] + w[j + 2] * R[0] - w[j] * R[2];
    V[2] = v[j + 2] + w[j] * R[1] - w[j + 1] * R[0];
  }

  /** Generalized inverse mass of body b at offset r along unit direction (nx,ny,nz). */
  private gen(b: number, r: Float64Array, nx: number, ny: number, nz: number) {
    if (b < 0 || !this.moving(b)) return 0;
    rotInv(this.q, b * 4, r[1] * nz - r[2] * ny, r[2] * nx - r[0] * nz, r[0] * ny - r[1] * nx, T2);
    const I = this.iI, j = b * 3;
    return this.im[b] + I[j] * T2[0] ** 2 + I[j + 1] * T2[1] ** 2 + I[j + 2] * T2[2] ** 2;
  }

  /** Applies positional impulse ±(px,py,pz) at offset r. */
  private applyPos(b: number, r: Float64Array, px: number, py: number, pz: number) {
    if (b < 0 || !this.moving(b)) return;
    const j = b * 3, m = this.im[b];
    this.x[j] += px * m, this.x[j + 1] += py * m, this.x[j + 2] += pz * m;
    this.invInertia(b, r[1] * pz - r[2] * py, r[2] * px - r[0] * pz, r[0] * py - r[1] * px);
    spin(this.q, b * 4, T2[0], T2[1], T2[2]);
  }

  private applyVel(b: number, r: Float64Array, px: number, py: number, pz: number) {
    if (b < 0 || !this.moving(b)) return;
    const j = b * 3, m = this.im[b];
    this.v[j] += px * m, this.v[j + 1] += py * m, this.v[j + 2] += pz * m;
    this.invInertia(b, r[1] * pz - r[2] * py, r[2] * px - r[0] * pz, r[0] * py - r[1] * px);
    this.w[j] += T2[0], this.w[j + 1] += T2[1], this.w[j + 2] += T2[2];
  }

  /** World-space I^-1 * (x,y,z) into T2. */
  private invInertia(b: number, x: number, y: number, z: number) {
    rotInv(this.q, b * 4, x, y, z, T2);
    const I = this.iI, j = b * 3;
    rot(this.q, b * 4, T2[0] * I[j], T2[1] * I[j + 1], T2[2] * I[j + 2], T2);
  }

  private solvePositions() {
    const F = this.cF;
    for (let c = 0; c < this.nc; c++) {
      const A = this.cI[c * 2], B = this.cI[c * 2 + 1], o = c * 13, nx = F[o + 6], ny = F[o + 7], nz = F[o + 8];
      this.points(A, B, o);
      const d = (PB[0] - PA[0]) * nx + (PB[1] - PA[1]) * ny + (PB[2] - PA[2]) * nz;
      if (d <= 0) continue;
      const wsum = this.gen(A, RA, nx, ny, nz) + this.gen(B, RB, nx, ny, nz);
      if (wsum <= 0) continue;
      const dl = d / wsum;
      F[o + 9] += dl;
      this.applyPos(A, RA, nx * dl, ny * dl, nz * dl);
      this.applyPos(B, RB, -nx * dl, -ny * dl, -nz * dl);
      // static friction: undo tangential slip of the contact points while it stays inside the friction cone
      this.points(A, B, o);
      const ax = PA[0], ay = PA[1], az = PA[2], bx = PB[0], by = PB[1], bz = PB[2];
      this.points(A, B, o, true);
      const ex = ax - PA[0] - (bx - PB[0]), ey = ay - PA[1] - (by - PB[1]), ez = az - PA[2] - (bz - PB[2]), en = ex * nx + ey * ny + ez * nz;
      const tx = ex - en * nx, ty = ey - en * ny, tz = ez - en * nz, tl = Math.hypot(tx, ty, tz);
      if (tl < 1e-9) continue;
      this.points(A, B, o);
      const wt = this.gen(A, RA, tx / tl, ty / tl, tz / tl) + this.gen(B, RB, tx / tl, ty / tl, tz / tl);
      if (wt <= 0 || tl / wt >= F[o + 12] * F[o + 9]) continue;
      this.applyPos(A, RA, -tx / wt, -ty / wt, -tz / wt);
      this.applyPos(B, RB, tx / wt, ty / wt, tz / wt);
    }
  }

  private updateVelocities(h: number) {
    const { x, xp, q, qp, v, w } = this;
    for (let b = 0; b < this.nb; b++) {
      if (!this.moving(b)) continue;
      const j = b * 3, k = b * 4;
      for (let c = 0; c < 3; c++) v[j + c] = (x[j + c] - xp[j + c]) / h;
      // dq = q * conj(qp)
      const ax = q[k], ay = q[k + 1], az = q[k + 2], aw = q[k + 3], bx = -qp[k], by = -qp[k + 1], bz = -qp[k + 2], bw = qp[k + 3];
      const dx = aw * bx + ax * bw + ay * bz - az * by, dy = aw * by - ax * bz + ay * bw + az * bx, dz = aw * bz + ax * by - ay * bx + az * bw, dw = aw * bw - ax * bx - ay * by - az * bz;
      const s = (dw < 0 ? -2 : 2) / h;
      w[j] = dx * s, w[j + 1] = dy * s, w[j + 2] = dz * s;
    }
  }

  private solveVelocities(h: number, g: number) {
    const F = this.cF;
    for (let c = 0; c < this.nc; c++) {
      const o = c * 13;
      if (F[o + 9] <= 0) continue;
      const A = this.cI[c * 2], B = this.cI[c * 2 + 1], nx = F[o + 6], ny = F[o + 7], nz = F[o + 8];
      this.pointVel(A, B, o);
      const rx = V0[0] - V1[0], ry = V0[1] - V1[1], rz = V0[2] - V1[2], vn = rx * nx + ry * ny + rz * nz;
      const tx = rx - vn * nx, ty = ry - vn * ny, tz = rz - vn * nz, vt = Math.hypot(tx, ty, tz);
      let dx = 0, dy = 0, dz = 0;
      if (vt > 1e-9) {
        const f = Math.min((F[o + 12] * F[o + 9]) / h, vt) / vt;
        dx -= tx * f, dy -= ty * f, dz -= tz * f;
      }
      const e = Math.abs(vn) <= 2 * g * h ? 0 : F[o + 11], dn = -vn + Math.max(-e * F[o + 10], 0);
      dx += nx * dn, dy += ny * dn, dz += nz * dn;
      const dl = Math.hypot(dx, dy, dz);
      if (dl < 1e-12) continue;
      const wsum = this.gen(A, RA, dx / dl, dy / dl, dz / dl) + this.gen(B, RB, dx / dl, dy / dl, dz / dl);
      if (wsum <= 0) continue;
      this.applyVel(A, RA, dx / wsum, dy / wsum, dz / wsum);
      this.applyVel(B, RB, -dx / wsum, -dy / wsum, -dz / wsum);
    }
  }
}

const T0 = new Float64Array(3), T1 = new Float64Array(3), T2 = new Float64Array(3);
const RA = new Float64Array(3), RB = new Float64Array(3), PA = new Float64Array(3), PB = new Float64Array(3), V0 = new Float64Array(3), V1 = new Float64Array(3);

/** out = q * v (q stored xyzw at q[k]). `out` may alias nothing read after the first line. */
export function rot(q: Float64Array, k: number, vx: number, vy: number, vz: number, out: Float64Array) {
  const qx = q[k], qy = q[k + 1], qz = q[k + 2], qw = q[k + 3];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + qy * tz - qz * ty;
  out[1] = vy + qw * ty + qz * tx - qx * tz;
  out[2] = vz + qw * tz + qx * ty - qy * tx;
}
function rotInv(q: Float64Array, k: number, vx: number, vy: number, vz: number, out: Float64Array) {
  const qx = -q[k], qy = -q[k + 1], qz = -q[k + 2], qw = q[k + 3];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + qy * tz - qz * ty;
  out[1] = vy + qw * ty + qz * tx - qx * tz;
  out[2] = vz + qw * tz + qx * ty - qy * tx;
}
/** q += 0.5 * [a, 0] * q, normalized (small rotation by vector a). */
function spin(q: Float64Array, k: number, ax: number, ay: number, az: number) {
  const qx = q[k], qy = q[k + 1], qz = q[k + 2], qw = q[k + 3];
  const x = qx + 0.5 * (ax * qw + ay * qz - az * qy), y = qy + 0.5 * (-ax * qz + ay * qw + az * qx);
  const z = qz + 0.5 * (ax * qy - ay * qx + az * qw), w = qw + 0.5 * (-ax * qx - ay * qy - az * qz), l = Math.hypot(x, y, z, w);
  q[k] = x / l, q[k + 1] = y / l, q[k + 2] = z / l, q[k + 3] = w / l;
}
