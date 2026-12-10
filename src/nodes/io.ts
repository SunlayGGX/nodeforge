// Node pack: geometry interchange. Registers the PLY / STL / glTF / FBX / Houdini .geo / Alembic readers and writers
// (src/io/*) used by the File SOP and ROP Geometry Output, and adds the Alembic and FBX Character Import SOPs and the
// glTF and Alembic ROPs.
import { Matrix4 } from 'three';
import { fileBytes, geometryReaders, geometryWriters } from '../core/fileio.ts';
import { Geometry } from '../core/geometry.ts';
import { defineNode, defineSop, P, type Node, type ParmDef, type Scene } from '../core/scene.ts';
import { AlembicArchive, geometryToAbc, isAlembic, readAlembic, writeAbc, writeAlembic, type AbcObject } from '../io/alembic.ts';
import { isFBX, parseFBX, readFBX } from '../io/fbx.ts';
import { isGLB, readGLTF, writeGLB } from '../io/gltf.ts';
import { isHoudiniGeo, readHoudiniGeo, writeHoudiniGeo } from '../io/hgeo.ts';
import { isPLY, readPLY, writePLY } from '../io/ply.ts';
import { isAsciiSTL, isBinarySTL, readSTL, writeSTL } from '../io/stl.ts';
import { firstChar } from '../io/util.ts';
import { characterPoseAt, prepareCharacter } from '../kinefx/import.ts';
import { registerIcon } from '../ui/icons.ts';
import { ropHooks } from './rop.ts';

// binary signatures first, so the text sniffers never decode a binary file
geometryReaders.push(
  { name: 'Alembic', sniff: isAlembic, read: (b) => readAlembic(b) },
  { name: 'glTF binary', sniff: isGLB, read: readGLTF },
  { name: 'FBX', sniff: isFBX, read: readFBX },
  { name: 'PLY', sniff: isPLY, read: readPLY },
  { name: 'STL', sniff: (b) => isBinarySTL(b) || isAsciiSTL(b), read: readSTL },
  { name: 'glTF', sniff: (b, text) => firstChar(b) === '{' && /"asset"\s*:/.test(text()), read: readGLTF },
  { name: 'Houdini geometry', sniff: isHoudiniGeo, read: (_, text) => readHoudiniGeo(text()) },
);
geometryWriters.push(
  { ext: 'glb', label: 'glTF binary', write: writeGLB },
  { ext: 'ply', label: 'PLY (binary)', write: (g) => writePLY(g, true) },
  { ext: 'ply', label: 'PLY (ASCII)', write: (g) => writePLY(g, false) },
  { ext: 'stl', label: 'STL (binary)', write: (g) => writeSTL(g, true) },
  { ext: 'stl', label: 'STL (ASCII)', write: (g) => writeSTL(g, false) },
  { ext: 'geo', label: 'Houdini geometry (JSON)', write: writeHoudiniGeo },
  { ext: 'abc', label: 'Alembic', write: writeAlembic },
);

// ================================================================================ SOPs

defineSop({
  type: 'alembic', label: 'Alembic', category: 'Import', icon: 'alembic', inputs: 0,
  parms: [
    P.file('fileName', 'File Name', '', { help: 'Alembic archive (.abc, Ogawa), loaded with the Load button and embedded in the scene' }),
    P.float('frame', 'Frame', '$FF', { help: 'Samples nearest to time = Frame / Frames per Second are read' }),
    P.float('fps', 'Frames per Second', '$FPS'),
  ],
  help: 'Reads an Alembic archive: every PolyMesh / SubD object at the samples nearest to Frame / Frames per Second, transformed by its Xform hierarchy, with a `path` prim attribute holding the object path. N, uv and arbitrary geometry parameters become point, vertex or primitive attributes by their scope. The File SOP reads the first sample of the same files.',
  cook(_, p, ctx) {
    if (!p.fileName) throw new Error('No file loaded: use the Load button');
    if (ctx.node.state?.src !== p.fileName) ctx.node.state = { src: p.fileName, abc: new AlembicArchive(fileBytes(p.fileName)) };
    return (ctx.node.state.abc as AlembicArchive).geometry(p.frame / Math.max(1e-6, p.fps));
  },
});

defineSop({
  type: 'fbxcharacterimport', label: 'FBX Character Import', category: 'Characters', icon: 'file', inputs: 0,
  outputs: 3, outputLabels: ['Rest geometry', 'Capture pose', 'Animated pose'],
  parms: [
    P.file('file', 'FBX File', '', { help: 'Binary or ASCII FBX (7.x), loaded with the Load button and embedded in the scene' }),
    P.string('clip', 'Clip', '', { help: 'Animation take name (empty = the first)' }),
    P.float('rate', 'Rate', 1), P.float('offset', 'Offset (s)', 0),
  ],
  timeDependent: () => true,
  help: "Loads a skinned FBX character, like Character Import does for glTF: output 1 is the rest mesh with capture weights (`capture_idx`, `capture_w`, detail `capture_names` / `capture_bind`), output 2 the capture (bind) pose skeleton, output 3 the animated pose at the current time. Bone Deform with the three outputs reproduces the file's skinning.",
  cook(_, p, ctx) {
    if (!p.file) throw new Error('No file loaded: use the Load button');
    if (ctx.node.state?.src !== p.file) ctx.node.state = { src: p.file, fbx: parseFBX(fileBytes(p.file)) };
    const fbx = ctx.node.state.fbx, pr = prepareCharacter(fbx);
    if (!pr.bones.length) ctx.warn('The file has no skeleton');
    return [pr.rest, pr.capture, characterPoseAt(fbx, p.clip, ((ctx.frame - 1) * p.rate) / ctx.fps + p.offset)];
  },
});

// ================================================================================ ROPs (same pattern as ROP Geometry Output)

const range: ParmDef[] = [P.toggle('trange', 'Render Frame Range', false), P.vec3('f', 'Start/End/Inc', [1, 24, 1], { hideWhen: (p) => !p.trange })];
function frames(scene: Scene, node: Node, max: number): number[] {
  if (!scene.parm(node, 'trange')) return [scene.frame];
  const [a, b, inc] = scene.parm(node, 'f') as number[], out: number[] = [];
  for (let f = a; f <= b; f += Math.max(1e-3, inc)) if (out.push(f) > max) throw new Error(`Frame range too long (max ${max} frames)`);
  return out;
}
const basename = (s: string, def: string) => s.split(/[\\/]/).pop() || def;
const need = <T>(f: T | undefined): T => {
  if (!f) throw new Error('Exporting needs the browser UI');
  return f;
};

type Source = { name: string; geo: Geometry; xform?: Matrix4 };
/** A SOP's geometry, or a geometry object's display geometry and world transform; an empty path takes every displayed geometry object. */
function sources(scene: Scene, node: Node, f: number): Source[] {
  const path: string = scene.parm(node, 'soppath', f);
  const nodes = path ? [scene.node(path, node)] : scene.objects().filter((o) => o.net?.context === 'sop' && o.flags.display);
  if (!nodes.length) throw new Error('Nothing to export: no displayed geometry objects');
  return nodes.map((n): Source => {
    if (!n) throw new Error(`Export Path "${path}" does not point to a node`);
    const geo = n.context === 'obj' ? scene.objectGeometry(n, f) : scene.cook(n, f);
    if (!(geo instanceof Geometry)) throw new Error(`${n.path()} has no geometry`);
    return n.context === 'obj' ? { name: n.name, geo, xform: scene.worldTransform(n, f) } : { name: n.name, geo };
  });
}
const exportPath = P.path('soppath', 'Export Path', '', { help: 'A SOP or a geometry object; empty = every displayed geometry object' });

defineNode({
  context: 'rop', type: 'ropgltf', label: 'glTF', category: 'Export', icon: 'ropgltf', inputs: 0,
  parms: [P.button('execute', 'Save to Disk'), ...range, exportPath, P.string('file', 'Output File', '$OS.glb')],
  buttons: {
    execute(node, scene) {
      const download = need(ropHooks.download);
      for (const f of frames(scene, node, 100)) {
        const geo = Geometry.merge(sources(scene, node, f).map((s) => {
          const g = s.xform ? s.geo.clone().transform(s.xform) : s.geo.clone();
          if (g.primAttribs.name?.type !== 'string') g.addStringAttrib('prim', 'name', s.name);
          return g;
        }));
        download(basename(scene.parm(node, 'file', f), 'scene.glb'), new Blob([writeGLB(geo) as Uint8Array<ArrayBuffer>]));
      }
    },
  },
  help: 'Writes binary glTF (.glb): the geometry of a SOP, of a geometry object, or of every displayed geometry object (empty Export Path), in world space. Each `name` prim attribute value (else each object) becomes a glTF mesh with positions, normals, uvs and colors. One file per frame when a frame range is set; the browser downloads the files.',
});

defineNode({
  context: 'rop', type: 'ropalembic', label: 'Alembic', category: 'Export', icon: 'ropabc', inputs: 0,
  parms: [P.button('execute', 'Save to Disk'), ...range, exportPath, P.string('file', 'Output File', '$OS.abc')],
  buttons: {
    execute(node, scene) {
      const download = need(ropHooks.download), fs = frames(scene, node, 5000), per = fs.map((f) => sources(scene, node, f));
      // objects become Xforms with one matrix sample per frame; their prims become PolyMeshes per `path` / `name`
      const roots: AbcObject[] = per[0].flatMap((s, i) => {
        const meshes = geometryToAbc(per.map((src) => src[i]?.geo ?? new Geometry()), s.xform ? `${s.name}Shape` : s.name);
        return s.xform ? [{ name: s.name, xform: per.map((src) => src[i]?.xform ?? new Matrix4()), children: meshes }] : meshes;
      });
      const data = writeAbc(roots, fs[0] / scene.fps, (fs.length > 1 ? fs[1] - fs[0] : 1) / scene.fps);
      download(basename(scene.parm(node, 'file', fs[0]), 'scene.abc'), new Blob([data as Uint8Array<ArrayBuffer>]));
    },
  },
  help: 'Writes one Alembic archive (.abc, Ogawa) with a sample per frame of the frame range (time = frame / FPS): a SOP, a geometry object, or every displayed geometry object (empty Export Path). Objects become Xforms with their world transform, prims become PolyMeshes grouped by the `path` (else `name`) prim attribute, with face-varying N and uv when present.',
});

registerIcon('alembic', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>', '#7fd0ff');
registerIcon('ropabc', '<path d="M4 8l6-3 6 3v6l-6 3-6-3z"/><path d="M4 8l6 3 6-3M16 14h5M18 11l3 3-3 3"/>', '#ff8fd0');
registerIcon('ropgltf', '<path d="M4 6h12v12H4z"/><path d="M7 10h6M7 14h4M16 14h5M18 11l3 3-3 3"/>', '#ff8fd0');
