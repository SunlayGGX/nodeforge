// UI extensions of the io pack: File > Import Geometry… / Export Geometry…, and an FBX Character shelf tool.
import type { App } from '../../app.ts';
import { geometryWriters, writeGeometryFile } from '../../core/fileio.ts';
import type { Node } from '../../core/scene.ts';
import { formDialog } from '../dialog.ts';
import { download, pickFile } from '../dom.ts';
import { menuContributions } from '../shell.ts';
import { createSop, registerShelfTool } from '../shelf_registry.ts';

// same rule as the parameter editor's file parms: binary files are stored as data URLs
const BINARY = /\.(fbx|abc|glb|stl|ply|bgeo)$/i;
const IMPORTS = '.obj,.ply,.stl,.gltf,.glb,.fbx,.geo,.abc';

const readFile = (f: File): Promise<string> =>
  BINARY.test(f.name)
    ? new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(r.error);
      r.readAsDataURL(f);
    })
    : f.text();

async function importGeometry(app: App) {
  const f = await pickFile(IMPORTS);
  if (!f) return;
  const name = f.name.replace(/\.\w+$/, '').replace(/\W/g, '_') || 'import';
  const obj = app.scene.obj.add('geo', { name }), abc = /\.abc$/i.test(f.name);
  // Alembic gets the frame-aware Alembic SOP; everything else the File SOP
  obj.net!.add(abc ? 'alembic' : 'file', { name: abc ? 'alembic1' : 'file1', parms: { [abc ? 'fileName' : 'file']: await readFile(f) } });
  app.setCwd(app.scene.obj);
  app.select([obj]);
  app.changed();
  app.status(`Imported ${f.name}`);
}

/** The display SOP of the current SOP network, or of the selected geometry object. */
function displaySop(app: App): Node | null {
  const n = app.current, net = app.cwd.context === 'sop' ? app.cwd : n?.net?.context === 'sop' ? n.net : null;
  return net?.displayNode() ?? null;
}

async function exportGeometry(app: App) {
  const sop = displaySop(app);
  if (!sop) throw new Error('Go inside a geometry object, or select one, to export its display SOP');
  const formats = ['From file extension', ...geometryWriters.map((w) => `${w.label} (.${w.ext})`)];
  const r = await formDialog('Export Geometry', [
    { name: 'file', label: 'File name', value: `${sop.parent?.owner.name ?? sop.name}.glb` },
    { name: 'format', label: 'Format', type: 'select', options: formats, value: formats[0] },
  ], 'Export', `Writes ${sop.path()}.`);
  if (!r) return;
  const w = geometryWriters[formats.indexOf(r.format) - 1], geo = app.scene.cook(sop);
  const name = w ? r.file.replace(/(\.\w+)?$/, '.' + w.ext) : r.file, data = w ? w.write(geo) : writeGeometryFile(name, geo);
  download(name, typeof data === 'string' ? data : new Blob([data as Uint8Array<ArrayBuffer>]));
  app.status(`Exported ${name}`);
}

const safely = (app: App, f: (app: App) => Promise<void>) => () => void f(app).catch((e) => app.status(e instanceof Error ? e.message : String(e), 'error'));
menuContributions.File.push((app) => [
  { label: 'Import Geometry…', action: safely(app, importGeometry) },
  { label: 'Export Geometry…', action: safely(app, exportGeometry) },
]);

registerShelfTool({ shelf: 'Characters', label: 'FBX Character', icon: 'file', requires: 'sop/fbxcharacterimport', run: (app) => void createSop(app, 'fbxcharacterimport') });
