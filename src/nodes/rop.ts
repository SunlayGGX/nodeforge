// ROP context (/out): Karma renders images with the path tracer, ROP Geometry Output writes OBJ files.
import { defineNode, P, type Node, type ParmDef, type Scene } from '../core/scene.ts';
import { Geometry } from '../core/geometry.ts';
import { writeGeometryFile } from '../core/fileio.ts';
import { exportScene, type RenderScene } from '../render/scene_export.ts';
import { registerIcon } from '../ui/icons.ts';

/** engine: 'cpu' | 'xpu' (GPU, falls back to CPU); dof: camera depth of field; denoise: à-trous denoiser on the result. */
export type KarmaSettings = { camera: string; resx?: number; resy?: number; spp: number; maxDepth: number; engine?: string; dof?: boolean; denoise?: boolean };

/** Browser-side implementations, registered by src/render/client.ts and the Render View (node packs stay DOM-free). */
export const ropHooks: {
  render?: (rs: RenderScene, s: KarmaSettings) => Promise<Blob>;
  download?: (name: string, data: string | Blob) => void;
  renderView?: (s: KarmaSettings) => void;
} = {};

const MAX_FRAMES = 100;
const range: ParmDef[] = [
  P.toggle('trange', 'Render Frame Range', false),
  P.vec3('f', 'Start/End/Inc', [1, 24, 1], { hideWhen: (p) => !p.trange }),
];

function frames(scene: Scene, node: Node): number[] {
  if (!scene.parm(node, 'trange')) return [scene.frame];
  const [a, b, inc] = scene.parm(node, 'f') as number[], out: number[] = [];
  for (let f = a; f <= b; f += Math.max(1e-3, inc)) if (out.push(f) > MAX_FRAMES) throw new Error(`Frame range too long (max ${MAX_FRAMES} frames)`);
  return out;
}
const basename = (s: string, def: string) => s.split(/[\\/]/).pop() || def;
const need = <T>(f: T | undefined): T => {
  if (!f) throw new Error('Rendering needs the browser UI');
  return f;
};

export function karmaSettings(scene: Scene, node: Node, frame = scene.frame): KarmaSettings {
  const p = (n: string) => scene.parm(node, n, frame);
  const ov = p('override_res');
  return {
    camera: p('camera'), resx: ov ? p('resx') : undefined, resy: ov ? p('resy') : undefined, spp: Math.max(1, p('samples')), maxDepth: Math.max(1, p('maxdepth')),
    engine: p('engine'), dof: p('dof'), denoise: p('denoise'),
  };
}

defineNode({
  context: 'rop', type: 'karma', label: 'Karma', category: 'Render', icon: 'karma', inputs: 0,
  parms: [
    P.button('execute', 'Render to Disk'), P.button('renderview', 'Render to MPlay'),
    ...range,
    P.path('camera', 'Camera', '/obj/cam1', { folder: 'Camera' }),
    P.toggle('override_res', 'Override Camera Resolution', false, { folder: 'Camera' }),
    P.int('resx', 'Resolution X', 640, { folder: 'Camera', hideWhen: (p) => !p.override_res }),
    P.int('resy', 'Resolution Y', 360, { folder: 'Camera', hideWhen: (p) => !p.override_res }),
    P.menu('engine', 'Rendering Engine', ['xpu', 'cpu'], { folder: 'Rendering', menuLabels: ['XPU (GPU, CPU fallback)', 'CPU'] }),
    P.int('samples', 'Pixel Samples', 32, { folder: 'Rendering', min: 1, max: 1024 }),
    P.int('maxdepth', 'Max Ray Depth', 6, { folder: 'Rendering', min: 1, max: 32 }),
    P.toggle('dof', 'Enable Depth of Field', false, { folder: 'Rendering', help: "Uses the camera's F-Stop and Focus Distance" }),
    P.toggle('denoise', 'Denoise', false, { folder: 'Rendering', help: 'Edge-aware à-trous filter guided by the albedo and normal AOVs' }),
    P.string('picture', 'Output Picture', '$OS.$F4.png', { folder: 'Output', help: 'PNG file name; $F4 = zero-padded frame. Files are downloaded by the browser.' }),
  ],
  buttons: {
    async execute(node, scene) {
      const render = need(ropHooks.render), download = need(ropHooks.download);
      for (const f of frames(scene, node)) {
        const s = karmaSettings(scene, node, f);
        download(basename(scene.parm(node, 'picture', f), 'render.png'), await render(exportScene(scene, f, s), s));
      }
    },
    renderview(node, scene) {
      need(ropHooks.renderView)(karmaSettings(scene, node));
    },
  },
  help: 'Renders the scene with the built-in progressive path tracer, on the GPU (XPU, WebGL2) or on CPU workers: diffuse, GGX specular, glass, emission, area/point/spot/distant lights, environment light, fog volumes (Pyro smoke and fire), depth of field and an optional denoiser. Render to Disk renders the current frame, or the frame range, to PNG files that the browser downloads; Render to MPlay shows the render in the Render View. Resolution comes from the camera unless overridden.',
});

defineNode({
  context: 'rop', type: 'geometry', label: 'ROP Geometry Output', category: 'Export', icon: 'ropgeo', inputs: 0,
  parms: [
    P.button('execute', 'Save to Disk'),
    ...range,
    P.path('soppath', 'SOP Path', '', { help: 'A SOP node, or a geometry object (its display SOP)' }),
    P.string('sopoutput', 'Output File', '$OS.$F4.obj'),
  ],
  buttons: {
    execute(node, scene) {
      const download = need(ropHooks.download);
      for (const f of frames(scene, node)) {
        const src = scene.node(scene.parm(node, 'soppath', f), node);
        if (!src) throw new Error('SOP Path does not point to a node');
        const g = src.context === 'obj' ? scene.objectGeometry(src, f) : scene.cook(src, f);
        if (!(g instanceof Geometry)) throw new Error(`${src.path()} has no geometry`);
        const name = basename(scene.parm(node, 'sopoutput', f), 'geo.obj'), data = writeGeometryFile(name, g);
        download(name, typeof data === 'string' ? data : new Blob([data as Uint8Array<ArrayBuffer>]));
      }
    },
  },
  help: 'Writes the geometry of a SOP (or of a geometry object) to files in the format of the output extension (OBJ by default), one per frame when a frame range is set. The browser downloads the files; $F4 in the file name becomes the zero-padded frame number.',
});

registerIcon('karma', '<circle cx="12" cy="12" r="8"/><path d="M12 4l3 8-3 8M4 12h16" stroke-dasharray="2 2"/>', '#ff8fd0');
registerIcon('ropgeo', '<path d="M4 8l6-3 6 3v6l-6 3-6-3z"/><path d="M16 14h5M18 11l3 3-3 3"/>', '#ff8fd0');
