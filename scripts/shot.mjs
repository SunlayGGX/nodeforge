// Headless screenshot + console-error check through the installed Edge (no browser download).
// usage: node scripts/shot.mjs [url] [out.png] [step ...]
// steps: wait:ms | key:Tab | click:x,y | dblclick:x,y | type:text | eval:<js run in page> | size:WxH
import { chromium } from 'playwright-core';

const [url = 'http://localhost:5179/', out = 'shot.png', ...steps] = process.argv.slice(2);
const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && errors.push(`console.${m.type()}: ${m.text()}`));
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
for (const s of steps) {
  const [cmd, ...rest] = s.split(':');
  const arg = rest.join(':');
  if (cmd === 'wait') await page.waitForTimeout(+arg);
  else if (cmd === 'key') await page.keyboard.press(arg);
  else if (cmd === 'type') await page.keyboard.type(arg);
  else if (cmd === 'click' || cmd === 'dblclick') {
    const [x, y] = arg.split(',').map(Number);
    await page.mouse[cmd](x, y);
  } else if (cmd === 'eval') console.log('eval ->', JSON.stringify(await page.evaluate(arg)));
  else if (cmd === 'size') {
    const [w, h] = arg.split('x').map(Number);
    await page.setViewportSize({ width: w, height: h });
  }
  await page.waitForTimeout(150);
}
await page.screenshot({ path: out });
console.log(errors.length ? errors.join('\n') : 'no page errors');
await browser.close();
