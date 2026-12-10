// Node pack: tools, a procedural game-dev and environment toolkit (Tab menu "Tools"). The SOPs live in src/tools/*;
// this file adds their icons, shelf tools and example scenes.
import '../tools/gen.ts';
import '../tools/mesh.ts';
import '../tools/anim.ts';
import { buildObject, examples } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, createSop, registerShelfTool } from '../ui/shelf_registry.ts';

const GEN = '#8fc4ff', MOD = '#ffd27a', ATTR = '#9df0a6';
const ICONS: [string, string, string][] = [
  ['treegen', '<path d="M12 21v-8M12 14l-3-3M12 16l3-3"/><circle cx="12" cy="8" r="5"/>', GEN],
  ['rockgen', '<path d="M3 17l3-7 6-4 6 3 3 8z"/><path d="M6 10l5 3 7-4M11 13l1 4"/>', GEN],
  ['buildinggen', '<path d="M5 21V7l7-3 7 3v14z"/><path d="M8 10h2M14 10h2M8 14h2M14 14h2M11 21v-3h2v3"/>', GEN],
  ['lotsubdivision', '<rect x="3" y="3" width="18" height="18"/><path d="M11 3v18M11 12h10M3 9h8"/>', GEN],
  ['roadgen', '<path d="M8 21L11 3M16 21L13 3"/><path d="M12 6v2M12 11v2M12 16v2"/>', GEN],
  ['cablegen', '<path d="M4 4v17M20 4v17"/><path d="M4 7q8 10 16 0"/>', GEN],
  ['edgedamage', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M11 4.5l1 2-2 1 1 2M20 11l-2 1 1 2"/>', MOD],
  ['thicken', '<path d="M3 10l9-4 9 4M3 14l9-4 9 4M3 10v4M21 10v4"/>', MOD],
  ['curvature', '<path d="M3 18C6 6 18 6 21 18"/><path d="M12 9V4M8 10L6 7M16 10l2-3"/>', ATTR],
  ['occlusion', '<path d="M3 20h18"/><rect x="8" y="7" width="8" height="6"/><path d="M6 20l2-4M10 20l1-4M14 20l-1-4M18 20l-2-4" stroke-dasharray="1.5 1.5"/>', ATTR],
  ['lodcreate', '<path d="M2 16l5-9 5 9z"/><path d="M13 16l3-5 3 5z"/><circle cx="21.5" cy="15" r="1"/>', MOD],
  ['autouv', '<rect x="4" y="4" width="7" height="7"/><rect x="13" y="4" width="7" height="5"/><rect x="4" y="13" width="5" height="7"/><rect x="11" y="13" width="9" height="7"/>', ATTR],
  ['voxelmesh', '<path d="M4 20v-8h6V6h6v6h4v8z"/><path d="M10 12v8M16 12v8M10 12h6"/>', MOD],
  ['quadrangulate', '<rect x="4" y="4" width="16" height="16"/><path d="M4 4l16 16" stroke-dasharray="2 2"/>', MOD],
  ['colorgradient', '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 4v16M12 4v16M16 4v16" stroke-opacity=".6"/>', ATTR],
  ['instancebyattrib', '<circle cx="5" cy="18" r="2"/><rect x="10" y="16" width="4" height="4"/><path d="M19 16l2 4h-4z"/><path d="M5 13V6M12 13V6M19 13V6"/>', MOD],
  ['meshtiler', '<path d="M3 17c5-8 13-8 18 0"/><path d="M5 14l2 2M9 11l1 3M14 11l-1 3M18 13l-2 2"/>', MOD],
  ['scatteralongcurve', '<path d="M3 18C8 4 16 20 21 6"/><circle cx="6" cy="12" r="1.4"/><circle cx="11" cy="11" r="1.4"/><circle cx="16" cy="13" r="1.4"/>', MOD],
  ['makeloop', '<path d="M17 7a7 7 0 1 0 2 5"/><path d="M19 3v4h-4"/>', MOD],
  ['vat', '<rect x="4" y="4" width="16" height="16"/><path d="M4 9h16M4 14h16M9 4v16M14 4v16"/>', ATTR],
  ['flowmap', '<path d="M3 8c4-3 8 3 12 0s4-2 6-1M3 14c4-3 8 3 12 0s4-2 6-1"/><path d="M17 17l3 2-3 2"/>', ATTR],
];
for (const [name, svg, color] of ICONS) registerIcon(name, svg, color);

const shelf = (name: string, label: string, type: string, create = false) =>
  registerShelfTool({ shelf: name, label, icon: type, requires: 'sop/' + type, run: (app) => void (create ? createSop(app, type) : appendToObject(app, type)) });
shelf('Create', 'Tree Generator', 'treegen', true);
shelf('Create', 'Rock Generator', 'rockgen', true);
shelf('Create', 'Building Generator', 'buildinggen', true);
shelf('Model', 'Lot Subdivision', 'lotsubdivision');
shelf('Model', 'Edge Damage', 'edgedamage');
shelf('Model', 'Thicken', 'thicken');
shelf('Model', 'Voxel Mesh', 'voxelmesh');
shelf('Model', 'Mesh Tiler', 'meshtiler');
shelf('Model', 'Scatter Along Curve', 'scatteralongcurve');
shelf('Model', 'Cable Generator', 'cablegen');
shelf('Model', 'Instance by Attribute', 'instancebyattrib');
shelf('Polygon', 'Quadrangulate', 'quadrangulate');
shelf('Polygon', 'LOD Create', 'lodcreate');
shelf('Texture', 'Auto UV', 'autouv');
shelf('Texture', 'Occlusion', 'occlusion');
shelf('Texture', 'Curvature', 'curvature');
shelf('Texture', 'Color Gradient', 'colorgradient');
shelf('Texture', 'Flow Map', 'flowmap');
shelf('Texture', 'Vertex Animation Texture', 'vat');
shelf('Terrain FX', 'Road Generator', 'roadgen');
shelf('Modify', 'Make Loop', 'makeloop');

examples['Procedural tree'] = (s) =>
  buildObject(s, 'tree', {
    treegen1: { type: 'treegen', x: 0, y: 0, parms: { seed: 4 } },
    ground: { type: 'grid', x: 200, y: 0, parms: { size: [9, 9], rows: 2, cols: 2 } },
    ground_color: { type: 'color', x: 200, y: 70, parms: { color: [0.3, 0.4, 0.2] }, inputs: ['ground'] },
    merge1: { type: 'merge', x: 100, y: 140, inputs: ['treegen1', 'ground_color'] },
  });

examples['Building generator'] = (s) =>
  buildObject(s, 'city_block', {
    block: { type: 'grid', x: 0, y: 0, parms: { size: [64, 44], rows: 2, cols: 2 } },
    lots: { type: 'lotsubdivision', x: 0, y: 70, parms: { minarea: 160, gap: 6, seed: 2 }, inputs: ['block'] },
    buildings: { type: 'buildinggen', x: 0, y: 140, parms: { inset: 1.5, minfloors: 2, maxfloors: 7, seed: 3 }, inputs: ['lots'] },
    sidewalks: { type: 'color', x: 200, y: 140, parms: { color: [0.62, 0.6, 0.56] }, inputs: ['lots'] },
    street: { type: 'grid', x: 400, y: 70, parms: { size: [64, 44], rows: 2, cols: 2, t: [0, -0.05, 0] } },
    street_color: { type: 'color', x: 400, y: 140, parms: { color: [0.2, 0.2, 0.22] }, inputs: ['street'] },
    merge1: { type: 'merge', x: 200, y: 220, inputs: ['buildings', 'sidewalks', 'street_color'] },
  });

examples['Game asset tools'] = (s) =>
  buildObject(s, 'game_asset', {
    rock: { type: 'rockgen', x: 0, y: 0, parms: { seed: 5, points: 12, bevel: 0, smooth: 0, noiseamp: 0.02, t: [0, 0.35, 0] } },
    damage: { type: 'edgedamage', x: 0, y: 70, parms: { angle: 25, size: 0.1, density: 0.8, seed: 2 }, inputs: ['rock'] },
    tint: { type: 'colorgradient', x: 0, y: 140, parms: { axis: 'y', ramp: { color: true, keys: [{ t: 0, v: [0.32, 0.3, 0.28] }, { t: 1, v: [0.66, 0.63, 0.58] }] } }, inputs: ['damage'] },
    uv: { type: 'autouv', x: 0, y: 210, inputs: ['tint'] },
    bake_ao: { type: 'occlusion', x: 0, y: 280, parms: { class: 'vertex', samples: 24, tocd: true }, inputs: ['uv'] },
    lods: { type: 'lodcreate', x: 0, y: 350, parms: { levels: 3, ratio: 0.45 }, inputs: ['bake_ao'] },
  });
