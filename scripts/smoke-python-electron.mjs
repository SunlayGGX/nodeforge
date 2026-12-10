// Launches the packaged desktop app and runs a Python SOP in it (Pyodide served by the app:// protocol).
// Usage: node scripts/smoke-python-electron.mjs <Nodeforge.exe> [out.png]
import { _electron as electron } from 'playwright-core';

const app = await electron.launch({ executablePath: process.argv[2] });
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await win.waitForFunction(() => window.nf, null, { timeout: 30000 });
const result = await win.evaluate(async () => {
  const sc = window.nf.app.scene, t0 = performance.now();
  const py = sc.obj.add('geo', { name: 'pysmoke' }).net.add('python', {
    parms: { python: 'import sys\ngeo = hou.pwd().geometry()\ngeo.createPoint().setPosition(hou.Vector3(1, 2, 3) * 2)\ngeo.addAttrib(hou.attribType.Global, "version", sys.version.split()[0])\n' },
  });
  // the first cook starts loading Python and passes the input through; the node recooks once Python is ready
  for (let geo = sc.cook(py); performance.now() - t0 < 60000; geo = sc.cook(py)) {
    if (py.error || !py.warning) return { error: py.error, P: geo.P, version: geo.detail.version, seconds: ((performance.now() - t0) / 1000).toFixed(1) };
    await new Promise((r) => setTimeout(r, 250));
  }
  return { error: 'timed out: ' + py.warning };
});
console.log('python', JSON.stringify(result));
if (process.argv[3]) await win.screenshot({ path: process.argv[3] });
console.log('errors', JSON.stringify(errors.slice(0, 5)));
await app.close();
process.exit(result.error || result.P?.join() !== '2,4,6' ? 1 : 0);
