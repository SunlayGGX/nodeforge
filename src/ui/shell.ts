import { version } from '../../package.json';
import { incrementName, prefs, type App, type PrefKey } from '../app.ts';
import { examples } from '../core/examples.ts';
import { registry, Scene } from '../core/scene.ts';
import { choiceDialog, formDialog, modal } from './dialog.ts';
import { download, eventKey, h, isTyping, keyConflicts, normKey, pickFile } from './dom.ts';
import { iconSvg } from './icons.ts';
import { closeMenus, showMenu, showPopup, type MenuItem } from './menu.ts';
import { DESKTOPS, isCustomDesktop, PaneLayout, paneTypes } from './panes.ts';
import { buildPlaybar } from './playbar.ts';
import { SHELF_SETS, shelfTools } from './shelf_registry.ts';
import type { Shading } from './viewport/build.ts';
import { BACKGROUNDS } from './viewport/look.ts';
import { checkForUpdates } from './update.ts';

/** Extra top-level menu items contributed by feature packs (e.g. Render). */
export const menuContributions: Record<string, ((app: App) => MenuItem[])[]> = { File: [], Edit: [], Render: [], Assets: [], Windows: [], Help: [] };

// ----------------------------------------------------------------------------- hotkeys

const HOTKEYS = 'nodeforge.hotkeys';
/** User key bindings: command id → key ('' = unbound). Other commands use their default `key`. */
let userKeys: Record<string, string> = {};
try {
  for (const [id, k] of Object.entries(JSON.parse(localStorage.getItem(HOTKEYS) ?? '{}') ?? {})) if (typeof k === 'string') userKeys[id] = normKey(k);
} catch { /* ignore a broken entry */ }

const keyOf = (app: App, id: string): string => (id in userKeys ? userKeys[id] : normKey(app.commands.get(id)?.key ?? ''));
/** Extra default keys (key → command), used unless a command is bound to the key. */
const KEY_ALIASES: Record<string, string> = { 'Ctrl+Shift+Z': 'edit.redo' };
const commandFor = (app: App, k: string): string | undefined => (k ? [...app.commands.keys()].find((id) => keyOf(app, id) === k) ?? KEY_ALIASES[k] : undefined);
/** Keys that text fields keep for their own editing. */
const TEXT_KEYS = new Set(['Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z']);

function setKey(app: App, id: string, k: string | null): void {
  if (k === null || k === normKey(app.commands.get(id)?.key ?? '')) delete userKeys[id];
  else userKeys[id] = k;
  localStorage.setItem(HOTKEYS, JSON.stringify(userKeys));
}

/** Edit > Hotkeys: every registered command with its key; click a key, then press the new combination. */
async function hotkeyDialog(app: App): Promise<void> {
  const search = h('input', { type: 'text', placeholder: 'Search commands or keys', 'aria-label': 'Search commands or keys' });
  const warn = h('div', { className: 'hk-warn', role: 'alert' });
  const list = h('div', { className: 'hk-list' });
  const label = (id: string) => app.commands.get(id)?.label ?? id;
  let capture = '';
  const draw = () => {
    const binds = Object.fromEntries([...app.commands.keys()].map((id) => [id, keyOf(app, id)]));
    const clashes = keyConflicts(binds), q = search.value.trim().toLowerCase();
    warn.textContent = [...clashes].map(([k, ids]) => `${k} is bound to ${ids.map(label).join(' and ')}`).join('. ');
    const cmds = [...app.commands.values()].filter((c) => `${c.label} ${c.id} ${binds[c.id]}`.toLowerCase().includes(q)).sort((a, b) => a.id.localeCompare(b.id));
    list.replaceChildren(...cmds.map((c) => {
      const k = binds[c.id], others = clashes.get(k)?.filter((id) => id !== c.id);
      const key = h('button', { className: 'hk-key' + (others ? ' clash' : ''), title: others ? `Also bound to ${others.map(label).join(', ')}` : 'Click, then press the new key combination' }, k || '—');
      key.addEventListener('click', () => {
        key.focus(); // some browsers don't focus buttons on click, and the keys must come here
        capture = c.id;
        key.textContent = 'Press keys…';
        key.classList.add('capture');
      });
      key.addEventListener('blur', () => {
        if (capture !== c.id) return;
        capture = '';
        key.textContent = k || '—';
        key.classList.remove('capture');
      });
      key.addEventListener('keydown', (e) => {
        if (capture !== c.id) return;
        e.preventDefault();
        e.stopPropagation(); // Escape must not close the dialog
        const nk = e.key === 'Escape' ? '' : eventKey(e);
        if (e.key !== 'Escape' && !nk) return; // a bare modifier: keep waiting
        capture = '';
        if (nk) setKey(app, c.id, nk);
        draw();
      });
      const custom = c.id in userKeys;
      return h('div', { className: 'hk-row' + (custom ? ' custom' : '') },
        h('span', { className: 'hk-label', title: c.id }, c.label), h('span', { className: 'hk-id muted' }, c.id), key,
        h('button', { title: 'Remove the key', onclick: () => { setKey(app, c.id, ''); draw(); } }, 'Clear'),
        h('button', { title: `Default: ${normKey(c.key ?? '') || 'none'}`, disabled: !custom, onclick: () => { setKey(app, c.id, null); draw(); } }, 'Default'));
    }));
    if (document.activeElement === document.body) search.focus(); // the focused row was redrawn: keep keys in the dialog
  };
  search.addEventListener('input', draw);
  const resetAll = h('button', { onclick: () => { userKeys = {}; localStorage.removeItem(HOTKEYS); draw(); } }, 'Reset All to Defaults');
  draw();
  await modal('Hotkeys', h('div', { className: 'hk' }, search, warn, list, h('div', { className: 'dlg-foot' }, resetAll)), ['Close']);
}

// ----------------------------------------------------------------------------- preferences

const SHADINGS: Record<Shading, string> = {
  smoothwire: 'Smooth Wire Shaded', smooth: 'Smooth Shaded', flatwire: 'Flat Wire Shaded', flat: 'Flat Shaded', wire: 'Wireframe', hidden: 'Hidden Line', matcap: 'Matcap',
};

/** Applies the appearance preferences to the document: color scheme, UI font size, network grid and wires. */
function applyPrefs(): void {
  const el = document.documentElement;
  el.dataset.scheme = prefs.get('general.scheme').toLowerCase();
  el.dataset.nwGrid = prefs.get('network.grid').toLowerCase();
  el.dataset.nwWires = prefs.get('network.wires').toLowerCase();
  el.style.fontSize = Math.min(18, Math.max(10, prefs.get('general.fontSize'))) + 'px';
}

/** Edit > Preferences: every change is saved and applied at once. */
async function prefsDialog(): Promise<void> {
  const select = (key: PrefKey, options: (string | [string, string])[]) => {
    const s = h('select', {}, ...options.map((o) => {
      const [value, text] = typeof o === 'string' ? [o, o] : o;
      return h('option', { value, selected: prefs.get(key) === value }, text);
    }));
    s.addEventListener('change', () => prefs.set(key, s.value));
    return s;
  };
  const number = (key: PrefKey, min: number, max: number) => {
    const i = h('input', { type: 'number', min: String(min), max: String(max), value: String(prefs.get(key)) });
    i.addEventListener('change', () => {
      if (i.value.trim() && Number.isFinite(+i.value)) prefs.set(key, Math.min(max, Math.max(min, Math.round(+i.value))));
      i.value = String(prefs.get(key));
    });
    return i;
  };
  const row = (text: string, input: HTMLElement, hint?: string) => h('label', { className: 'dlg-row', title: hint }, h('span', {}, text), input);
  const pages: Record<string, () => HTMLElement[]> = {
    General: () => [
      row('Color Scheme', select('general.scheme', ['Dark', 'Light', 'Pro'])),
      row('UI Font Size (px)', number('general.fontSize', 10, 18)),
      row('Autosave Every (s)', number('general.autosave', 0, 3600), '0 saves the session after every change'),
      row('Undo Levels', number('general.undoLevels', 10, 1000)),
      row('Desktop at Startup', select('general.desktop', [['', 'Last used'], ...Object.keys(DESKTOPS)])),
    ],
    'Network Editor': () => [
      row('Grid', select('network.grid', ['Lines', 'Dots', 'None'])),
      row('Wire Style', select('network.wires', ['Thin', 'Normal', 'Thick'])),
    ],
    Viewport: () => [
      row('Default Shading', select('viewport.shading', Object.entries(SHADINGS))),
      row('Point Size (px)', number('viewport.pointSize', 1, 30)),
      row('Background', select('viewport.background', Object.keys(BACKGROUNDS))),
    ],
  };
  let page = 'General';
  const tabs = h('div', { className: 'folder-tabs', role: 'tablist' });
  const body = h('div', { className: 'dlg-form prefs-page', role: 'tabpanel' });
  const draw = () => {
    tabs.replaceChildren(...Object.keys(pages).map((p) =>
      h('button', { className: 'folder-tab' + (p === page ? ' active' : ''), role: 'tab', 'aria-selected': p === page, onclick: () => { page = p; draw(); } }, p)));
    body.replaceChildren(...pages[page]());
    if (document.activeElement === document.body) tabs.querySelector<HTMLElement>('.active')?.focus(); // keep keys in the dialog
  };
  draw();
  const reset = h('button', { onclick: () => { prefs.reset(); draw(); } }, 'Reset All to Defaults');
  await modal('Preferences', h('div', { className: 'prefs' }, tabs, body, h('div', { className: 'dlg-foot' }, reset)), ['Close']);
}

// ----------------------------------------------------------------------------- files: dirty prompt, Open Recent

/** Offers to save unsaved changes first; false when the user cancels. */
async function saveFirst(app: App): Promise<boolean> {
  if (!app.dirty) return true;
  const i = await choiceDialog('Unsaved Changes', `Save the changes to ${app.fileName} first?`, ['Save', "Don't Save", 'Cancel']);
  if (i === 0) await app.run('file.save');
  return i === 0 || i === 1;
}

function openScene(app: App, name: string, json: string): void {
  app.load(JSON.parse(json), `Opened ${name}`, name);
  void addRecent(app, name, json);
}

// Browsers cannot reopen a file by path, so Open Recent keeps the scenes themselves in IndexedDB.
type Recent = { name: string; time: number };
const RECENT_MAX = 8;
let recent: Recent[] = []; // newest first

/** Runs one request on the recent-scenes store ({ name, time, json }, keyed by name). */
function recentDB<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('nodeforge.recent', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('scenes', { keyPath: 'name' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, q = op(db.transaction('scenes', mode).objectStore('scenes'));
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
      db.close(); // takes effect when the transaction is done
    };
  });
}

async function loadRecent(): Promise<void> {
  try {
    const all = await recentDB<(Recent & { json: string })[]>('readonly', (s) => s.getAll());
    recent = all.map(({ name, time }) => ({ name, time })).sort((a, b) => b.time - a.time);
  } catch { /* no IndexedDB (e.g. private browsing): Open Recent stays empty */ }
}

async function addRecent(app: App, name: string, json: string): Promise<void> {
  const time = Date.now();
  recent = [{ name, time }, ...recent.filter((r) => r.name !== name)];
  const dropped = recent.splice(RECENT_MAX);
  try {
    await recentDB('readwrite', (s) => s.put({ name, time, json }));
    for (const d of dropped) await recentDB('readwrite', (s) => s.delete(d.name));
  } catch (e) {
    app.status(`Could not keep ${name} in Open Recent: ${(e as Error).message}`, 'warn');
  }
}

async function openRecent(app: App, name: string): Promise<void> {
  if (!(await saveFirst(app))) return;
  const entry = await recentDB<{ json: string } | undefined>('readonly', (s) => s.get(name));
  if (!entry) {
    recent = recent.filter((r) => r.name !== name);
    throw new Error(`${name} is no longer in the recent list`);
  }
  openScene(app, name, entry.json);
}

function recentItems(app: App): MenuItem[] {
  if (!recent.length) return [{ label: 'No recent scenes', disabled: true }];
  return [
    ...recent.map((r) => ({
      label: r.name,
      key: new Date(r.time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      action: () => void openRecent(app, r.name).catch((e: Error) => app.status(e.message, 'error')),
    })),
    '-',
    { label: 'Clear Recent List', action: () => { recent = []; void recentDB('readwrite', (s) => s.clear()).catch(() => {}); } },
  ];
}

// ----------------------------------------------------------------------------- About

async function aboutDialog(): Promise<void> {
  // license names as declared by each package (node_modules/*/package.json); CPython ships inside Pyodide, WiX builds the MSI
  const notices: [string, string][] = [
    ['three.js', 'MIT'],
    ['Electron (desktop app)', 'MIT'],
    ['Pyodide (Python shell)', 'MPL-2.0'],
    ['CPython (bundled with Pyodide)', 'PSF-2.0 (Python Software Foundation License)'],
    ['WiX Toolset (Windows installer)', 'MS-RL'],
  ];
  await modal('About Nodeforge', h('div', { className: 'about' },
    h('div', { className: 'about-name' }, h('span', { className: 'brand' }, 'Nodeforge'), ` ${version}`),
    h('p', {}, 'A procedural, node-based 3D application that follows the Houdini workflow.'),
    h('p', {}, `Released under the MIT License. ${registry.size} node types registered.`),
    h('p', { className: 'muted' }, 'Nodeforge is an independent project. It is not affiliated with, endorsed by or sponsored by Side Effects Software Inc. Houdini is a trademark of Side Effects Software Inc.'),
    h('table', { className: 'about-table' }, h('caption', {}, 'Third-party software'), ...notices.map(([n, l]) => h('tr', {}, h('td', {}, n), h('td', {}, l))))),
  ['OK'], 0);
}

// ----------------------------------------------------------------------------- commands owned by the shell

function registerShellCommands(app: App, layout: PaneLayout): void {
  const cmd = (id: string, label: string, run: (a: App) => void | Promise<void>, key?: string) => app.command({ id, label, run, key });
  // the file commands keep the scene name in app.fileName and feed Open Recent (they replace the ones from commands.ts)
  cmd('file.new', 'New', async (a) => { if (await saveFirst(a)) a.load(new Scene().toJSON(), 'New scene (Ctrl+Z to undo)'); }, 'Ctrl+N');
  cmd('file.open', 'Open…', async (a) => {
    if (!(await saveFirst(a))) return;
    const f = await pickFile('.nfscene,.json');
    if (f) openScene(a, f.name, await f.text());
  }, 'Ctrl+O');
  cmd('file.save', 'Save', (a) => {
    const json = JSON.stringify(a.scene.toJSON(), null, 1);
    // shortcut: a download cannot report a cancelled save dialog, so the scene counts as saved anyway; use the File System Access API for real saves
    download(a.fileName, json, 'application/json');
    a.markClean();
    void addRecent(a, a.fileName, json);
    a.status(`Saved ${a.fileName}`);
  }, 'Ctrl+S');
  cmd('file.saveas', 'Save As…', async (a) => {
    const name = (await formDialog('Save As', [{ name: 'name', label: 'File name', value: a.fileName }]))?.name.trim();
    if (!name) return;
    a.fileName = /\.(nfscene|json)$/i.test(name) ? name : name + '.nfscene';
    await a.run('file.save');
  }, 'Ctrl+Shift+S');
  cmd('file.saveinc', 'Save with Increment', (a) => {
    a.fileName = incrementName(a.fileName);
    return a.run('file.save');
  }, 'Alt+Shift+S');
  cmd('edit.prefs', 'Preferences…', () => prefsDialog());
  cmd('edit.hotkeys', 'Hotkeys…', (a) => hotkeyDialog(a));
  cmd('pane.maximize', 'Maximize Pane', () => layout.toggleMaximize(), 'Ctrl+B');
  cmd('desktop.save', 'Save Desktop As…', async (a) => {
    const name = (await formDialog('Save Desktop', [{ name: 'name', label: 'Desktop name', value: isCustomDesktop(layout.desktop) ? layout.desktop : 'My Desktop' }]))?.name.trim();
    if (!name) return;
    layout.saveDesktop(name);
    a.status(`Saved the current layout as desktop "${name}"`);
  });
  cmd('time.next', 'Next Frame', (a) => a.setFrame(a.scene.frame + 1), 'ArrowRight');
  cmd('time.prev', 'Previous Frame', (a) => a.setFrame(a.scene.frame - 1), 'ArrowLeft');
  cmd('time.play', 'Play / Stop', (a) => a.play(a.playing ? 0 : 1), 'ArrowUp');
  cmd('time.start', 'Go to Start Frame', (a) => a.setFrame(a.scene.range[0]), 'ArrowDown');
  cmd('help.about', 'About Nodeforge', () => aboutDialog());
  cmd('help.update', 'Check for Updates…', () => checkForUpdates(version));
}

// ----------------------------------------------------------------------------- shell

export function buildShell(root: HTMLElement, app: App): PaneLayout {
  applyPrefs();
  prefs.onChange(applyPrefs);
  const main = h('div', { className: 'main' });
  const layout = new PaneLayout(main, app);
  app.command({ id: 'help.node', label: 'Help', run: () => layout.openTab('help') });
  registerShellCommands(app, layout);

  const c = (id: string, label?: string): Exclude<MenuItem, '-'> => {
    const cmd = app.commands.get(id);
    return { label: label ?? cmd?.label ?? id, key: keyOf(app, id), action: () => app.run(id), disabled: !cmd };
  };
  const extra = (menu: string): MenuItem[] => {
    const items = menuContributions[menu].flatMap((f) => f(app));
    return items.length ? ['-', ...items] : [];
  };
  const deleteDesktop = async (d: string) => {
    if ((await choiceDialog('Delete Desktop', `Delete the desktop "${d}"?`, ['Delete', 'Cancel'])) === 0) layout.deleteDesktop(d);
  };
  const desktopItems = (): MenuItem[] => {
    const custom = Object.keys(DESKTOPS).filter(isCustomDesktop);
    return [
      ...Object.keys(DESKTOPS).map((d) => ({ label: d, checked: layout.desktop === d, action: () => layout.setDesktop(d) })),
      '-',
      c('desktop.save'),
      { label: 'Delete Desktop', submenu: custom.length ? custom.map((d) => ({ label: d, action: () => void deleteDesktop(d) })) : [{ label: 'No saved desktops', disabled: true }] },
    ];
  };
  const menus: Record<string, () => MenuItem[]> = {
    File: () => [
      c('file.new'), c('file.open'), { label: 'Open Recent', submenu: () => recentItems(app) }, c('file.merge'), '-',
      c('file.save'), c('file.saveas'), c('file.saveinc'), '-',
      { label: 'Import', submenu: [c('file.import.obj')] },
      { label: 'Export', submenu: [c('file.export.obj')] },
      '-',
      { label: 'Examples', submenu: Object.keys(examples).map((n) => c(`example.${n}`, n)) },
      ...extra('File'),
    ],
    Edit: () => [
      { ...c('edit.undo'), disabled: !app.canUndo() }, { ...c('edit.redo'), disabled: !app.canRedo() }, '-',
      c('node.collapse'), '-',
      c('edit.hotkeys'), c('edit.prefs'),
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
      { label: 'New Floating Pane', submenu: () => [...paneTypes.values()].map((t) => ({ label: t.label, action: () => layout.openFloating(t.id) })) },
      { label: 'Desktop', submenu: desktopItems },
      c('pane.maximize'),
      ...extra('Windows'),
    ],
    Help: () => [{ label: 'Help Browser', action: () => layout.openTab('help') }, ...extra('Help'), '-', c('help.update'), c('help.about')],
  };

  const menubar = h('div', { className: 'menubar', role: 'menubar' }, h('span', { className: 'brand' }, 'Nodeforge'));
  for (const [name, items] of Object.entries(menus)) {
    const b = h('button', { className: 'menu-btn', role: 'menuitem' }, name);
    b.addEventListener('click', () => { const r = b.getBoundingClientRect(); showMenu(items(), r.left, r.bottom); });
    b.addEventListener('pointerenter', () => { if (document.querySelector('.popup-menu')) { closeMenus(); const r = b.getBoundingClientRect(); showMenu(items(), r.left, r.bottom); } });
    menubar.append(b);
  }
  const desk = h('select', { className: 'desk-select', 'aria-label': 'Desktop' });
  const fillDesk = () => desk.replaceChildren(
    ...(layout.desktop in DESKTOPS ? [] : [h('option', { value: '', selected: true }, '—')]),
    ...Object.keys(DESKTOPS).map((d) => h('option', { value: d, selected: d === layout.desktop }, d)));
  desk.addEventListener('change', () => layout.setDesktop(desk.value));
  layout.onDesktop = fillDesk;
  fillDesk();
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

  // status bar: the last message (click it for the history) and a progress indicator for long tasks
  const msg = h('button', { className: 'status-msg', title: 'Message history' });
  const progLabel = h('span', { className: 'status-plabel' }), progFill = h('i');
  const progress = h('span', { className: 'status-progress', hidden: true, role: 'progressbar' }, progLabel, h('span', { className: 'status-track' }, progFill));
  const status = h('div', { className: 'statusbar', role: 'status' }, msg, progress);
  app.on('status', (s: { msg: string; level: string }) => {
    msg.textContent = s.msg;
    status.className = 'statusbar ' + s.level;
  });
  app.on('progress', (p: { label: string; fraction?: number } | null) => {
    progress.hidden = !p;
    if (!p) return;
    const f = Math.min(1, Math.max(0, p.fraction ?? NaN)), known = Number.isFinite(f);
    progLabel.textContent = known ? `${p.label} ${Math.round(f * 100)}%` : p.label;
    progress.classList.toggle('busy', !known);
    progFill.style.width = known ? `${f * 100}%` : '';
    if (known) progress.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    else progress.removeAttribute('aria-valuenow');
  });
  msg.addEventListener('click', () => {
    closeMenus();
    const time = (t: number) => new Date(t).toLocaleTimeString();
    const log = h('div', { className: 'popup-menu status-log', role: 'log', 'aria-label': 'Message history' },
      ...(app.statusLog.length
        ? app.statusLog.map((m) => h('div', { className: 'log-row ' + m.level }, h('span', { className: 'muted' }, time(m.time)), h('span', {}, m.msg)))
        : [h('div', { className: 'empty' }, 'No messages yet')]));
    const r = status.getBoundingClientRect();
    showPopup(log, r.left + 4, 0);
    log.style.top = Math.max(0, r.top - log.offsetHeight - 2) + 'px';
    log.scrollTop = log.scrollHeight;
  });

  root.append(menubar, shelves, main, buildPlaybar(app), status);
  const startDesk = prefs.get('general.desktop');
  if (startDesk && DESKTOPS[startDesk]) layout.setDesktop(startDesk);
  else layout.render();

  window.addEventListener('keydown', (e) => {
    const k = eventKey(e), typing = isTyping(e), mod = /^(Ctrl|Alt)\+/.test(k), id = commandFor(app, k);
    if (document.querySelector('.dlg-overlay')) return void (mod && id && e.preventDefault()); // nothing runs behind a modal dialog
    // Ctrl/Alt shortcuts beat pane hotkeys and also work in text fields, except the fields' own editing keys
    if (mod && id && !(typing && TEXT_KEYS.has(k))) return e.preventDefault(), void app.run(id);
    if (layout.hovered?.onKey?.(e)) return e.preventDefault();
    if (!typing && !mod && id) e.preventDefault(), void app.run(id);
  });

  const title = () => { document.title = `${app.dirty ? '*' : ''}${app.fileName} – Nodeforge`; };
  app.on('dirty', title);
  title();
  void loadRecent();
  return layout;
}
