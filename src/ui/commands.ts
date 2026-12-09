import type { App } from '../app.ts';
import { Geometry } from '../core/geometry.ts';
import { examples } from '../core/examples.ts';
import { toOBJ } from '../core/obj.ts';
import { registry, type AssetDef, type Node, type SceneJSON } from '../core/scene.ts';
import { formDialog, messageDialog } from './dialog.ts';
import { download, pickFile } from './dom.ts';

const EMPTY: SceneJSON = { format: 'nodeforge', version: 2, frame: 1, fps: 24, range: [1, 240], root: { nodes: [] } };
export let currentFile = 'untitled.nfscene';

/** Geometry for export: selected SOP node, or the display geometry of the selected/current object. */
function exportGeometry(app: App): { geo: Geometry; name: string } | null {
  const n = app.current;
  const sc = app.scene;
  if (n?.context === 'sop') return { geo: sc.cook(n), name: n.name };
  const obj = n?.context === 'obj' ? n : app.cwd.context === 'sop' ? app.cwd.owner : null;
  if (obj) {
    const g = sc.objectGeometry(obj);
    if (g) return { geo: g.clone().transform(sc.worldTransform(obj)), name: obj.name };
  }
  return null;
}

/** Moves the selected SOP nodes into a new subnet, rewiring around it. */
function collapseIntoSubnet(app: App): void {
  const net = app.cwd;
  const sel = app.selection.filter((n) => n.parent === net);
  if (!sel.length) throw new Error('Select nodes to collapse');
  const sc = app.scene;
  const ids = new Set(sel.map((n) => n.id));
  const x = sel.reduce((s, n) => s + n.x, 0) / sel.length, y = sel.reduce((s, n) => s + n.y, 0) / sel.length;
  const json = { nodes: sel.map((n) => sc.nodeToJSON(n)) };
  // external sources feeding the selection become subnet inputs
  const extSources: string[] = [];
  for (const n of sel) for (const s of n.inputs) if (s && !ids.has(s.split(':')[0]) && !extSources.includes(s)) extSources.push(s);
  if (extSources.length > 4) throw new Error('More than 4 external inputs');
  // the node feeding outside (or the displayed one) becomes the output
  const outsideReaders = net.list().filter((n) => !ids.has(n.id));
  const feeder = sel.find((s) => outsideReaders.some((o) => o.inputs.some((i) => i?.split(':')[0] === s.id))) ?? sel.find((s) => s.flags.display) ?? sel.at(-1)!;
  const wasDisplay = sel.some((s) => s.flags.display);
  const sub = net.add('subnet', { x, y });
  const inner = sub.net!;
  for (const n of inner.list()) inner.remove(n);
  const created = sc.loadNetwork(inner, json, true);
  const map = new Map(sel.map((n, i) => [n.id, created[i]]));
  extSources.forEach((src, k) => {
    const si = inner.add('subinput', { name: `input${k + 1}`, parms: { input: k }, x: x + k * 150, y: y - 120 });
    sel.forEach((n) => n.inputs.forEach((s, i) => { if (s === src) inner.connect(si, map.get(n.id)!, i); }));
    const [sid, out] = src.split(':');
    net.connect(sc.nodesById.get(sid)!, sub, k, +(out ?? 0));
  });
  const out = inner.add('output', { name: 'output0', x: map.get(feeder.id)!.x, y: map.get(feeder.id)!.y + 80 });
  inner.connect(map.get(feeder.id)!, out, 0);
  inner.setDisplay(out);
  for (const o of outsideReaders) o.inputs = o.inputs.map((s) => (s && s.split(':')[0] === feeder.id ? sub.id : s));
  for (const n of sel) net.remove(n);
  if (wasDisplay) net.setDisplay(sub);
  app.select([sub]);
  app.changed();
}

export function registerCommands(app: App): void {
  const cmd = (id: string, label: string, run: (app: App) => void | Promise<void>, key?: string) => app.command({ id, label, run, key });

  cmd('file.new', 'New', (a) => { a.load(EMPTY, 'New scene (Ctrl+Z to undo)'); currentFile = 'untitled.nfscene'; document.title = 'Nodeforge'; }, 'Ctrl+N');
  cmd('file.open', 'Open…', async (a) => {
    const f = await pickFile('.nfscene,.json');
    if (!f) return;
    a.load(JSON.parse(await f.text()), `Opened ${f.name}`);
    currentFile = f.name;
    document.title = `Nodeforge – ${f.name}`;
  }, 'Ctrl+O');
  cmd('file.merge', 'Merge…', async (a) => {
    const f = await pickFile('.nfscene,.json');
    if (!f) return;
    const j = JSON.parse(await f.text()) as SceneJSON;
    for (const asset of j.assets ?? []) a.scene.installAsset(asset);
    const objMgr = j.root?.nodes?.find((n) => n.name === 'obj');
    if (!objMgr?.children) throw new Error('No /obj network in file');
    const nodes = a.scene.loadNetwork(a.scene.obj, objMgr.children, true);
    a.setCwd(a.scene.obj);
    a.select(nodes);
    a.changed();
    a.status(`Merged ${nodes.length} object(s) from ${f.name}`);
  });
  cmd('file.save', 'Save', (a) => { download(currentFile, JSON.stringify(a.scene.toJSON(), null, 1), 'application/json'); a.status(`Saved ${currentFile}`); }, 'Ctrl+S');
  cmd('file.saveas', 'Save As…', async (a) => {
    const r = await formDialog('Save As', [{ name: 'name', label: 'File name', value: currentFile }]);
    if (!r) return;
    currentFile = r.name.endsWith('.nfscene') || r.name.endsWith('.json') ? r.name : r.name + '.nfscene';
    document.title = `Nodeforge – ${currentFile}`;
    await a.run('file.save');
  }, 'Ctrl+Shift+S');
  cmd('file.import.obj', 'Import Geometry (OBJ)…', async (a) => {
    const f = await pickFile('.obj');
    if (!f) return;
    const name = f.name.replace(/\.\w+$/, '').replace(/\W/g, '_') || 'import';
    const obj = a.scene.obj.add('geo', { name });
    obj.net!.add('file', { name: 'file1', parms: { file: await f.text() } });
    a.setCwd(a.scene.obj);
    a.select([obj]);
    a.changed();
  });
  cmd('file.export.obj', 'Export Geometry (OBJ)…', (a) => {
    const g = exportGeometry(a);
    if (!g) throw new Error('Select a geometry object or SOP node to export');
    download(`${g.name}.obj`, toOBJ(g.geo));
  });
  for (const name of Object.keys(examples))
    cmd(`example.${name}`, name, (a) => {
      a.scene.load(EMPTY);
      examples[name](a.scene);
      a.load(a.scene.toJSON(), `Loaded example "${name}" (Ctrl+Z to undo)`);
    });

  cmd('edit.undo', 'Undo', (a) => a.undo(), 'Ctrl+Z');
  cmd('edit.redo', 'Redo', (a) => a.redo(), 'Ctrl+Y');
  cmd('node.collapse', 'Collapse Selection into Subnet', collapseIntoSubnet, 'Shift+C');

  cmd('asset.create', 'New Digital Asset From Selection…', async (a) => {
    let n: Node | null = a.current;
    if (n && !n.net) {
      collapseIntoSubnet(a);
      n = a.current;
    }
    if (!n?.net) throw new Error('Select a subnet (or nodes to collapse) first');
    const r = await formDialog('Create New Digital Asset', [
      { name: 'type', label: 'Operator Name', value: n.name.replace(/\d+$/, '') || 'my_asset' },
      { name: 'label', label: 'Operator Label', value: (n.name.replace(/\d+$/, '') || 'My Asset').replace(/_/g, ' ') },
    ], 'Accept', 'Promote parameters to the subnet first (right-click a parameter > Promote) to give the asset an interface.');
    if (!r) return;
    const def = a.scene.createAsset(n, r.type, r.label);
    a.changed();
    a.status(`Created digital asset ${def.context}/${def.type} — it is in the Tab menu under "Digital Assets"`);
  });
  cmd('asset.save', 'Save Node Type', (a) => {
    const n = a.current;
    if (!n?.def.asset) throw new Error('Select a digital asset instance');
    a.scene.saveAssetFromNode(n);
    a.changed();
    a.status(`Saved ${n.def.label} definition (version ${n.def.asset.version})`);
  });
  cmd('asset.match', 'Match Current Definition', (a) => {
    const n = a.current;
    if (!n?.def.asset) throw new Error('Select a digital asset instance');
    a.scene.matchAsset(n);
    a.changed();
  });
  cmd('asset.export', 'Export Asset Library…', (a) => {
    const list = [...a.scene.assets.values()];
    if (!list.length) throw new Error('This scene has no digital assets');
    download('assets.nfhda', JSON.stringify({ format: 'nodeforge-hda', assets: list }, null, 1), 'application/json');
  });
  cmd('asset.install', 'Install Asset Library…', async (a) => {
    const f = await pickFile('.nfhda,.json');
    if (!f) return;
    const j = JSON.parse(await f.text());
    const list: AssetDef[] = Array.isArray(j?.assets) ? j.assets : [];
    if (!list.length) throw new Error('No assets in file');
    for (const asset of list) a.scene.installAsset(asset);
    a.changed();
    a.status(`Installed ${list.length} asset(s)`);
  });
  cmd('asset.manager', 'Asset Manager…', async (a) => {
    const list = [...a.scene.assets.values()];
    await messageDialog('Asset Manager', list.length ? list.map((x) => `${x.context}/${x.type} — "${x.label}" v${x.version}`).join('\n') : 'No digital assets installed in this scene.');
  });

  cmd('help.node', 'Help for Current Node', (a) => a.emit('status', { msg: '', level: 'info', help: a.current?.type ?? null }));
  cmd('help.about', 'About Nodeforge', () => messageDialog('About Nodeforge', `A procedural node-based 3D tool inspired by Houdini's workflow. Not affiliated with SideFX.\n${registry.size} node types registered.`));
}
