// Launches the packaged desktop app, prints load errors and saves a screenshot. Usage: node scripts/smoke-electron.mjs <Nodeforge.exe> <out.png>
import { _electron as electron } from 'playwright-core';
const app = await electron.launch({ executablePath: process.argv[2] });
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await win.waitForTimeout(4000);
console.log('title', await win.title(), 'url', win.url());
console.log('nodes', await win.evaluate(() => window.nf ? [...window.nf.app.scene.walk()].length : 'no nf'));
await win.screenshot({ path: process.argv[3] });
console.log('errors', JSON.stringify(errors.slice(0, 5)));
await app.close();
