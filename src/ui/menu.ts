import { h } from './dom.ts';

export type MenuItem =
  | { label: string; action?: () => void; key?: string; disabled?: boolean; checked?: boolean; submenu?: MenuItem[] | (() => MenuItem[]) }
  | '-';

let open: HTMLElement[] = [];

export function closeMenus(): void {
  for (const m of open) m.remove();
  open = [];
}

/** Shows a popup menu at screen coordinates (nested submenus open on hover). */
export function showMenu(items: MenuItem[], x: number, y: number, level = 0): HTMLElement {
  while (open.length > level) open.pop()!.remove();
  const menu = h('div', { className: 'popup-menu', role: 'menu' });
  for (const it of items) {
    if (it === '-') {
      menu.append(h('div', { className: 'sep' }));
      continue;
    }
    const row = h('div', { className: 'item' + (it.disabled ? ' disabled' : ''), role: 'menuitem', tabIndex: -1 },
      h('span', { className: 'check' }, it.checked ? '✓' : ''),
      h('span', { className: 'label' }, it.label),
      h('span', { className: 'key' }, it.submenu ? '▸' : it.key ?? ''));
    if (it.submenu) {
      const show = () => {
        const r = row.getBoundingClientRect();
        const sub = typeof it.submenu === 'function' ? it.submenu() : it.submenu!;
        showMenu(sub, r.right - 2, r.top - 4, level + 1);
      };
      row.addEventListener('pointerenter', show);
      row.addEventListener('click', show);
    } else {
      row.addEventListener('pointerenter', () => { while (open.length > level + 1) open.pop()!.remove(); });
      if (!it.disabled)
        row.addEventListener('click', () => {
          closeMenus();
          it.action?.();
        });
    }
    menu.append(row);
  }
  return showPopup(menu, x, y);
}

/** Shows any element as a popup at screen coordinates (kept on screen); it closes like a menu (outside click, Escape). */
export function showPopup(el: HTMLElement, x: number, y: number): HTMLElement {
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(0, Math.min(x, innerWidth - r.width - 4)) + 'px';
  el.style.top = Math.max(0, Math.min(y, innerHeight - r.height - 4)) + 'px';
  open.push(el);
  return el;
}

window.addEventListener('pointerdown', (e) => {
  if (open.length && !open.some((m) => m.contains(e.target as Node))) closeMenus();
}, true);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && open.length) closeMenus();
});
