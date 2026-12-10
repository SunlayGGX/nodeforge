import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, Vector3 } from 'three';
import { readGeometryFile, writeGeometryFile } from '../src/core/fileio.ts';
import { Geometry } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { ropHooks } from '../src/nodes/rop.ts';
import { AlembicArchive, writeAbc, type AbcMeshSample } from '../src/io/alembic.ts';
import { readFBX } from '../src/io/fbx.ts';
import { readGLTF, writeGLB } from '../src/io/gltf.ts';
import { readHoudiniGeo, writeHoudiniGeo } from '../src/io/hgeo.ts';
import { readPLY, writePLY } from '../src/io/ply.ts';
import { readSTL, writeSTL } from '../src/io/stl.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const dataURL = (b: Uint8Array | string) => 'data:application/octet-stream;base64,' + Buffer.from(typeof b === 'string' ? enc(b) : b).toString('base64');
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-5) => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `index ${i}: ${a[i]} vs ${b[i]}`);
};

// unit cube around the origin: point i = (x, y, z) bits of i; quads wind counter-clockwise seen from outside
const FACES = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
const bit = (i: number, k: number) => (i >> k) & 1;
function cube(): Geometry {
  const g = new Geometry();
  for (let i = 0; i < 8; i++) g.addPoint(bit(i, 0) - 0.5, bit(i, 1) - 0.5, bit(i, 2) - 0.5);
  FACES.forEach((f) => g.addPrim(f.slice()));
  g.points.N = { size: 3, data: g.P.map((v) => v / Math.sqrt(0.75)) };
  g.points.Cd = { size: 3, data: Array.from({ length: 24 }, (_, k) => bit(k / 3, k % 3)) };
  g.points.uv = { size: 3, data: Array.from({ length: 24 }, (_, k) => (k % 3 === 2 ? 0 : bit(k / 3, k % 3) * 0.5 + 0.25)) };
  g.points.mass = { size: 1, data: Array.from({ length: 8 }, (_, i) => i * 0.25) };
  g.primAttribs.piece = { size: 1, data: [0, 1, 2, 3, 4, 5], type: 'int' };
  return g;
}
/** Every triangle / polygon faces away from the origin (winding survived). */
const outward = (g: Geometry) => g.prims.forEach((_, i) => assert.ok(g.primNormal(i).dot(g.primCentroid(i)) > 0, `prim ${i} faces inward`));
const sortedPoints = (g: Geometry) => Array.from({ length: g.numPoints }, (_, i) => g.P.slice(i * 3, i * 3 + 3).map((v) => v.toFixed(4)).join(' ')).sort();

test('PLY round trips (ASCII and binary) keep counts, polygons and attributes', () => {
  const src = cube();
  for (const binary of [true, false]) {
    const out = writePLY(src, binary);
    assert.equal(typeof out, binary ? 'object' : 'string');
    const g = readPLY(typeof out === 'string' ? enc(out) : out);
    assert.equal(g.numPoints, 8);
    assert.deepEqual(g.prims.map((p) => p.pts), FACES);
    near(g.P, src.P);
    near(g.points.N.data, src.points.N.data);
    near(g.points.Cd.data, src.points.Cd.data, 1 / 255);
    near(g.points.uv.data, src.points.uv.data);
    near(g.points.mass.data, src.points.mass.data);
    assert.deepEqual(g.primAttribs.piece, src.primAttribs.piece);
  }
});

test('PLY big-endian input and vertex uvs promoted to points', () => {
  const head = 'ply\nformat binary_big_endian 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n';
  const body = new DataView(new ArrayBuffer(3 * 15 + 13));
  [[0, 0, 0], [1, 0, 0], [0, 1, 0]].forEach((p, i) => {
    p.forEach((v, k) => body.setFloat32(i * 15 + k * 4, v)); // big endian by default
    [255, 0, 51].forEach((c, k) => body.setUint8(i * 15 + 12 + k, c));
  });
  body.setUint8(45, 3), [0, 1, 2].forEach((v, k) => body.setInt32(46 + k * 4, v));
  const g = readPLY(new Uint8Array([...enc(head), ...new Uint8Array(body.buffer)]));
  near(g.P, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  near(g.points.Cd.data.slice(0, 3), [1, 0, 0.2]);
  assert.deepEqual(g.prims[0].pts, [0, 1, 2]);
  const v = cube();
  v.vertexAttribs.uv = { size: 3, data: Array.from({ length: 24 * 3 }, (_, k) => (k % 3 ? 0 : 0.5)) };
  delete v.points.uv;
  assert.match(writePLY(v, false) as string, /property float s\nproperty float t/);
});

test('STL round trips (binary and ASCII) weld corners back into shared points', () => {
  const src = cube();
  for (const binary of [true, false]) {
    const out = writeSTL(src, binary), g = readSTL(typeof out === 'string' ? enc(out) : out);
    assert.equal(g.numPoints, 8);
    assert.equal(g.prims.length, 12);
    assert.deepEqual(sortedPoints(g), sortedPoints(src));
    outward(g);
  }
  assert.ok(!new TextDecoder().decode((writeSTL(src) as Uint8Array).subarray(0, 5)).startsWith('solid'), 'binary header must not look like ASCII');
});

test('Houdini .geo round trip keeps every attribute class, groups, polylines and detail values', () => {
  const src = cube();
  src.addPrim([0, 7, 3], false);
  src.vertexAttribs.w = { size: 1, data: Array.from({ length: src.numVertices }, (_, i) => i * 0.5) };
  src.addStringAttrib('prim', 'name', 'box').data[6] = 'wire';
  src.detail = { note: 'hello', scale: 2, pivot: [1, 2, 3] };
  src.setGroup('point', 'top', [0, 0, 1, 1, 0, 0, 1, 1]);
  src.setGroup('prim', 'sides', [0, 0, 1, 1, 1, 1, 0]);
  src.setGroup('vertex', 'first', Array.from({ length: src.numVertices }, (_, i) => +(i % 4 === 0)));
  const g = readHoudiniGeo(writeHoudiniGeo(src));
  assert.deepEqual(g.prims, src.prims);
  assert.deepEqual(g.detail, src.detail);
  for (const cls of ['point', 'prim', 'vertex'] as const)
    for (const [k, a] of Object.entries(src.attribs(cls))) {
      const b = g.attribs(cls)[k];
      assert.ok(b, `${cls} ${k} missing`);
      assert.equal(b.size, a.size);
      if (a.type === 'string') assert.deepEqual(b.data, a.data);
      else near(b.data, a.data);
    }
  assert.deepEqual(g.groupNames('vertex'), ['first']);
});

test('.geo reader understands Houdini run-length polygons, paged data, string tables and boolRLE groups', () => {
  const file = JSON.stringify([
    'fileversion', '19.0.383', 'pointcount', 4, 'vertexcount', 7, 'primitivecount', 3,
    'topology', ['pointref', ['indices', [0, 1, 2, 3, 0, 2, 3]]],
    'attributes', ['pointattributes', [
      [['scope', 'public', 'type', 'numeric', 'name', 'P', 'options', {}], ['size', 3, 'storage', 'fpreal32', 'values', ['size', 3, 'storage', 'fpreal32', 'pagesize', 2, 'packing', [3], 'rawpagedata', [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]]]],
      [['scope', 'public', 'type', 'numeric', 'name', 'Cd', 'options', {}], ['size', 3, 'storage', 'fpreal32', 'values', ['size', 3, 'storage', 'fpreal32', 'pagesize', 2, 'packing', [3], 'constantpageflags', [[1, 0]], 'rawpagedata', [1, 0, 0, 0, 1, 0, 0, 0, 1]]]],
    ], 'primitiveattributes', [
      [['scope', 'public', 'type', 'string', 'name', 'name', 'options', {}], ['size', 1, 'storage', 'int32', 'strings', ['a', 'b'], 'indices', ['size', 1, 'storage', 'int32', 'arrays', [[1, 0, -1]]]]],
    ]],
    'primitives', [
      [['type', 'Polygon_run'], ['startvertex', 0, 'nprimitives', 1, 'nvertices_rle', [4, 1]]],
      [['type', 'Sphere'], ['vertex', [4], 'transform', [1, 0, 0, 0, 1, 0, 0, 0, 1]]],
      [['type', 'run', 'runtype', 'Poly', 'varyingfields', ['vertex'], 'uniformfields', { closed: false }], [[[5, 6]]]],
    ],
    'pointgroups', [[['name', 'g'], ['selection', ['unordered', ['boolRLE', [1, false, 3, true]]]]]],
  ]);
  const g = readGeometryFile(file);
  assert.deepEqual(g.prims, [{ pts: [0, 1, 2, 3], closed: true }, { pts: [2, 3], closed: false }]);
  near(g.P, [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  near(g.points.Cd.data, [1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(g.primAttribs.name.data, ['b', '']); // the skipped sphere's value is dropped with it
  assert.deepEqual(g.group('point', 'g'), [false, true, true, true]);
});

test('GLB round trip: one mesh per name, attributes kept, vertex attributes split points', () => {
  const src = cube();
  src.addStringAttrib('prim', 'name', 'top').data.splice(0, 3, 'bottom', 'bottom', 'bottom');
  const g = readGLTF(writeGLB(src), () => '');
  assert.equal(g.prims.length, 12);
  assert.equal(g.numPoints, 16); // each named mesh carries its own copy of the shared corners
  assert.deepEqual([...new Set(g.primAttribs.name.data)].sort(), ['bottom', 'top']);
  outward(g);
  for (let i = 0; i < g.numPoints; i++) {
    const p = g.P.slice(i * 3, i * 3 + 3), j = src.P.findIndex((_, k) => k % 3 === 0 && src.P.slice(k, k + 3).every((v, c) => Math.abs(v - p[c]) < 1e-6)) / 3;
    near(g.points.N.data.slice(i * 3, i * 3 + 3), src.points.N.data.slice(j * 3, j * 3 + 3));
    near(g.points.uv.data.slice(i * 3, i * 3 + 3), src.points.uv.data.slice(j * 3, j * 3 + 3));
    near(g.points.Cd.data.slice(i * 3, i * 3 + 3), src.points.Cd.data.slice(j * 3, j * 3 + 3));
  }
  const tri = new Geometry();
  [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]].forEach((p) => tri.addPoint(p[0], p[1], p[2]));
  tri.addPrim([0, 1, 2, 3]);
  tri.vertexAttribs.uv = { size: 3, data: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0.5, 0.5, 0] };
  const back = readGLTF(writeGLB(tri), () => '');
  assert.equal(back.numPoints, 4);
  assert.equal(back.prims.length, 2);
  near(back.points.uv.data.slice(9, 12), [0.5, 0.5, 0]);
});

test('glTF JSON: node hierarchy transforms are baked, strided buffers are read', () => {
  // interleaved POSITION + NORMAL (stride 24) for one triangle; parent translates, child scales
  const buf = new Float32Array([0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1]);
  const gltf = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'parent', translation: [10, 0, 0], children: [1] }, { name: 'leaf', scale: [2, 2, 2], mesh: 0 }],
    meshes: [{ name: 'triangle', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    buffers: [{ byteLength: 72, uri: dataURL(new Uint8Array(buf.buffer)) }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 72, byteStride: 24 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 0, byteOffset: 12, componentType: 5126, count: 3, type: 'VEC3' }],
  };
  const g = readGeometryFile(JSON.stringify(gltf));
  near(g.P, [10, 0, 0, 12, 0, 0, 10, 2, 0]);
  near(g.points.N.data, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(g.primAttribs.name.data, ['leaf']);
});

// ------------------------------------------------------------------------------- Alembic

function cubeSample(scale: number): AbcMeshSample {
  const c = cube(), N: number[] = [], uv: number[] = [];
  FACES.forEach((f) => f.forEach((p) => (N.push(...c.points.N.data.slice(p * 3, p * 3 + 3)), uv.push(c.P[p * 3], c.P[p * 3 + 1]))));
  return { P: c.P.map((v) => v * scale), counts: FACES.map((f) => f.length), indices: FACES.flat(), N, uv };
}

test('Alembic: written archive reads back the Xform hierarchy, meshes, winding and samples', () => {
  const t = new Matrix4().makeTranslation(1, 2, 3), rz = new Matrix4().makeRotationZ(Math.PI / 2);
  const bytes = writeAbc([{ name: 'root', xform: [t, new Matrix4().makeTranslation(1, 2, 4)], children: [{ name: 'arm', xform: [rz], children: [{ name: 'box', mesh: [cubeSample(1), cubeSample(2)] }] }] }], 1 / 24, 1 / 24);
  const abc = new AlembicArchive(bytes), box = abc.root.children[0].children[0].children[0];
  assert.equal(box.path, '/root/arm/box');
  assert.equal(abc.props(box.props[0]).find((p) => p.name === 'uv')?.kind, 0, 'uvs are an indexed geometry parameter');
  near(abc.sampleTimes(), [1 / 24, 2 / 24]);
  const g = abc.geometry(), src = cube(), m = t.clone().multiply(rz);
  assert.equal(g.numPoints, 8);
  assert.deepEqual(g.prims.map((p) => p.pts), FACES);
  assert.deepEqual([...new Set(g.primAttribs.path.data)], ['/root/arm/box']);
  for (let i = 0; i < 8; i++) near(g.P.slice(i * 3, i * 3 + 3), new Vector3().fromArray(src.P, i * 3).applyMatrix4(m).toArray());
  const n0 = new Vector3().fromArray(src.points.N.data, 0).transformDirection(m);
  near(g.vertexAttribs.N.data.slice(0, 3), n0.toArray()); // face-varying normals follow the faces
  near(g.vertexAttribs.uv.data.slice(0, 3), [src.P[0], src.P[1], 0]);
  // second sample: cube scaled by 2, root moved to z = 4
  const g2 = abc.geometry(2 / 24), m2 = new Matrix4().makeTranslation(1, 2, 4).multiply(rz).multiply(new Matrix4().makeScale(2, 2, 2));
  for (let i = 0; i < 8; i++) near(g2.P.slice(i * 3, i * 3 + 3), new Vector3().fromArray(src.P, i * 3).applyMatrix4(m2).toArray());
  // File SOP (first sample) and the frame-aware Alembic SOP
  assert.equal(readGeometryFile(dataURL(bytes)).numPoints, 8);
  const s = new Scene(), sop = s.obj.add('geo').net!.add('alembic', { parms: { fileName: dataURL(bytes) } });
  near((s.cook(sop, 1) as Geometry).P.slice(0, 3), g.P.slice(0, 3));
  near((s.cook(sop, 2) as Geometry).P.slice(0, 3), g2.P.slice(0, 3));
});

test('Alembic writer from geometry: prims grouped by path, transforms identity, file sniffed and read', () => {
  const src = cube();
  src.addStringAttrib('prim', 'path', '/a/lid').data.splice(0, 5, '/a/body', '/a/body', '/a/body', '/a/body', '/a/body');
  const g = readGeometryFile(dataURL(writeGeometryFile('x.abc', src) as Uint8Array));
  assert.equal(g.prims.length, 6);
  assert.equal(g.numPoints, 12); // the lid mesh has its own 4 corners
  assert.deepEqual(g.primAttribs.path.data, ['/a/body', '/a/body', '/a/body', '/a/body', '/a/body', '/a/lid']);
  outward(g);
  near(g.vertexAttribs.N.data.slice(0, 3), src.points.N.data.slice(0, 3)); // point N is written face-varying
});

// ------------------------------------------------------------------------------- FBX

const FBX_HEAD = '; FBX 7.4.0 project file\nFBXHeaderExtension:  {\n\tFBXHeaderVersion: 1003\n\tFBXVersion: 7400\n}\n';
const arr = (name: string, v: number[]) => `\t\t${name}: *${v.length} {\n\t\t\ta: ${v.join(',')}\n\t\t}\n`;
const model = (id: number, name: string, type: string, t = [0, 0, 0]) => `\tModel: ${id}, "Model::${name}", "${type}" {\n\t\tVersion: 232\n\t\tProperties70:  {\n\t\t\tP: "Lcl Translation", "Lcl Translation", "", "A",${t.join(',')}\n\t\t}\n\t}\n`;
const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// bar from y=0 to y=2: corners 0-3 at the bottom, 4-7 at the top
const BAR = [-0.1, 0, -0.1, 0.1, 0, -0.1, 0.1, 0, 0.1, -0.1, 0, 0.1, -0.1, 2, -0.1, 0.1, 2, -0.1, 0.1, 2, 0.1, -0.1, 2, 0.1];

test('FBX: ASCII mesh parses in Node, keeps its node transform, corners are welded', () => {
  const fbx = FBX_HEAD + 'Objects:  {\n\tGeometry: 100, "Geometry::quad", "Mesh" {\n' + arr('Vertices', [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]) + arr('PolygonVertexIndex', [0, 1, 2, -4]) +
    '\t}\n' + model(200, 'quad', 'Mesh', [1, 2, 3]) + '}\nConnections:  {\n\tC: "OO",200,0\n\tC: "OO",100,200\n}\n';
  const g = readFBX(enc(fbx));
  assert.equal(g.numPoints, 4);
  assert.equal(g.prims.length, 2);
  assert.deepEqual(sortedPoints(g), sortedPoints(Object.assign(new Geometry(), { points: { P: { size: 3, data: [1, 2, 3, 2, 2, 3, 2, 3, 3, 1, 3, 3] } } })));
  assert.deepEqual([...new Set(g.primAttribs.name.data)], ['quad']);
  assert.equal(readGeometryFile(dataURL(fbx)).prims.length, 2); // sniffed from the data URL like a loaded .fbx
});

test('FBX Character Import: rest mesh with capture weights, bind skeleton and animated pose', () => {
  const t = 46186158000; // FBX ticks per second
  const fbx = FBX_HEAD + 'Objects:  {\n' +
    '\tGeometry: 1000, "Geometry::bar", "Mesh" {\n' + arr('Vertices', BAR) + arr('PolygonVertexIndex', [0, 1, 5, -5, 1, 2, 6, -6, 2, 3, 7, -7, 3, 0, 4, -8]) + '\t}\n' +
    model(2000, 'bar', 'Mesh') + model(3000, 'hip', 'LimbNode') + model(3001, 'knee', 'LimbNode', [0, 1, 0]) +
    '\tDeformer: 4000, "Deformer::skin", "Skin" {\n\t\tVersion: 101\n\t}\n' +
    '\tDeformer: 4001, "SubDeformer::hip", "Cluster" {\n' + arr('Indexes', [0, 1, 2, 3]) + arr('Weights', [1, 1, 1, 1]) + arr('Transform', I4) + arr('TransformLink', I4) + '\t}\n' +
    '\tDeformer: 4002, "SubDeformer::knee", "Cluster" {\n' + arr('Indexes', [4, 5, 6, 7]) + arr('Weights', [1, 1, 1, 1]) + arr('Transform', I4) + arr('TransformLink', [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1]) + '\t}\n' +
    '\tAnimationStack: 5000, "AnimStack::bend", "" {\n\t}\n\tAnimationLayer: 5001, "AnimLayer::Base", "" {\n\t}\n' +
    '\tAnimationCurveNode: 5002, "AnimCurveNode::R", "" {\n\t\tProperties70:  {\n\t\t\tP: "d|X", "Number", "", "A",0\n\t\t\tP: "d|Y", "Number", "", "A",0\n\t\t\tP: "d|Z", "Number", "", "A",0\n\t\t}\n\t}\n' +
    '\tAnimationCurve: 5003, "AnimCurve::", "" {\n\t\tDefault: 0\n\t\tKeyVer: 4008\n' + arr('KeyTime', [0, t]) + arr('KeyValueFloat', [0, 90]) + '\t}\n}\n' +
    'Connections:  {\n' + ['"OO",2000,0', '"OO",1000,2000', '"OO",3000,0', '"OO",3001,3000', '"OO",4000,1000', '"OO",4001,4000', '"OO",4002,4000', '"OO",3000,4001', '"OO",3001,4002', '"OO",5001,5000', '"OO",5002,5001', '"OP",5002,3001, "Lcl Rotation"', '"OP",5003,5002, "d|Z"'].map((c) => `\tC: ${c}\n`).join('') + '}\n';
  const s = new Scene(), net = s.obj.add('geo').net!, imp = net.add('fbxcharacterimport', { parms: { file: dataURL(fbx) } });
  const [rest, cap, pose] = s.cookOutputs(imp, 13) as Geometry[];
  assert.equal(imp.error, undefined);
  assert.ok(rest.numPoints > 0 && rest.points.capture_idx && rest.points.capture_w);
  assert.deepEqual(rest.detail.capture_names, ['hip', 'knee']);
  assert.deepEqual(cap.points.name.data, ['hip', 'knee']);
  near(cap.P, [0, 0, 0, 0, 1, 0]);
  // frame 13 at 24 fps = 0.5 s: the knee has turned 45 degrees around Z
  const knee = (pose.points.name.data as string[]).indexOf('knee'), T = pose.points.transform.data.slice(knee * 9, knee * 9 + 9);
  near(T.slice(0, 2), [Math.SQRT1_2, -Math.SQRT1_2], 1e-4);
  // Bone Deform with the three outputs moves the top corners with the knee
  const bd = net.add('bonedeform');
  net.connect(imp, bd, 0, 0), net.connect(imp, bd, 1, 1), net.connect(imp, bd, 2, 2);
  const deformed = s.cook(bd, 13) as Geometry, top = deformed.P.findIndex((_, i) => i % 3 === 1 && rest.P[i] > 1.5);
  assert.ok(top > 0 && Math.abs(deformed.P[top - 1] - rest.P[top - 1]) > 0.1, 'top of the bar swings sideways');
});

// ------------------------------------------------------------------------------- sniffing and ROPs

test('readers are picked by content; OBJ still falls back', () => {
  const src = cube();
  const files: [string, string, number][] = [
    ['PLY binary', dataURL(writePLY(src) as Uint8Array), 6], ['PLY ASCII', writePLY(src, false) as string, 6],
    ['STL binary', dataURL(writeSTL(src) as Uint8Array), 12], ['STL ASCII', dataURL(writeSTL(src, false) as string), 12],
    ['GLB', dataURL(writeGLB(src)), 12], ['geo', writeHoudiniGeo(src), 6], ['abc', dataURL(writeGeometryFile('a.abc', src) as Uint8Array), 6],
    ['OBJ', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 1],
  ];
  for (const [name, file, prims] of files) assert.equal(readGeometryFile(file).prims.length, prims, name);
  assert.equal(readGeometryFile('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n').numPoints, 3);
});

test('glTF and Alembic ROPs export the displayed objects (frame range: one Alembic sample per frame)', async () => {
  const s = new Scene(), obj = s.obj.add('geo', { name: 'thing' });
  obj.net!.add('box');
  s.setKey(obj, 'ty', 1, 0), s.setKey(obj, 'ty', 3, 2);
  const files: Record<string, Blob> = {};
  ropHooks.download = (name, data) => void (files[name] = data as Blob);
  const out = s.mgr('out'), gl = out.add('ropgltf'), abc = out.add('ropalembic', { parms: { trange: true, f: [1, 3, 1] } });
  await gl.def.buttons!.execute(gl, s);
  await abc.def.buttons!.execute(abc, s);
  const g = readGLTF(new Uint8Array(await files['ropgltf1.glb'].arrayBuffer()), () => '');
  assert.equal(g.prims.length, 12);
  assert.deepEqual([...new Set(g.primAttribs.name.data)], ['thing']);
  const a = new AlembicArchive(new Uint8Array(await files['ropalembic1.abc'].arrayBuffer()));
  near(a.sampleTimes(), [1 / 24, 2 / 24, 3 / 24]);
  const y = (f: number) => a.geometry(f / 24).bbox().min.y;
  near([y(2) - y(1), y(3) - y(1)], [1, 2]);
  assert.deepEqual([...new Set(a.geometry().primAttribs.path.data)], ['/thing/thingShape']);
});
