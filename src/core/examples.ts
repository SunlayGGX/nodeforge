import type { Node, ParmValue, Scene } from './scene.ts';

/** A SOP network spec: inputs refer to other spec keys ("key" or "key:outputIndex"). Last spec is displayed. */
export type Spec = { type: string; x: number; y: number; parms?: Record<string, ParmValue>; inputs?: string[] };

/** Creates /obj/<objName> (a Geometry object) and builds a SOP network inside it. */
export function buildObject(scene: Scene, objName: string, specs: Record<string, Spec>, objParms: Record<string, ParmValue> = {}, at = { x: 0, y: 0 }): Node {
  const obj = scene.obj.add('geo', { name: objName, x: at.x, y: at.y, parms: objParms });
  const net = obj.net!;
  const nodes: Record<string, Node> = {};
  for (const [name, s] of Object.entries(specs)) nodes[name] = net.add(s.type, { name, x: s.x, y: s.y, parms: s.parms });
  for (const [name, s] of Object.entries(specs))
    s.inputs?.forEach((src, i) => {
      if (!src) return;
      const [key, out] = src.split(':');
      net.connect(nodes[key], nodes[name], i, +(out ?? 0));
    });
  net.setDisplay(nodes[Object.keys(specs).at(-1)!]);
  return obj;
}

export const examples: Record<string, (s: Scene) => void> = {
  'Terrain with scattered copies': (s) =>
    buildObject(s, 'terrain', {
      grid1: { type: 'grid', x: 0, y: 0, parms: { size: [12, 12], rows: 60, cols: 60 } },
      mountain1: { type: 'mountain', x: 0, y: 70, parms: { height: 1.2, elementsize: 4, offset: [0, 0, '$F * 0.01'] }, inputs: ['grid1'] },
      height_color: {
        type: 'attribwrangle', x: 0, y: 140, inputs: ['mountain1'],
        parms: { snippet: '// color by height\n@Cd = [fit(@P.y, -1, 1, 0.15, 0.6), fit(@P.y, -1, 1, 0.3, 0.85), 0.25];' },
      },
      scatter1: { type: 'scatter', x: 180, y: 210, parms: { npts: 150 }, inputs: ['height_color'] },
      color1: { type: 'color', x: 180, y: 280, parms: { colortype: 'random' }, inputs: ['scatter1'] },
      sphere1: { type: 'sphere', x: 360, y: 280, parms: { rad: [0.12, 0.12, 0.12], rows: 8, cols: 12 } },
      copytopoints1: { type: 'copytopoints', x: 270, y: 350, inputs: ['sphere1', 'color1'] },
      merge1: { type: 'merge', x: 90, y: 420, inputs: ['height_color', 'copytopoints1'] },
      OUT: { type: 'null', x: 90, y: 490, inputs: ['merge1'] },
    }),

  'Particle fountain': (s) =>
    buildObject(s, 'fountain', {
      emitter: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.2, 0.2, 0.2], rows: 6, cols: 8 } },
      popnet1: { type: 'popnet', x: 0, y: 70, parms: { birthrate: 30, vel: [0, 7, 0], spread: 2.5, life: 3, turb: 4 }, inputs: ['emitter'] },
      age_color: {
        type: 'attribwrangle', x: 0, y: 140, inputs: ['popnet1'],
        parms: { snippet: 'float t = @age / @life;\n@Cd = set(1, fit(t, 0, 1, 0.9, 0.1), 0.15);\nf@pscale = fit(t, 0, 1, 1, 0.3);' },
      },
      box1: { type: 'box', x: 200, y: 140, parms: { size: [0.08, 0.08, 0.08] } },
      copytopoints1: { type: 'copytopoints', x: 100, y: 210, parms: { usenormal: false }, inputs: ['box1', 'age_color'] },
      ground: { type: 'grid', x: 280, y: 210, parms: { rows: 2, cols: 2 } },
      merge1: { type: 'merge', x: 150, y: 280, inputs: ['copytopoints1', 'ground'] },
    }),

  'Extrude + subdivide': (s) =>
    buildObject(s, 'hardsurface', {
      box1: { type: 'box', x: 0, y: 0 },
      polyextrude1: { type: 'polyextrude', x: 0, y: 70, parms: { dist: 0.35, inset: 0.15 }, inputs: ['box1'] },
      color1: { type: 'color', x: 0, y: 140, parms: { class: 'prim', colortype: 'random', seed: 4 }, inputs: ['polyextrude1'] },
      subdivide1: { type: 'subdivide', x: 0, y: 210, parms: { iterations: 2 }, inputs: ['color1'] },
      transform1: { type: 'xform', x: 0, y: 280, parms: { r: [0, '$F * 2', 0], t: [0, 1, 0] }, inputs: ['subdivide1'] },
    }),

  'Vellum cloth on sphere': (s) =>
    buildObject(s, 'cloth', {
      grid1: { type: 'grid', x: 0, y: 0, parms: { size: [2.4, 2.4], rows: 24, cols: 24, t: [0, 1.6, 0] } },
      sphere1: { type: 'sphere', x: 180, y: 0, parms: { rad: [0.6, 0.6, 0.6], t: [0, 0.7, 0] } },
      vellumsolver1: { type: 'vellumsolver', x: 0, y: 70, inputs: ['grid1', 'sphere1'] },
      merge1: { type: 'merge', x: 90, y: 140, inputs: ['vellumsolver1', 'sphere1'] },
    }),

  'RBD destruction': (s) =>
    buildObject(s, 'destruction', {
      box1: { type: 'box', x: 0, y: 0, parms: { size: [1.2, 1.2, 1.2], t: [0, 1.4, 0], r: [0, 0, 0] } },
      scatter1: { type: 'scatter', x: 180, y: 70, parms: { npts: 14, seed: 2 }, inputs: ['box1'] },
      voronoifracture1: { type: 'voronoifracture', x: 0, y: 140, inputs: ['box1', 'scatter1'] },
      color1: { type: 'color', x: 0, y: 210, parms: { class: 'prim', colortype: 'random' }, inputs: ['voronoifracture1'] },
      rbdbulletsolver1: { type: 'rbdbulletsolver', x: 0, y: 280, inputs: ['color1'] },
    }),

  'FLIP tank': (s) =>
    buildObject(s, 'fliptank', {
      source: { type: 'box', x: 0, y: 0, parms: { size: [0.8, 1.2, 1.6], t: [-0.55, 0.65, 0] } },
      flipsolver1: { type: 'flipsolver', x: 0, y: 70, parms: { size: [2, 2, 1.6], particlesep: 0.06 }, inputs: ['source'] },
      surface: { type: 'particlefluidsurface', x: 0, y: 140, inputs: ['flipsolver1'] },
      color1: { type: 'color', x: 0, y: 210, parms: { color: [0.25, 0.5, 0.95] }, inputs: ['surface'] },
    }),

  'Ocean waves': (s) =>
    buildObject(s, 'ocean', {
      grid: { type: 'grid', x: 0, y: 0, parms: { size: [50, 50], rows: 120, cols: 120 } },
      spectrum: { type: 'oceanspectrum', x: 180, y: 0 },
      evaluate: { type: 'oceanevaluate', x: 0, y: 70, inputs: ['grid', 'spectrum'] },
      foam: { type: 'attribwrangle', x: 0, y: 140, inputs: ['evaluate'], parms: { snippet: '// whitecaps from the cusp attribute\nfloat f = clamp(@cusp * 2, 0, 1);\n@Cd = lerp({0.05, 0.25, 0.4}, {0.9, 0.95, 1}, f);' } },
    }),

  'Wrangle ripple': (s) =>
    buildObject(s, 'ripple', {
      grid1: { type: 'grid', x: 0, y: 0, parms: { rows: 80, cols: 80 } },
      ripple: {
        type: 'attribwrangle', x: 0, y: 70, inputs: ['grid1'],
        parms: { snippet: 'float d = length(@P);\n@P.y = sin(d * 2 - @Frame * 0.2) * 0.4 / (1 + d * 0.3);\n@Cd = set(0.1, 0.45 + @P.y, 0.9);' },
      },
    }),
};
