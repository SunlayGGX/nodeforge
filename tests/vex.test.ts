import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry } from '../src/core/geometry.ts';
import { runSnippet } from '../src/core/expr.ts';
import { runVex } from '../src/vex/run.ts';
import { parse } from '../src/vex/parse.ts';
import { highlightVex } from '../src/vex/highlight.ts';

const line = (n: number) => { const g = new Geometry(); for (let i = 0; i < n; i++) g.addPoint(i, 0, 0); return g; };
const quad = () => { const g = new Geometry(); for (const [x, z] of [[0, 0], [1, 0], [1, 1], [0, 1]]) g.addPoint(x, 0, z); g.addPrim([0, 1, 2, 3]); return g; };
/** Runs a detail snippet and returns the detail dict. */
const det = (code: string, g = line(1), opts = {}) => { runVex(g, 'detail', code, 'stmt', 1, 0, opts); return g.detail as Record<string, any>; };
const close = (a: number[], b: number[], eps = 1e-6) => assert.ok(a.length === b.length && a.every((x, k) => Math.abs(x - b[k]) < eps), `${a} != ${b}`);

test('parse: precedence, statements, functions, line numbers', () => {
  const p = parse('float f(float a; vector b) { return a + b.x * 2; }\nint i = 1 + 2 * 3;');
  assert.equal(p[0].k, 'func');
  assert.deepEqual(p[0].params.map((x: any) => x.t), ['float', 'vector']);
  assert.equal(p[1].vars[0].init.op, '+');
  assert.equal(p[1].vars[0].init.b.op, '*');
  assert.equal(p[1].l, 2);
  assert.throws(() => runVex(line(1), 'point', 'float a = 1;\n  b = 2;', 'stmt', 1, 0), /VEX 2:3: Undefined variable 'b'/);
  assert.throws(() => runVex(line(1), 'point', 'int x = 1\nx = 2;', 'stmt', 1, 0), /VEX 2:1: Expected ';'/);
  assert.throws(() => runVex(line(1), 'point', 'vector v = 1;\nfloat f = v;', 'stmt', 1, 0), /2:11: Cannot convert vector to float/);
  assert.throws(() => runVex(line(1), 'point', 'nosuch(1);', 'stmt', 1, 0), /1:1: Unknown function nosuch/);
  // the node error is what the wrangle shows: not JS-looking, so no fallback hides it
  assert.throws(() => runSnippet(line(1), 'point', '@P.y += ;', 'stmt', 1, 0), /VEX 1:9/);
});

test('semantics: int/float, vectors, swizzles, compound ops, ternary', () => {
  const d = det(`
    int a = 7 / 2; float b = 7 / 2.0; int m = -7 % 3;
    vector v = {1, 2, 3};
    v *= 2; v.y += 1; v[2]--;
    vector w = v.zyx + 1;          // float -> vector promotion
    vector2 u = v.xz; vector4 q = set(1, 2, 3, 4);
    f@a = a; f@b = b; f@m = m; v@v = v; v@w = w; u@u = u; p@q = q.wzyx;
    f@t = a > 3 ? 1.5 : 0; i@l = (a > 3 && b < 3) || 0; s@s = "n" + itoa(a);
    v@neg = -v; v@cw = v * {0, 1, 0} / 2; f@d = dot(v, {1, 0, 0}); v@c = cross({1,0,0}, {0,1,0});
  `);
  assert.equal(d.a, 3);
  assert.equal(d.b, 3.5);
  assert.equal(d.m, -1);
  assert.deepEqual(d.v, [2, 5, 5]);
  assert.deepEqual(d.w, [6, 6, 3]);
  assert.deepEqual(d.u, [2, 5]);
  assert.deepEqual(d.q, [4, 3, 2, 1]);
  assert.equal(d.t, 0);
  assert.equal(d.l, 0);
  assert.equal(d.s, 'n3');
  assert.deepEqual(d.neg, [-2, -5, -5]);
  assert.deepEqual(d.cw, [0, 2.5, 0]);
  assert.equal(d.d, 2);
  assert.deepEqual(d.c, [0, 0, 1]);
});

test('values never alias: assignment copies vectors and arrays', () => {
  const d = det('vector a = {1,2,3}; vector b = a; b.x = 9; float arr[] = {1,2}; float c[] = arr; push(c, 3); v@a = a; f[]@arr = arr; f[]@c = c;');
  assert.deepEqual(d.a, [1, 2, 3]);
  assert.deepEqual(d.arr, [1, 2]);
  assert.deepEqual(d.c, [1, 2, 3]);
});

test('control flow, user functions (both forms, by-reference vectors), foreach, arrays', () => {
  const d = det(`
    function float sq(float x) { return x * x; }
    void bump(vector p; float amt) { p.y += amt; }
    vector scaled(vector p, float s) { return p * s; }
    int fib(int n) { int a = 0, b = 1; for (int i = 0; i < n; i++) { int t = a + b; a = b; b = t; } return a; }
    float total = 0;
    float vals[] = {3, 1, 2};
    foreach (float x; vals) total += sq(x);
    int idxsum = 0;
    foreach (int i; float x; vals) { if (x < 2) continue; idxsum += i; }
    int n = 0; while (1) { n++; if (n >= 5) break; }
    int k = 0; do { k += 2; } while (k < 7);
    vector p = {0, 0, 0}; bump(p, 2.5);
    push(vals, 10); append(vals, 0.5); insert(vals, 0, -1); float last = pop(vals); removeindex(vals, 1);
    f@total = total; i@idxsum = idxsum; i@n = n; i@k = k; v@p = p; v@s = scaled({1, 2, 3}, 2); i@fib = fib(10);
    f[]@vals = vals; f@last = last; i@len = len(vals); i[]@order = argsort(vals); f[]@sorted = sort(vals); f@mx = max(vals); f@sm = sum(vals);
    i@found = find(vals, 2); f[]@rev = reverse(vals); vector vs[] = array({1,0,0}, {0,2,0}); v@vsum = sum(vs);
    string parts[] = split("a,b,c", ","); s@joined = join(parts, "-"); i@nparts = len(parts);
  `);
  assert.equal(d.total, 14);
  assert.equal(d.idxsum, 0 + 2);
  assert.equal(d.n, 5);
  assert.equal(d.k, 8);
  assert.deepEqual(d.p, [0, 2.5, 0]);
  assert.deepEqual(d.s, [2, 4, 6]);
  assert.equal(d.fib, 55);
  assert.deepEqual(d.vals, [-1, 1, 2, 10]);
  assert.equal(d.last, 0.5);
  assert.equal(d.len, 4);
  assert.deepEqual(d.order, [0, 1, 2, 3]);
  assert.deepEqual(d.sorted, [-1, 1, 2, 10]);
  assert.equal(d.mx, 10);
  assert.equal(d.sm, 12);
  assert.equal(d.found, 2);
  assert.deepEqual(d.rev, [10, 2, 1, -1]);
  assert.deepEqual(d.vsum, [1, 2, 0]);
  assert.equal(d.joined, 'a-b-c');
  assert.equal(d.nparts, 3);
});

test('matrices and quaternions', () => {
  const d = det(`
    matrix3 r = ident(); rotate(r, radians(90), {0, 0, 1});
    v@rx = {1, 0, 0} * r;
    matrix m = maketransform(XFORM_SRT, XFORM_XYZ, {1, 2, 3}, {0, 0, 90}, {2, 2, 2});
    v@mp = {1, 0, 0} * m;
    v@back = v@mp * invert(m);
    f@det = determinant(m);
    matrix t = transpose(m); f@t01 = t.xy; f@m10 = m.yx;
    matrix mm = m * invert(m); f@idd = mm.xx + mm.yy + mm.zz + mm.ww;
    vector4 q = quaternion(radians(90), {0, 1, 0});
    v@qr = qrotate(q, {1, 0, 0});
    vector4 q2 = qmultiply(q, q); v@q2r = qrotate(q2, {1, 0, 0});
    v@sl = qrotate(slerp({0,0,0,1}, q, 0.5), {1, 0, 0});
    v@dh = qrotate(dihedral({1,0,0}, {0,0,1}), {1, 0, 0});
    v@eq = qrotate(eulertoquaternion(radians({0, 90, 0}), XFORM_XYZ), {1, 0, 0});
    v@qc = {1, 0, 0} * qconvert(q);
    matrix3 look = lookat({0,0,0}, {0,0,-5}); v@lz = {0, 0, -1} * look;
  `);
  close(d.rx, [0, 1, 0]);
  close(d.mp, [1, 4, 3]); // scale 2 -> (2,0,0), rotate z 90 -> (0,2,0), translate -> (1,4,3)
  close(d.back, [1, 0, 0]);
  close([d.det], [8]);
  close([d.t01], [d.m10]);
  close([d.idd], [4]);
  close(d.qr, [0, 0, -1]);
  close(d.q2r, [-1, 0, 0]);
  close(d.sl, [Math.SQRT1_2, 0, -Math.SQRT1_2]);
  close(d.dh, [0, 0, 1]);
  close(d.eq, d.qr);
  close(d.qc, d.qr);
  close(d.lz, [0, 0, -1]);
});

test('bindings: typed prefixes, known names, specials, groups, inputs, creation', () => {
  const g = line(4);
  g.addAttrib('point', 'n4', 1, [], 'int');
  const other = line(4);
  other.addAttrib('point', 'mass', 1, [5]);
  runSnippet(g, 'point', `
    i@id = @ptnum * 10; f@pscale = 0.5; @Cd = {1, 0, 0}; p@orient = {0, 0, 0, 1}; u@uv2 = set(@ptnum, 1); s@name = sprintf("pt%02d", @ptnum);
    v@up; @n4 = 2.7; i@group_even = @ptnum % 2 == 0; f@m = @opinput1_mass; i@np = @numpt; f@fr = @Frame;
  `, 'stmt', 12, 0.5, { inputs: [g, other] });
  assert.deepEqual(g.points.id.data, [0, 10, 20, 30]);
  assert.equal(g.points.id.type, 'int');
  assert.equal(g.points.Cd.size, 3);
  assert.equal(g.points.orient.size, 4);
  assert.deepEqual(g.points.uv2.data.slice(0, 4), [0, 1, 1, 1]);
  assert.equal(g.points.name.data[3], 'pt03');
  assert.equal(g.points.up.size, 3);
  assert.deepEqual(g.points.n4.data, [2, 2, 2, 2]);
  assert.deepEqual(g.group('point', 'even'), [true, false, true, false]);
  assert.deepEqual(g.points.m.data, [5, 5, 5, 5]);
  assert.deepEqual(g.points.np.data, [4, 4, 4, 4]);
  assert.equal(g.points.fr.data[0], 12);
  // run over prims (P = centroid, read-only) and vertices (P falls back to the point)
  const q = quad();
  runSnippet(q, 'prim', 'v@c = @P; i@nv = len(primpoints(0, @primnum));', 'stmt', 1, 0);
  close(q.primAttribs.c.data, [0.5, 0, 0.5]);
  assert.equal(q.primAttribs.P, undefined);
  assert.deepEqual(q.primAttribs.nv.data, [4]);
  runSnippet(q, 'vertex', 'f@vx = @P.x + @vtxnum * 10; i@pt = @ptnum;', 'stmt', 1, 0);
  assert.deepEqual(q.vertexAttribs.vx.data, [0, 11, 21, 30]);
  assert.deepEqual(q.vertexAttribs.pt.data, [0, 1, 2, 3]);
});

test('expression mode: last expression decides, earlier statements allowed', () => {
  const g = line(5);
  assert.deepEqual(runSnippet(g, 'point', 'float h = @P.x * 2;\nh > 3', 'expr', 1, 0), [false, false, true, true, true]);
  assert.deepEqual(runSnippet(g, 'point', '@ptnum % 2 == 0', 'expr', 1, 0), [true, false, true, false, true]);
  assert.equal(g.points.h, undefined, 'expressions create no attributes');
});

test('geometry functions: queries, deferred addpoint/addprim/removeprim/setattrib', () => {
  const q = quad();
  const d = det(`
    i[]@nb = neighbours(0, 0); i@nc = neighbourcount(0, 2); i[]@pp = pointprims(0, 1);
    i[]@near = nearpoints(0, {0.9, 0, 0.1}, 0.5); i@np = nearpoint(0, {0.9, 0, 0.9});
    int prim; vector uv; f@dist = xyzdist(0, {0.25, 2, 0.75}, prim, uv); i@prim = prim; v@uv = uv;
    v@pos = primuv(0, "P", prim, uv); v@mp = minpos(0, {5, 1, 0.5});
    vector mn, mx; getbbox(0, mn, mx); v@mn = mn; v@size = getbbox_size(0); v@rel = relbbox(0, {0.5, 0, 0.25});
    i[]@grp = expandpointgroup(0, "0-2:2");
    int a = addpoint(0, {0, 5, 0}); int b = addpoint(0, 3); addprim(0, "polyline", a, b);
    setpointattrib(0, "tag", a, 7); setprimattrib(0, "label", 0, "quad");
    i@npts_during = npoints(0);
  `, q);
  assert.deepEqual(d.nb.sort(), [1, 3]);
  assert.equal(d.nc, 2);
  assert.deepEqual(d.pp, [0]);
  assert.deepEqual(d.near, [1]);
  assert.equal(d.np, 2);
  close([d.dist], [2]);
  assert.equal(d.prim, 0);
  close(d.pos, [0.25, 0, 0.75]);
  close(d.mp, [1, 0, 0.5]);
  close(d.mn, [0, 0, 0]);
  close(d.size, [1, 0, 1]);
  close(d.rel, [0.5, 0, 0.25]);
  assert.deepEqual(d.grp, [0, 2]);
  assert.equal(d.npts_during, 4, 'edits are deferred until after the loop');
  assert.equal(q.numPoints, 6);
  assert.deepEqual(q.prims[1].pts, [4, 5]);
  assert.equal(q.prims[1].closed, false);
  close(q.P.slice(15, 18), [0, 0, 1]);
  assert.equal(q.points.tag.data[4], 7);
  assert.equal(q.points.tag.type, 'int');
  assert.equal(q.primAttribs.label.data[0], 'quad');
  // removal per element: drop every other point
  const g = line(6);
  runSnippet(g, 'point', 'if (@ptnum % 2) removepoint(0, @ptnum);', 'stmt', 1, 0);
  assert.equal(g.numPoints, 3);
  const r = quad();
  runSnippet(r, 'prim', 'removeprim(0, @primnum, 1);', 'stmt', 1, 0);
  assert.equal(r.prims.length, 0);
  assert.equal(r.numPoints, 0);
});

test('strings, noise, random, channels, warnings and errors', () => {
  const warns: string[] = [];
  const ramp = { color: false, keys: [{ t: 0, v: 0 }, { t: 1, v: 2 }] };
  const parms: Record<string, any> = { amp: 2.5, dir: [0, 1, 0], label: 'hi', curve: ramp };
  const d = det(`
    s@f = sprintf("%d-%.2f-%s-%g", 3, 1.5, "x", {1, 2, 3}); i@ai = atoi("42"); f@af = atof("2.5");
    s@r = replace("a.b.c", ".", "/"); i@re = re_match("a+b", "aaab"); i@sw = startswith("hello", "he"); s@up = upper("ab"); i@fd = find("hello", "l");
    f@n = noise({0.3, 0.2, 0.1}); vector nv = noise({0.3, 0.2, 0.1}); v@nv = nv; f@sn = snoise(0.5); v@cn = curlnoise({0.1, 0.2, 0.3});
    f@r1 = rand(3); f@r2 = rand(3); vector rv = rand(5); v@rv = rv; f@r3 = random(@ptnum);
    f@amp = chf("amp"); v@dir = chv("dir"); s@label = chs("label"); f@ramp = chramp("curve", 0.5); f@missing = ch("nope");
    warning("careful %d", 1); warning("careful %d", 1);
  `, line(1), { ch: (n: string) => parms[n], warn: (m: string) => warns.push(m) });
  assert.equal(d.f, '3-1.50-x-{1,2,3}');
  assert.equal(d.ai, 42);
  assert.equal(d.af, 2.5);
  assert.equal(d.r, 'a/b/c');
  assert.equal(d.re, 1);
  assert.equal(d.sw, 1);
  assert.equal(d.up, 'AB');
  assert.equal(d.fd, 2);
  assert.ok(d.n >= 0 && d.n <= 1 && d.nv.length === 3 && d.cn.length === 3);
  assert.ok(Math.abs(d.sn) <= 1);
  assert.equal(d.r1, d.r2, 'rand is deterministic');
  assert.ok(d.rv.length === 3 && d.rv[0] !== d.rv[1]);
  assert.equal(d.amp, 2.5);
  assert.deepEqual(d.dir, [0, 1, 0]);
  assert.equal(d.label, 'hi');
  assert.equal(d.ramp, 1);
  assert.equal(d.missing, 0);
  assert.deepEqual(warns, ['careful 1']);
  assert.throws(() => det('if (1) error("bad %s", "thing");'), /bad thing/);
});

test('legacy JavaScript snippets fall back; VEX-valid ones run as VEX', () => {
  const g = line(3);
  g.addAttrib('point', 'age', 1, [1]);
  g.addAttrib('point', 'life', 1, [2]);
  runSnippet(g, 'point', 'const t = @age / @life;\n@Cd = [1, fit(t, 0, 1, 0.9, 0.1), 0.15];\nf@pscale = fit(t, 0, 1, 1, 0.3);', 'stmt', 1, 0);
  close(g.points.Cd.data.slice(0, 3), [1, 0.5, 0.15]);
  assert.throws(() => runVex(line(1), 'point', 'const t = 1;', 'stmt', 1, 0), /Expected a type after 'const'/);
  // valid VEX (with the [..] literal extension) never takes the JS path: integer division proves it
  const v = line(2);
  runSnippet(v, 'point', '@Cd = [@ptnum / 2, 0, 0];', 'stmt', 1, 0);
  assert.deepEqual(v.points.Cd.data, [0, 0, 0, 0, 0, 0]);
});

test('highlighter marks keywords, types, bindings, strings and comments', () => {
  const html = highlightVex('float x = @P.y; // hi\nif (x > 1) s@n = "a<b";');
  assert.match(html, /<span class="vx-t">float<\/span>/);
  assert.match(html, /<span class="vx-at">@P<\/span>/);
  assert.match(html, /<span class="vx-at">s@n<\/span>/);
  assert.match(html, /<span class="vx-k">if<\/span>/);
  assert.match(html, /<span class="vx-s">"a&lt;b"<\/span>/);
  assert.match(html, /<span class="vx-c">\/\/ hi<\/span>/);
});

test('benchmark: 100k points ripple stays fast', () => {
  const g = new Geometry();
  const n = 100_000, P = new Array(n * 3);
  for (let i = 0; i < n; i++) P[i * 3] = (i % 317) * 0.01, P[i * 3 + 1] = 0, P[i * 3 + 2] = Math.floor(i / 317) * 0.01;
  g.points.P.data = P;
  const code = '@P.y += sin(@P.x*4)*0.2;';
  runSnippet(g, 'point', code, 'stmt', 1, 0); // compile + warm up
  const t0 = performance.now();
  runSnippet(g, 'point', code, 'stmt', 1, 0);
  const ms = performance.now() - t0;
  assert.ok(Math.abs(g.P[1 * 3 + 1] - 2 * Math.sin(0.04) * 0.2) < 1e-9);
  assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
});
