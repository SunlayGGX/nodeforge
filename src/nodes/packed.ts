// Packed primitives: Pack, Unpack, Assemble. Packed prims are one point + a shared geometry + a 3x3 transform (see Geometry.addPacked).
import { Matrix4, Vector3 } from 'three';
import { defineSop, P } from '../core/scene.ts';
import { Geometry } from '../core/geometry.ts';
import { groupMask } from '../core/groups.ts';
import { connectedComponents, splitPieces } from './sop_core.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, registerShelfTool } from '../ui/shelf_registry.ts';

registerIcon('pack', '<rect x="4" y="7" width="16" height="13" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4 7l4-4h8l4 4M12 3v17" fill="none" stroke="currentColor" stroke-width="1.5"/>', '#d9a85b');

/** Packs `piece` around its bbox center (or the origin) and adds it to `out`; returns the prim index. */
function packPiece(out: Geometry, piece: Geometry, pivot: string): number {
  const c = new Vector3();
  if (pivot === 'centroid') {
    const b = piece.bbox();
    if (b.min.x <= b.max.x) c.addVectors(b.min, b.max).multiplyScalar(0.5);
  }
  piece.transform(new Matrix4().makeTranslation(-c.x, -c.y, -c.z));
  return out.addPacked(piece, c.x, c.y, c.z);
}

defineSop({
  type: 'pack', label: 'Pack', category: 'Packed', icon: 'pack', inputs: 1, minInputs: 1,
  parms: [
    P.toggle('packbyname', 'Pack by Name', false),
    P.string('nameattribute', 'Name Attribute', 'name', { hideWhen: (p) => !p.packbyname }),
    P.menu('pivot', 'Pivot', ['centroid', 'origin'], { menuLabels: ['Centroid', 'Origin'] }),
  ],
  help: 'Packs the input into one packed primitive (or one per name value). Packed prims are cheap to copy and transform; Unpack turns them back into plain geometry.',
  cook([src], p) {
    const out = new Geometry();
    if (!p.packbyname) {
      packPiece(out, src.clone(), p.pivot);
      return out;
    }
    if (!src.primAttribs[p.nameattribute] && !src.points[p.nameattribute]) throw new Error(`No attribute "${p.nameattribute}" to pack by`);
    const names: string[] = [];
    for (const piece of splitPieces(src, 'piece', p.nameattribute)) {
      const pa = piece.primAttribs[p.nameattribute] ?? piece.points[p.nameattribute];
      names.push(String(pa.data[0]));
      packPiece(out, piece, p.pivot);
    }
    out.addStringAttrib('prim', 'name').data = names;
    return out;
  },
});

defineSop({
  type: 'unpack', label: 'Unpack', category: 'Packed', icon: 'pack', inputs: 1, minInputs: 1,
  parms: [P.group({ help: 'Packed primitives to unpack' }), P.string('transfer_attributes', 'Transfer Attributes', '*', { help: 'Attributes of the packed prim/point copied onto the pieces (space-separated, * = all)' })],
  help: 'Replaces packed primitives with the geometry they contain, transformed into place.',
  cook([src], p, ctx) {
    const mask = groupMask(src, 'prim', p.group, ctx.frame, ctx.time);
    const want = String(p.transfer_attributes).trim().split(/\s+/).filter(Boolean);
    if (want.includes('*')) return src.unpack(mask);
    // drop the attributes the user didn't ask for, so unpack doesn't copy them onto the pieces
    const g = src.clone();
    const keep = (k: string) => want.includes(k) || k === 'P' || k.startsWith('group:');
    for (const set of [g.points, g.primAttribs]) for (const k of Object.keys(set)) if (!keep(k)) delete set[k];
    return g.unpack(mask);
  },
});

defineSop({
  type: 'assemble', label: 'Assemble', category: 'Packed', icon: 'pack', inputs: 1, minInputs: 1,
  parms: [P.toggle('connectivity', 'Connectivity', true), P.toggle('pack', 'Create Packed Geometry', false), P.string('prefix', 'Name Prefix', 'piece')],
  help: 'Names each connected piece (name = piece0, piece1 …) and optionally packs each piece.',
  cook([src], p) {
    const g = src.clone();
    const ids = p.connectivity ? connectedComponents(g) : g.prims.map(() => 0);
    g.addStringAttrib('prim', 'name').data = ids.map((i) => `${p.prefix}${i}`);
    if (!p.pack) return g;
    const out = new Geometry(), names: string[] = [];
    for (const piece of splitPieces(g, 'piece', 'name')) {
      names.push(String(piece.primAttribs.name.data[0]));
      packPiece(out, piece, 'centroid');
    }
    out.addStringAttrib('prim', 'name').data = names;
    return out;
  },
});

registerShelfTool({ shelf: 'Modify', label: 'Pack', icon: 'pack', requires: 'sop/pack', run: (app) => void appendToObject(app, 'pack') });
registerShelfTool({ shelf: 'Modify', label: 'Unpack', icon: 'pack', requires: 'sop/unpack', run: (app) => void appendToObject(app, 'unpack') });
