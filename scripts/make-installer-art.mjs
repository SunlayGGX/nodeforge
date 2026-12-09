// Draws the MSI wizard bitmaps (banner 493x58, welcome/finish panel 493x312) with headless Edge and saves them as 24-bit BMPs.
// Usage: node scripts/make-installer-art.mjs
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';

const icon = 'data:image/svg+xml;base64,' + Buffer.from(readFileSync('build/icon.svg')).toString('base64');
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();
await page.setContent('<canvas></canvas>');

const draw = (kind) => page.evaluate(async ({ kind, icon }) => {
  const [w, h] = kind === 'banner' ? [493, 58] : [493, 312];
  const c = document.querySelector('canvas');
  c.width = w, c.height = h;
  const g = c.getContext('2d');
  const img = new Image();
  img.src = icon;
  await img.decode();
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  if (kind === 'banner') {
    // the wizard prints its title/description over the left part, so keep it white
    const grad = g.createLinearGradient(330, 0, w, 0);
    grad.addColorStop(0, 'rgba(47,111,143,0)'), grad.addColorStop(1, 'rgba(47,111,143,0.18)');
    g.fillStyle = grad, g.fillRect(330, 0, w - 330, h);
    g.drawImage(img, w - 52, 7, 44, 44);
  } else {
    // left 164px panel holds the art; the wizard prints text on the white right part
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#2f6f8f'), grad.addColorStop(1, '#173a4d');
    g.fillStyle = grad, g.fillRect(0, 0, 164, h);
    g.drawImage(img, 26, 40, 112, 112);
    g.fillStyle = '#e8f4fa', g.font = '600 22px Segoe UI, sans-serif', g.textAlign = 'center';
    g.fillText('Nodeforge', 82, 190);
    g.font = '12px Segoe UI, sans-serif', g.fillStyle = '#9cc7dc';
    g.fillText('procedural node-based 3D', 82, 210);
  }
  const d = g.getImageData(0, 0, w, h).data, row = Math.ceil((w * 3) / 4) * 4;
  const out = new Uint8Array(54 + row * h), v = new DataView(out.buffer);
  out[0] = 66, out[1] = 77;
  v.setUint32(2, out.length, true), v.setUint32(10, 54, true), v.setUint32(14, 40, true);
  v.setInt32(18, w, true), v.setInt32(22, h, true), v.setUint16(26, 1, true), v.setUint16(28, 24, true), v.setUint32(34, row * h, true);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const s = ((h - 1 - y) * w + x) * 4, t = 54 + y * row + x * 3; // BMP rows are bottom-up, BGR
      out[t] = d[s + 2], out[t + 1] = d[s + 1], out[t + 2] = d[s];
    }
  let bin = '';
  for (const b of out) bin += String.fromCharCode(b);
  return btoa(bin);
}, { kind, icon });

writeFileSync('build/installer-banner.bmp', Buffer.from(await draw('banner'), 'base64'));
writeFileSync('build/installer-dialog.bmp', Buffer.from(await draw('dialog'), 'base64'));
await browser.close();
console.log('build/installer-banner.bmp, build/installer-dialog.bmp');
