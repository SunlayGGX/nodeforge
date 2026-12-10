// Full functional pass over the packaged desktop app (or any Nodeforge.exe): every example scene over several
// frames, every desktop and pane, Python, VEX, rendering, compositing, save/load, undo/redo, dialogs, keyboard
// and mouse input. Prints one line per check and a summary; screenshots go to <outDir>.
// Usage: node scripts/full-app-test.mjs <Nodeforge.exe> <outDir>
import { _electron as electron } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, out = 'full-app-test'] = process.argv.slice(2);
if (!exe) throw new Error('usage: node scripts/full-app-test.mjs <Nodeforge.exe> <outDir>');
mkdirSync(out, { recursive: true });

const app = await electron.launch({ executablePath: exe });
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
win.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
await win.waitForFunction(() => window.nf?.app, null, { timeout: 60000 });
await win.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
// a previous run may have left unsaved changes: the startup recovery prompt is modal, so answer it first
await win.waitForTimeout(1500);
const discard = win.locator('button', { hasText: 'Discard' });
if (await discard.count()) await discard.first().click();
// the last session's desktop is restored on start; examples are checked in the Build desktop's Scene View
await win.evaluate(() => nf.layout.setDesktop('Build'));

const results = [];
let shot = 0;
const snap = (name) => win.screenshot({ path: join(out, `${String(++shot).padStart(3, '0')}_${name.replace(/[^\w-]+/g, '_')}.png`) });
async function check(name, fn) {
  const t0 = Date.now(), before = errors.length;
  let ok = true, info = '';
  try {
    info = (await fn()) ?? '';
  } catch (e) {
    ok = false;
    info = e.message.split('\n')[0];
  }
  const newErrors = errors.slice(before);
  if (newErrors.length) (ok = false), (info += ` | ${newErrors.length} page error(s): ${newErrors[0].slice(0, 200)}`);
  results.push({ name, ok, ms: Date.now() - t0, info });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${Date.now() - t0} ms)${info ? ' — ' + info : ''}`);
}
const settle = (ms = 400) => win.waitForTimeout(ms);
const nodeErrors = () => win.evaluate(() => [...nf.app.scene.walk()].filter((n) => n.error).map((n) => `${n.path()}: ${n.error}`));

// ------------------------------------------------------------------ examples
const exampleNames = await win.evaluate(() => [...nf.app.commands.keys()].filter((k) => k.startsWith('example.')).map((k) => k.slice(8)));
for (const name of exampleNames) {
  await check(`example: ${name}`, async () => {
    await win.evaluate((n) => nf.app.run('example.' + n), name);
    await settle(800);
    for (const f of [1, 12, 24]) {
      await win.evaluate((fr) => nf.app.setFrame(fr), f);
      await settle(300);
    }
    await settle(600);
    await snap('example_' + name);
    const errs = await nodeErrors();
    if (errs.length) throw new Error(`${errs.length} node error(s): ${errs.slice(0, 3).join(' ; ')}`);
    return await win.evaluate(() => `${[...nf.app.scene.walk()].length} nodes`);
  });
}

// ------------------------------------------------------------------ desktops and panes
await win.evaluate(() => nf.app.run('example.Terrain with scattered copies'));
for (const d of await win.evaluate(() => [...document.querySelectorAll('.desk-select option')].map((o) => o.value))) {
  await check(`desktop: ${d}`, async () => {
    await win.evaluate((x) => nf.layout.setDesktop(x), d);
    await settle(700);
    await snap('desktop_' + d);
  });
}
await win.evaluate(() => nf.layout.setDesktop('Build'));
const PANES = ['sceneview', 'network', 'parms', 'spreadsheet', 'help', 'renderview', 'compview', 'motionfx', 'animeditor', 'pythonshell', 'treeview', 'perfmon', 'assetbrowser', 'matpalette', 'takes', 'tasks', 'scenegraph', 'scenegraphdetails', 'uvview', 'motionmixer', 'parmspreadsheet', 'datatree', 'lightlinker'];
for (const id of PANES) {
  await check(`pane: ${id}`, async () => {
    await win.evaluate((p) => nf.layout.openTab(p), id);
    await settle(500);
  });
}
await snap('panes_opened');
await win.evaluate(() => nf.layout.setDesktop('Build'));

// ------------------------------------------------------------------ scripting
await check('python SOP (Pyodide)', async () => {
  const r = await win.evaluate(async () => {
    const sc = nf.app.scene, t0 = performance.now();
    const py = sc.obj.add('geo', { name: 'pytest' }).net.add('python', {
      parms: { python: 'import sys\ngeo = hou.pwd().geometry()\ngeo.createPoint().setPosition(hou.Vector3(1, 2, 3) * 2)\ngeo.addAttrib(hou.attribType.Global, "version", sys.version.split()[0])\n' },
    });
    for (let g = sc.cook(py); performance.now() - t0 < 90000; g = sc.cook(py)) {
      if (py.error || !py.warning) return { error: py.error, P: [...g.P], version: g.detail.version, s: ((performance.now() - t0) / 1000).toFixed(1) };
      await new Promise((res) => setTimeout(res, 250));
    }
    return { error: 'timed out' };
  });
  if (r.error || r.P.join() !== '2,4,6') throw new Error(JSON.stringify(r));
  return `Python ${r.version}, ${r.s} s`;
});
await check('python shell (typed input)', async () => {
  await win.evaluate(() => nf.layout.openTab('pythonshell'));
  await settle(500);
  const input = win.locator('textarea.py-in').first();
  await input.click();
  await input.fill('print(sum(range(10)) * 2)');
  await input.press('Enter');
  await win.waitForFunction(() => [...document.querySelectorAll('.py-log')].some((l) => l.textContent.includes('90')), null, { timeout: 60000 });
  await snap('python_shell');
  return 'printed 90';
});
await check('VEX wrangle', async () => {
  const r = await win.evaluate(() => {
    const sc = nf.app.scene, net = sc.obj.add('geo', { name: 'vextest' }).net;
    const g = net.add('grid'), w = net.add('attribwrangle', { parms: { snippet: 'float d = length(@P);\n@P.y = sin(d * 3) * 0.2;\nv@Cd = set(d, 0.5, 1 - d);\ni@group_up = @P.y > 0;' } });
    net.connect(g, w, 0);
    const geo = sc.cook(w);
    return { err: w.error, cd: !!geo.points.Cd, grp: !!geo.points['group:up'], n: geo.numPoints };
  });
  if (r.err || !r.cd || !r.grp) throw new Error(JSON.stringify(r));
  return `${r.n} points`;
});
await check('python expression language', async () => {
  const v = await win.evaluate(async () => {
    const sc = nf.app.scene, box = sc.obj.add('geo', { name: 'pyexpr' }).net.add('box');
    box.exprLang = 'python';
    sc.setParm(box, 'scale', 'hou.frame() * 2');
    sc.frame = 5;
    for (let i = 0; i < 200; i++) {
      try { return sc.parm(box, 'scale', 5); } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    return 'timeout';
  });
  if (v !== 10) throw new Error('got ' + v);
  return 'hou.frame()*2 at frame 5 = 10';
});

// ------------------------------------------------------------------ rendering and compositing
await check('render view: GPU path trace', async () => {
  await win.evaluate(() => { nf.app.run('example.Solaris stage'); });
  await settle(800);
  await win.evaluate(() => { nf.app.run('example.Terrain with scattered copies'); nf.layout.setDesktop('Lookdev'); });
  await settle(1000);
  const bar = win.locator('[aria-label=Render]').first();
  const spp = bar.locator('input[type=number]').first();
  if (await spp.count()) await spp.fill('16');
  await bar.locator('button', { hasText: 'Render' }).first().click();
  await win.waitForFunction(() => /done|failed/i.test(document.querySelector('[aria-label=Render]')?.parentElement?.textContent ?? ''), null, { timeout: 180000 });
  await settle(500);
  await snap('render_gpu');
  const txt = await win.evaluate(() => document.querySelector('[aria-label=Render]')?.parentElement?.textContent ?? '');
  if (/failed/i.test(txt)) throw new Error(txt.slice(0, 200));
  return (txt.match(/[^·]*spp[^·]*·[^·]*s/) ?? [''])[0].trim();
});
await check('composite view: procedural texture', async () => {
  await win.evaluate(() => { nf.app.run('example.Procedural texture'); nf.layout.setDesktop('Composite'); });
  await settle(2500);
  await snap('cop');
  const errs = await nodeErrors();
  if (errs.length) throw new Error(errs[0]);
});
await win.evaluate(() => nf.layout.setDesktop('Build'));

// ------------------------------------------------------------------ scene round trip, undo / redo
await check('save / load round trip (all examples)', async () => {
  const r = await win.evaluate(async () => {
    const bad = [];
    let bytes = 0;
    for (const k of [...nf.app.commands.keys()].filter((x) => x.startsWith('example.'))) {
      await nf.app.run(k);
      const before = [...nf.app.scene.walk()].length, json = JSON.stringify(nf.app.scene.toJSON());
      bytes += json.length;
      nf.app.load(JSON.parse(json), 'round trip');
      const after = [...nf.app.scene.walk()].length, errs = [...nf.app.scene.walk()].filter((n) => n.error).length;
      if (after !== before || errs) bad.push(`${k}: ${before}→${after} nodes, ${errs} errors`);
    }
    return { bad, mb: (bytes / 1048576).toFixed(1) };
  });
  if (r.bad.length) throw new Error(r.bad.slice(0, 3).join(' ; '));
  return `${r.mb} MB of scene JSON`;
});
await check('undo / redo', async () => {
  const r = await win.evaluate(async () => {
    await nf.app.run('example.Wrangle ripple');
    const n0 = nf.app.scene.obj.list().length;
    nf.app.scene.obj.add('geo', { name: 'undotest' });
    nf.app.changed();
    const n1 = nf.app.scene.obj.list().length;
    await nf.app.run('edit.undo');
    const n2 = nf.app.scene.obj.list().length;
    await nf.app.run('edit.redo');
    return [n0, n1, n2, nf.app.scene.obj.list().length];
  });
  if (r[1] !== r[0] + 1 || r[2] !== r[0] || r[3] !== r[1]) throw new Error(r.join(','));
  return r.join(' → ');
});

// ------------------------------------------------------------------ real input: menus, Tab menu, viewport, dialogs
await check('menus open and close', async () => {
  for (const label of ['File', 'Edit', 'Render', 'Assets', 'Windows', 'Help']) {
    await win.locator('.menubar >> text=' + label).first().click();
    await settle(250);
    if (label === 'File') await snap('menu_file');
    await win.keyboard.press('Escape');
    await settle(150);
  }
});
await check('network editor: Tab menu creates a node', async () => {
  await win.evaluate(() => { nf.app.run('example.Wrangle ripple'); });
  await settle(600);
  const r = await win.evaluate(() => { const o = nf.app.scene.obj.list()[0]; nf.app.setCwd(o.net); return o.net.list().length; });
  const net = win.locator('.pane-network, [data-pane=network]').first();
  const box = (await net.count()) ? await net.boundingBox() : null;
  const x = box ? box.x + box.width * 0.5 : 1300, y = box ? box.y + box.height * 0.6 : 700;
  await win.mouse.move(x, y);
  await settle(200);
  await win.keyboard.press('Tab');
  await settle(400);
  await win.keyboard.type('mountain');
  await settle(400);
  await snap('tab_menu');
  await win.keyboard.press('Enter');
  await settle(400);
  await win.mouse.click(x, y);
  await settle(600);
  const after = await win.evaluate(() => nf.app.cwd.list().length);
  if (after !== r + 1) throw new Error(`nodes ${r} → ${after}`);
  return `nodes ${r} → ${after}`;
});
await check('viewport: tumble, zoom, radial menu', async () => {
  const vp = win.locator('canvas').first(), b = await vp.boundingBox();
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  await win.keyboard.down('Alt');
  await win.mouse.move(cx, cy);
  await win.mouse.down();
  await win.mouse.move(cx + 120, cy + 40, { steps: 8 });
  await win.mouse.up();
  await win.keyboard.up('Alt');
  await win.mouse.wheel(0, -300);
  await settle(300);
  await win.keyboard.press('c');
  await settle(300);
  await snap('viewport_radial');
  await win.keyboard.press('Escape');
});
for (const id of ['edit.prefs', 'edit.hotkeys', 'help.about']) {
  await check(`dialog: ${id}`, async () => {
    await win.evaluate((c) => { void nf.app.run(c); }, id);
    await settle(700);
    await snap('dialog_' + id);
    await win.keyboard.press('Escape');
    await settle(300);
    // close any dialog left open
    await win.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));
  });
}

// ------------------------------------------------------------------ summary
const failed = results.filter((r) => !r.ok);
writeFileSync(join(out, 'results.json'), JSON.stringify({ results, errors }, null, 1));
console.log(`\n${results.length - failed.length}/${results.length} checks passed, ${errors.length} page error(s) total`);
await app.close();
process.exit(failed.length ? 1 : 0);
