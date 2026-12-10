// Scene View look: gradient backgrounds, reference images, construction-plane grids and the ambient occlusion pass.
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';

/** Background presets: [top, bottom] colours. */
export const BACKGROUNDS: Record<string, [string, string]> = {
  'Gradient dark': ['#2b2d30', '#63676c'],
  'Gradient light': ['#8c9096', '#d2d4d7'],
  'Solid grey': ['#3a3a3a', '#3a3a3a'],
  Black: ['#000000', '#000000'],
};

/** The gradient, with an optional reference image fitted (letterboxed) on top, as a w x h texture. */
export function gradientTexture([top, bottom]: [string, string], img?: HTMLImageElement, w = 2, h = 256): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const gr = g.createLinearGradient(0, 0, 0, h);
  gr.addColorStop(0, top);
  gr.addColorStop(1, bottom);
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h);
  if (img?.width) {
    const s = Math.min(w / img.width, h / img.height), iw = img.width * s, ih = img.height * s;
    g.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const images = new Map<string, HTMLImageElement>();
/** Decoded image of a data URL (cached; `ready` runs once it has loaded). */
export function imageOf(url: string, ready: () => void): HTMLImageElement {
  let img = images.get(url);
  if (!img) {
    images.set(url, (img = new Image()));
    img.onload = ready;
    img.src = url;
  }
  return img;
}

/** Reads an image file, scaled down to at most `max` px, as a JPEG data URL (it is saved inside the scene). */
export async function imageFileURL(file: File, max = 1600): Promise<string> {
  const bmp = await createImageBitmap(file), s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * s));
  c.height = Math.max(1, Math.round(bmp.height * s));
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.toDataURL('image/jpeg', 0.85);
}

/** Ambient occlusion for one view: scene → GTAO → output (colour space), drawn into the renderer's current viewport. */
export class AOView {
  private composer: EffectComposer;
  private pass: RenderPass;
  private gtao: GTAOPass;
  private size = '';
  constructor(r: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera) {
    this.composer = new EffectComposer(r, new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, samples: 4 })); // MSAA keeps wires smooth
    this.pass = new RenderPass(scene, cam);
    this.gtao = new GTAOPass(scene, cam, 2, 2);
    this.composer.addPass(this.pass);
    this.composer.addPass(this.gtao);
    this.composer.addPass(new OutputPass());
  }
  /** `radius`: occlusion distance in world units. */
  render(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera, w: number, h: number, radius: number): void {
    const key = `${w}x${h}x${devicePixelRatio}`;
    if (key !== this.size) {
      this.composer.setPixelRatio(devicePixelRatio);
      this.composer.setSize(w, h);
      this.size = key;
    }
    const persp = cam instanceof THREE.PerspectiveCamera ? 1 : 0;
    if (this.gtao.gtaoMaterial.defines.PERSPECTIVE_CAMERA !== persp) (this.gtao.gtaoMaterial.defines.PERSPECTIVE_CAMERA = persp), (this.gtao.gtaoMaterial.needsUpdate = true);
    this.pass.camera = this.gtao.camera = cam;
    this.gtao.updateGtaoMaterial({ radius, thickness: radius });
    this.composer.render();
  }
  dispose(): void {
    this.composer.dispose();
    this.gtao.dispose();
  }
}

export type Plane = 'xz' | 'xy' | 'yz';
const rgb = (css: string) => new THREE.Color(css).toArray(); // css (sRGB) → linear vertex colour
const AXIS = { x: rgb('#c8433d'), y: rgb('#4fae4a'), z: rgb('#4a6fd0') };

/** Grid on a construction plane: `size` wide, lines every `spacing`, brighter every 5th line, axis lines in red/green/blue. */
export function makeGrid(plane: Plane, size: number, spacing: number, light: boolean): THREE.LineSegments {
  const half = size / 2, n = Math.max(1, Math.min(1000, Math.round(half / spacing)));
  const [ua, va] = plane === 'xz' ? (['x', 'z'] as const) : plane === 'xy' ? (['x', 'y'] as const) : (['z', 'y'] as const);
  const minor = rgb(light ? '#a9acb0' : '#55585c'), major = rgb(light ? '#8e9196' : '#6c7075');
  const pos: number[] = [], col: number[] = [];
  const put = (u: number, v: number) => {
    const p = { x: 0, y: 0, z: 0 };
    p[ua] = u, p[va] = v;
    pos.push(p.x, p.y, p.z);
  };
  for (let i = -n; i <= n; i++) {
    const t = i * spacing, g = i % 5 ? minor : major;
    const cu = i === 0 ? AXIS[va] : g, cv = i === 0 ? AXIS[ua] : g;
    put(t, -half), put(t, half), col.push(...cu, ...cu); // line along v at u = t (the v axis when t = 0)
    put(-half, t), put(half, t), col.push(...cv, ...cv);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const grid = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false }));
  grid.renderOrder = -1;
  return grid;
}
