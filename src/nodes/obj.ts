// Object-level (/obj) node types: containers with transforms.
import { defineNode, P, type ParmDef } from '../core/scene.ts';

const xform = (folder = 'Transform'): ParmDef[] => [
  P.menu('xOrd', 'Transform Order', ['srt'], { folder, menuLabels: ['Scale Rot Trans'] }),
  P.vec3('t', 'Translate', [0, 0, 0], { folder }),
  P.vec3('r', 'Rotate', [0, 0, 0], { folder }),
  P.vec3('s', 'Scale', [1, 1, 1], { folder }),
  P.float('scale', 'Uniform Scale', 1, { folder }),
  P.vec3('p', 'Pivot Translate', [0, 0, 0], { folder }),
];

defineNode({
  context: 'obj', type: 'geo', label: 'Geometry', category: 'Objects', inputs: 1, inputLabels: ['Parent'],
  parms: [...xform(), P.toggle('tdisplay', 'Display', true, { folder: 'Render' }), P.path('shop_materialpath', 'Material', '', { folder: 'Render' })],
  childContext: 'sop', icon: 'geo',
  help: 'Container object for a geometry (SOP) network. The displayed SOP node defines what the object shows and renders.',
});

defineNode({
  context: 'obj', type: 'null', label: 'Null', category: 'Objects', inputs: 1, inputLabels: ['Parent'],
  parms: [...xform(), P.float('geoscale', 'Control Scale', 1, { folder: 'Misc' })], icon: 'null',
  help: 'An empty transform, used as a parent or a control.',
});

defineNode({
  context: 'obj', type: 'subnet', label: 'Subnetwork', category: 'Objects', inputs: 1, inputLabels: ['Parent'],
  parms: xform(), childContext: 'obj', icon: 'subnet',
  help: 'Groups objects; its transform applies to everything inside.',
});

defineNode({
  context: 'obj', type: 'cam', label: 'Camera', category: 'Lights and Cameras', inputs: 1, inputLabels: ['Parent'],
  parms: [
    ...xform(),
    P.int('resx', 'Resolution X', 1280, { folder: 'View' }), P.int('resy', 'Resolution Y', 720, { folder: 'View' }),
    P.menu('projection', 'Projection', ['perspective', 'ortho'], { folder: 'View' }),
    P.float('focal', 'Focal Length (mm)', 50, { folder: 'View' }), P.float('aperture', 'Aperture (mm)', 41.4214, { folder: 'View' }),
    P.float('orthowidth', 'Ortho Width', 2, { folder: 'View', hideWhen: (p) => p.projection !== 'ortho' }),
    P.float('near', 'Near Clipping', 0.01, { folder: 'View' }), P.float('far', 'Far Clipping', 10000, { folder: 'View' }),
    P.float('fstop', 'F-Stop', 5.6, { folder: 'Sampling' }), P.float('focus', 'Focus Distance', 5, { folder: 'Sampling' }),
  ],
  icon: 'cam',
  help: 'A camera. Look through it in the Scene View; renderers use its resolution and focal length.',
});

defineNode({
  context: 'obj', type: 'hlight', label: 'Light', category: 'Lights and Cameras', inputs: 1, inputLabels: ['Parent'],
  parms: [
    ...xform(),
    P.menu('light_type', 'Light Type', ['point', 'distant', 'spot', 'area', 'sun'], { folder: 'Light', menuLabels: ['Point', 'Distant', 'Spot', 'Area', 'Sun'] }),
    P.color('light_color', 'Color', [1, 1, 1], { folder: 'Light' }),
    P.float('light_intensity', 'Intensity', 1, { folder: 'Light' }),
    P.float('light_exposure', 'Exposure', 0, { folder: 'Light' }),
    P.vec2('areasize', 'Area Size', [1, 1], { folder: 'Light', hideWhen: (p) => p.light_type !== 'area' }),
    P.float('coneangle', 'Cone Angle', 45, { folder: 'Light', hideWhen: (p) => p.light_type !== 'spot' }),
    P.toggle('shadow', 'Shadows', true, { folder: 'Shadow' }),
  ],
  icon: 'light',
  help: 'Light source for the renderer and the viewport (when "Use scene lights" is on). Lights point down their -Z axis.',
});

defineNode({
  context: 'obj', type: 'envlight', label: 'Environment Light', category: 'Lights and Cameras', inputs: 1, inputLabels: ['Parent'],
  parms: [...xform(), P.color('light_color', 'Color', [1, 1, 1], { folder: 'Light' }), P.float('light_intensity', 'Intensity', 1, { folder: 'Light' }), P.file('env_map', 'Environment Map', '', { folder: 'Light' })],
  icon: 'envlight',
  help: 'Uniform (or image-based) sky lighting.',
});
