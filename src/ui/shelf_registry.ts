// Shelf tools (DOM-free so node packs can register tools without pulling in UI code).
import type { App } from '../app.ts';
import { registry, defKey, type Node, type ParmValue } from '../core/scene.ts';

export type ShelfTool = {
  shelf: string;
  label: string;
  icon?: string;
  help?: string;
  /** Registry key that must exist for the tool to show (e.g. 'sop/vellumsolver'). */
  requires?: string;
  run: (app: App) => void | Promise<void>;
};

export const SHELF_SETS: string[][] = [
  ['Create', 'Modify', 'Model', 'Polygon', 'Deform', 'Texture', 'Rigging', 'Characters', 'Constraints', 'Hair Utils', 'Guide Process', 'Terrain FX', 'Simple FX', 'Cloud FX', 'Volume'],
  ['Lights and Cameras', 'Solaris', 'Collisions', 'Particles', 'Grains', 'Vellum', 'Rigid Bodies', 'Particle Fluids', 'MPM', 'Viscous Fluids', 'Oceans', 'Pyro FX', 'FEM', 'Wires', 'Crowds', 'Drive Simulation'],
];

export const shelfTools: ShelfTool[] = [];
export function registerShelfTool(t: ShelfTool): void {
  shelfTools.push(t);
}

/**
 * Houdini shelf behavior: inside a SOP network the node is added there (wired below the selected node);
 * at object level a new Geometry object "<type>_object1" is created containing the SOP.
 */
export function createSop(app: App, type: string, parms: Record<string, ParmValue> = {}, wireSelected = true): Node {
  const def = registry.get(defKey('sop', type));
  if (!def) throw new Error(`Node type sop/${type} is not available`);
  if (app.cwd.context === 'sop') {
    const sel = app.current;
    const net = app.cwd;
    const n = net.add(type, { parms, x: sel ? sel.x : 0, y: sel ? sel.y + 70 : 0 });
    if (wireSelected && sel && sel.parent === net && def.inputs > 0) {
      net.connect(sel, n, 0);
      net.setDisplay(n);
    }
    app.select([n]);
    app.changed();
    return n;
  }
  const objs = app.scene.obj;
  const obj = objs.add('geo', { name: `${type}_object1`, x: objs.list().length * 30, y: objs.list().length * 50 });
  const n = obj.net!.add(type, { parms });
  obj.net!.setDisplay(n);
  if (app.cwd !== objs) app.setCwd(objs);
  app.select([obj]);
  app.changed();
  return n;
}

/** Adds a node at /obj level (cameras, lights …). */
export function createObj(app: App, type: string, parms: Record<string, ParmValue> = {}, name?: string): Node {
  const objs = app.scene.obj;
  const n = objs.add(type, { parms, name, x: objs.list().length * 30, y: objs.list().length * 50 });
  if (app.cwd !== objs) app.setCwd(objs);
  app.select([n]);
  app.changed();
  return n;
}

/** The object node the user is working on: selected object, or the object owning the current SOP network. */
export function currentObject(app: App): Node | null {
  if (app.cwd.context === 'sop') {
    let n: Node | null = app.cwd.owner;
    while (n && n.context !== 'obj') n = n.parent?.owner ?? null;
    return n;
  }
  return app.selection.find((n) => n.net?.context === 'sop') ?? null;
}

/** Appends a SOP after the display node of the current object (used by FX shelf tools). */
export function appendToObject(app: App, type: string, parms: Record<string, ParmValue> = {}): Node {
  const obj = currentObject(app);
  if (!obj?.net) throw new Error('Select a geometry object first');
  const net = obj.net, last = net.displayNode();
  const n = net.add(type, { parms, x: last?.x ?? 0, y: (last?.y ?? 0) + 70 });
  if (last && n.def.inputs > 0) net.connect(last, n, 0);
  net.setDisplay(n);
  app.select([n].filter((x) => x.parent === app.cwd));
  app.changed();
  return n;
}

// ------------------------------------------------------------------------------- built-in tools

const prim = (label: string, type: string, icon = type, parms: Record<string, ParmValue> = {}) =>
  registerShelfTool({ shelf: 'Create', label, icon, requires: defKey('sop', type), run: (app) => void createSop(app, type, parms) });
prim('Box', 'box');
prim('Sphere', 'sphere');
prim('Tube', 'tube');
prim('Torus', 'torus');
prim('Grid', 'grid');
registerShelfTool({ shelf: 'Create', label: 'Null', icon: 'null', run: (app) => void createObj(app, 'null') });
prim('Line', 'line');
prim('Circle', 'circle');
prim('Curve', 'curve');
prim('Font', 'font');
prim('Platonic Solids', 'platonic', 'platonic');
prim('L-System', 'lsystem');
prim('Metaball', 'metaball');
prim('File', 'file');
prim('Test Geometry', 'testgeometry_teapot', 'teapot');

const light = (label: string, type: string, icon: string, parms: Record<string, ParmValue> = {}) =>
  registerShelfTool({ shelf: 'Lights and Cameras', label, icon, run: (app) => void createObj(app, type, parms, label.toLowerCase().replace(/\s+/g, '') + '1') });
light('Camera', 'cam', 'cam', { t: [0, 1.5, 8] });
light('Point Light', 'hlight', 'light', { t: [3, 4, 3], light_type: 'point', light_intensity: 20 });
light('Spot Light', 'hlight', 'spotlight', { t: [0, 5, 4], r: [-50, 0, 0], light_type: 'spot', light_intensity: 30 });
light('Area Light', 'hlight', 'arealight', { t: [0, 4, 2], r: [-60, 0, 0], light_type: 'area', light_intensity: 10 });
light('Distant Light', 'hlight', 'distantlight', { r: [-45, 30, 0], light_type: 'distant', light_intensity: 2 });
light('Sun Light', 'hlight', 'sunlight', { r: [-60, -30, 0], light_type: 'sun', light_intensity: 3 });
light('Environment Light', 'envlight', 'envlight');

registerShelfTool({
  shelf: 'Particles', label: 'Source Particle Emitter', icon: 'pop', requires: 'sop/popnet',
  run: (app) => void appendToObject(app, 'popnet', { birthrate: 40 }),
});
registerShelfTool({
  shelf: 'Modify', label: 'Transform', icon: 'xform', requires: 'sop/xform',
  run: (app) => void appendToObject(app, 'xform'),
});
registerShelfTool({
  shelf: 'Modify', label: 'Copy to Points', icon: 'copy', requires: 'sop/copytopoints',
  run: (app) => void appendToObject(app, 'copytopoints'),
});
registerShelfTool({
  shelf: 'Polygon', label: 'PolyExtrude', icon: 'polyextrude', requires: 'sop/polyextrude',
  run: (app) => void appendToObject(app, 'polyextrude'),
});
registerShelfTool({
  shelf: 'Polygon', label: 'Subdivide', icon: 'subdivide', requires: 'sop/subdivide',
  run: (app) => void appendToObject(app, 'subdivide'),
});
registerShelfTool({
  shelf: 'Deform', label: 'Mountain', icon: 'mountain', requires: 'sop/mountain',
  run: (app) => void appendToObject(app, 'mountain'),
});
