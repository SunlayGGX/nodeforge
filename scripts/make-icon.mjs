// Renders build/icon.svg to PNGs with headless Edge and packs them into build/icon.ico (PNG-compressed ICO entries).
// Usage: node scripts/make-icon.mjs
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';

const svg = readFileSync('build/icon.svg', 'utf8');
const sizes = [16, 24, 32, 48, 64, 128, 256];
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();
const pngs = [];
for (const s of sizes) {
  await page.setViewportSize({ width: s, height: s });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{width:${s}px;height:${s}px;display:block}</style>${svg}`);
  pngs.push(await page.screenshot({ omitBackground: true }));
}
await browser.close();
writeFileSync('build/icon.png', pngs.at(-1));

const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(0, 0), head.writeUInt16LE(1, 2), head.writeUInt16LE(sizes.length, 4);
let offset = head.length;
sizes.forEach((s, i) => {
  const e = 6 + i * 16;
  head.writeUInt8(s >= 256 ? 0 : s, e), head.writeUInt8(s >= 256 ? 0 : s, e + 1); // 0 means 256
  head.writeUInt16LE(1, e + 4), head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(pngs[i].length, e + 8), head.writeUInt32LE(offset, e + 12);
  offset += pngs[i].length;
});
writeFileSync('build/icon.ico', Buffer.concat([head, ...pngs]));
console.log('build/icon.ico', offset, 'bytes');
