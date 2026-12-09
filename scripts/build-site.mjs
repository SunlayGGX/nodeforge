// Builds the static download site into release/site: the landing page (site/index.html with placeholders filled),
// the icon, screenshots (site/shots/*.png, captions in site/shots.json) and the browser version of the app in app/.
// Usage: node scripts/build-site.mjs   (run scripts/package-win.mjs first so the MSI size is known)
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const msiName = `Nodeforge-${pkg.version}-x64.msi`;
const msiPath = `release/${msiName}`;
if (!existsSync(msiPath)) throw new Error(`${msiPath} is missing: run node scripts/package-win.mjs first`);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const features = [
  ['Node networks', 'Houdini-style contexts (OBJ, SOP, VOP, DOP, LOP, MAT, COP, CHOP, TOP, ROP), subnetworks, digital assets, expressions and keyframes.'],
  ['Procedural modeling', 'Hundreds of geometry nodes: booleans, fracture, remesh, sweeps, NURBS, UV unwrap and layout, packed primitives, groups and attributes.'],
  ['VEX wrangles', 'Write VEX over points, vertices or primitives: @attributes, vectors, matrices, arrays and 235 built-in functions.'],
  ['Simulation', 'Particles, Vellum cloth and hair, rigid bodies, FLIP fluids, pyro smoke and fire, MPM snow and sand, ocean spectra.'],
  ['Terrain and volumes', 'Heightfields with noise, erosion and masks; volume and SDF tools; scattering by mask.'],
  ['Characters and crowds', 'Skeletons, capture and skinning, IK, motion clips and crowds of agents with steering.'],
  ['USD-style stage', 'Lay out scenes as a prim hierarchy with materials, lights and cameras; export .usda.'],
  ['Path-traced rendering', 'Progressive GPU and CPU path tracing with physically based materials, lights, volumes and denoising.'],
  ['Familiar interface', 'Dark desktop with shelves, tabbed panes, network editor, parameter editor, spreadsheet and animation editor.'],
];
const shots = existsSync('site/shots.json') ? JSON.parse(readFileSync('site/shots.json', 'utf8')) : [];

let html = readFileSync('site/index.html', 'utf8')
  .replaceAll('{{VERSION}}', pkg.version)
  .replaceAll('{{MSI_NAME}}', msiName)
  .replaceAll('{{MSI_SIZE}}', `${Math.round(statSync(msiPath).size / 1048576)} MB`)
  .replace('{{FEATURE_CARDS}}', features.map(([t, d]) => `<div class="card"><h3>${esc(t)}</h3><p>${esc(d)}</p></div>`).join('\n      '))
  .replace('{{GALLERY}}', shots.map((s) => `<figure><img class="shot" src="shots/${esc(s.file)}" alt="${esc(s.caption)}" loading="lazy"><figcaption>${esc(s.caption)}</figcaption></figure>`).join('\n      '));

rmSync('release/site', { recursive: true, force: true });
execFileSync('npx', ['vite', 'build', '--base', './', '--outDir', 'release/site/app', '--emptyOutDir'], { stdio: 'inherit', shell: process.platform === 'win32' });
mkdirSync('release/site/shots', { recursive: true });
writeFileSync('release/site/index.html', html);
writeFileSync('release/site/.nojekyll', ''); // serve files as-is (no Jekyll processing)
cpSync('build/icon.png', 'release/site/icon.png');
if (existsSync('site/shots')) cpSync('site/shots', 'release/site/shots', { recursive: true });
console.log('release/site ready');
