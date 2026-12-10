// Houdini-style radial menu: up to eight items around the pointer, picked by direction (flick and release the hotkey,
// or click). Submenus open as a new ring at the pointer.
import { h } from '../dom.ts';

export type RadialItem = { label: string; checked?: boolean; action?: () => void; sub?: () => RadialItem[] };

const RING = 92; // px from the centre to the item centres

/** Sector (0 = up, clockwise) of a pointer offset from the centre, or -1 inside the dead zone. */
export function radialSector(dx: number, dy: number, count: number): number {
  if (Math.hypot(dx, dy) < 22) return -1;
  const s = Math.round(((Math.atan2(dy, dx) + Math.PI / 2) / (Math.PI * 2)) * 8 + 8) % 8;
  return s < count ? s : -1;
}

/** Opens a radial menu centred at client (x, y). `release()` runs the highlighted item if the pointer moved to one. */
export function showRadial(items: RadialItem[], x: number, y: number): { release: () => void; close: () => void } {
  const root = h('div', { className: 'vp-radial', role: 'menu', 'aria-label': 'Radial menu' });
  let cur: RadialItem[] = [], btns: HTMLButtonElement[] = [], hot = -1, moved = false, px = x, py = y;
  const key = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    close();
  };
  const close = () => {
    root.remove();
    window.removeEventListener('keydown', key, true);
  };
  const run = (it: RadialItem) => {
    if (it.sub) return show(it.sub(), px, py);
    close();
    it.action?.();
  };
  const show = (list: RadialItem[], cx: number, cy: number) => {
    (cur = list.slice(0, 8)), (hot = -1), (moved = false), (x = cx), (y = cy);
    const ring = h('div', { className: 'vp-radial-ring', style: { left: cx + 'px', top: cy + 'px' } }, h('div', { className: 'vp-radial-hub' }));
    btns = cur.map((it, i) => {
      const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
      const b = h('button', { className: 'vp-radial-item' + (it.checked ? ' on' : ''), role: 'menuitemcheckbox', 'aria-checked': String(!!it.checked), onclick: () => run(it) },
        (it.checked ? '✓ ' : '') + it.label + (it.sub ? ' ▸' : ''));
      Object.assign(b.style, { left: Math.cos(a) * RING + 'px', top: Math.sin(a) * RING + 'px' });
      ring.append(b);
      return b;
    });
    root.replaceChildren(ring);
  };
  root.addEventListener('pointermove', (e) => {
    (px = e.clientX), (py = e.clientY), (hot = radialSector(px - x, py - y, cur.length));
    if (hot >= 0) moved = true;
    btns.forEach((b, i) => b.classList.toggle('hot', i === hot));
  });
  root.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('.vp-radial-item')) return; // its click runs it
    const s = radialSector(e.clientX - x, e.clientY - y, cur.length);
    if (s >= 0) run(cur[s]);
    else close();
  });
  root.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('keydown', key, true);
  document.body.append(root);
  show(items, x, y);
  return { close, release: () => { if (moved && hot >= 0 && root.isConnected) run(cur[hot]); } };
}
