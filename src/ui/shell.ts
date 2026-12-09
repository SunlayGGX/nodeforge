import type { App } from '../app.ts';
import { examples } from '../core/examples.ts';
import { registry } from '../core/scene.ts';
import { h, isTyping } from './dom.ts';
import { iconSvg } from './icons.ts';
import { closeMenus, showMenu, type MenuItem } from './menu.ts';
import { DESKTOPS, PaneLayout, paneTypes } from './panes.ts';
import { buildPlaybar } from './playbar.ts';
import { SHELF_SETS, shelfTools } from './shelf_registry.ts';

/** Extra top-level menu items contributed by feature packs (e.g. Render). */
export const menuContributions: Record<string, ((app: App) => MenuItem[])[]> = { File: [], Edit: [], Render: [], Assets: [], Windows: [], Help: [] };

export function buildShell(root: HTMLElement, app: App): PaneLayout {
  const main = h('div', { className: 'main' });
  const layout = new PaneLayout(main, app);
  app.command({ id: 'help.node', label: 'Help', run: () => layout.openTab('help') });

  const c = (id: string, label?: string): Exclude<MenuItem, '-'> => {
    const cmd = app.commands.get(id);
    return { label: label ?? cmd?.label ?? id, key: cmd?.key, action: () => app.run(id), disabled: !cmd };
  };
  const extra = (menu: string): MenuItem[] => {
    const items = menuContributions[menu].flatMap((f) => f(app));
    return items.length ? ['-', ...items] : [];
  };
  const menus: Record<string, () => MenuItem[]> = {
    File: () => [
      c('file.new'), c('file.open'), c('file.merge'), '-', c('file.save'), c('file.saveas'), '-',
      { label: 'Import', submenu: [c('file.import.obj')] },
      { label: 'Export', submenu: [c('file.export.obj')] },
      '-',
      { label: 'Examples', submenu: Object.keys(examples).map((n) => c(`example.${n}`, n)) },
      ...extra('File'),
    ],
    Edit: () => [
      { ...c('edit.undo'), disabled: !app.canUndo() }, { ...c('edit.redo'), disabled: !app.canRedo() }, '-',
      c('node.collapse'),
      ...extra('Edit'),
    ],
    Render: () => [
      { label: 'Render View', action: () => layout.openTab('renderview'), disabled: !paneTypes.has('renderview') },
      ...extra('Render'),
    ],
    Assets: () => [c('asset.create'), c('asset.save'), c('asset.match'), '-', c('asset.install'), c('asset.export'), c('asset.manager'), ...extra('Assets')],
    Windows: () => [
      ...[...paneTypes.values()].map((t) => ({ label: t.label, action: () => layout.openTab(t.id) })),
      '-',
      { label: 'Desktop', submenu: Object.keys(DESKTOPS).map((d) => ({ label: d, checked: layout.desktop === d, action: () => layout.setDesktop(d) })) },
      { label: 'Maximize Pane', key: 'Ctrl+B', action: () => layout.toggleMaximize() },
      ...extra('Windows'),
    ],
    Help: () => [{ label: 'Help Browser', action: () => layout.openTab('help') }, c('help.about'), ...extra('Help')],
  };

  const menubar = h('div', { className: 'menubar', role: 'menubar' }, h('span', { className: 'brand' }, 'Nodeforge'));
  for (const [name, items] of Object.entries(menus)) {
    const b = h('button', { className: 'menu-btn', role: 'menuitem' }, name);
    b.addEventListener('click', () => { const r = b.getBoundingClientRect(); showMenu(items(), r.left, r.bottom); });
    b.addEventListener('pointerenter', () => { if (document.querySelector('.popup-menu')) { closeMenus(); const r = b.getBoundingClientRect(); showMenu(items(), r.left, r.bottom); } });
    menubar.append(b);
  }
  const desk = h('select', { className: 'desk-select', 'aria-label': 'Desktop' }, ...Object.keys(DESKTOPS).map((d) => h('option', { value: d, selected: d === layout.desktop }, d)));
  desk.addEventListener('change', () => layout.setDesktop(desk.value));
  layout.onDesktop = (d) => (desk.value = d);
  menubar.append(h('span', { className: 'grow' }), h('span', { className: 'muted' }, 'Desktop'), desk);

  // shelves: two shelf sets side by side, each with tabs and tool buttons
  const shelves = h('div', { className: 'shelves' });
  for (const set of SHELF_SETS) {
    let active = set[0];
    const tabs = h('div', { className: 'shelf-tabs', role: 'tablist' });
    const tools = h('div', { className: 'shelf-tools', role: 'toolbar' });
    const draw = () => {
      tabs.replaceChildren(...set.map((s) => {
        const t = h('button', { className: 'shelf-tab' + (s === active ? ' active' : ''), role: 'tab' }, s);
        t.addEventListener('click', () => { active = s; draw(); });
        return t;
      }));
      const list = shelfTools.filter((t) => t.shelf === active && (!t.requires || registry.has(t.requires)));
      tools.replaceChildren(...(list.length ? list.map((t) => {
        const b = h('button', { className: 'shelf-tool', title: t.help ?? t.label }, h('span', { className: 'st-ico', innerHTML: iconSvg(t.icon, t.label) }), h('span', { className: 'st-label' }, t.label));
        b.addEventListener('click', async () => { try { await t.run(app); } catch (e) { app.status((e as Error).message, 'error'); } });
        return b;
      }) : [h('span', { className: 'muted shelf-empty' }, 'No tools on this shelf yet')]));
    };
    draw();
    shelves.append(h('div', { className: 'shelf-set' }, tabs, tools));
  }

  const status = h('div', { className: 'statusbar', role: 'status' });
  app.on('status', (s: { msg: string; level: string }) => {
    status.textContent = s.msg;
    status.className = 'statusbar ' + s.level;
  });

  root.append(menubar, shelves, main, buildPlaybar(app), status);
  layout.render();

  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && k === 'z' && !isTyping(e)) return e.preventDefault(), e.shiftKey ? app.redo() : app.undo();
    if (ctrl && k === 'y' && !isTyping(e)) return e.preventDefault(), app.redo();
    if (ctrl && k === 's') return e.preventDefault(), app.run(e.shiftKey ? 'file.saveas' : 'file.save');
    if (ctrl && k === 'o') return e.preventDefault(), app.run('file.open');
    if (ctrl && k === 'n') return e.preventDefault(), app.run('file.new');
    if (ctrl && k === 'b') return e.preventDefault(), layout.toggleMaximize();
    if (document.querySelector('.dlg-overlay')) return;
    if (layout.hovered?.onKey?.(e)) return e.preventDefault();
    if (isTyping(e) || ctrl) return;
    if (e.key === 'ArrowRight') return app.setFrame(app.scene.frame + 1);
    if (e.key === 'ArrowLeft') return app.setFrame(app.scene.frame - 1);
    if (e.key === 'ArrowUp') return e.preventDefault(), app.play(app.playing ? 0 : 1);
    if (e.key === 'ArrowDown') return e.preventDefault(), app.setFrame(app.scene.range[0]);
  });
  return layout;
}
