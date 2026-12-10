import './parms.css';
import { attachVexHighlight } from '../../vex/highlight.ts';
import type { App } from '../../app.ts';
import {
  applyPreset, channelNames, clampParm, defaultRamp, expandParms, exprLanguages, foldSpare, insertInstance, isPreset, isRamp, makePreset, multiCount,
  parmSize, readPresets, removeInstance, revertParm, unfoldSpare, writePresets, type Node, type ParmDef, type ParmPreset, type ParmType, type ParmValue,
  type Ramp,
} from '../../core/scene.ts';
import { download, drag, h, pickFile } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { showMenu, type MenuItem } from '../menu.ts';
import { registerPane } from '../panes.ts';
import { formDialog } from '../dialog.ts';
import { setComponent } from '../hou.ts';

const parse = (s: string): number | string => {
  const t = s.trim();
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : t;
};
const fmt = (v: unknown) => (typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : String(v));
const isExpr = (v: unknown) => typeof v === 'string' && v.trim() !== '' && !Number.isFinite(Number(v));
const CHREF = /\bch\w*\s*\(/;
const NUMERIC: ParmType[] = ['float', 'int', 'vec2', 'vec3', 'vec4', 'color'];
const TYPES: ParmType[] = [...NUMERIC, 'toggle', 'string', 'menu', 'path', 'file', 'code', 'ramp', 'button', 'separator', 'label', 'multi'];
const fmtDefault = (v: ParmValue) => (isRamp(v) ? '' : Array.isArray(v) ? v.join(' ') : typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
const parseDefault = (type: ParmType, s: string, menu?: string[]): ParmValue => {
  const size = parmSize(type);
  if (type === 'ramp') return defaultRamp(false);
  if (type === 'multi') return Math.max(0, Math.round(Number(s)) || 0);
  if (type === 'toggle') return s.trim() === '1' || s.trim() === 'true';
  if (type === 'string' || type === 'path' || type === 'code' || type === 'file') return s;
  if (type === 'menu') return menu?.includes(s.trim()) ? s.trim() : menu?.[0] ?? '';
  if (size > 1) return s.split(/[ ,]+/).filter(Boolean).map((x) => Number(x) || 0).concat([0, 0, 0, 0]).slice(0, size);
  return Number(s) || 0;
};
/** Copy Parameter: where it came from (for references) and its evaluated value (for Paste Value). */
let parmClipboard: { path: string; parm: string; value: unknown } | null = null;
const isLocked = (n: Node, name: string) => !!n.lockedParms?.includes(name);
/** Stores an inferred multiparm count before removing the instance values it was inferred from. */
const pinCount = (n: Node, d: ParmDef) => {
  const m = d.multi ? n.parmDef(d.multi) : undefined;
  if (m && !(m.name in n.parms)) n.parms[m.name] = multiCount(m, n);
};
const storage = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

export class ParmsPane {
  private app: App;
  private root: HTMLElement;
  private node: Node | null = null;
  private folder = new Map<string, string>(); // node type + folder path -> active sub-folder
  private showExpr = new Set<string>(); // node id + parm: show expression text instead of the value
  private closed = new Set<string>(); // collapsed folder sections (node type + path) and multiparm instances (node id + parm + number)
  private scrubbing = false;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.root = h('div', { className: 'parms' });
    host.append(this.root);
    this.off.push(app.on('selection', () => this.show(app.current)));
    this.off.push(app.on('loaded', () => this.show(app.current)));
    const soft = () => { if (!this.scrubbing && !this.root.contains(document.activeElement)) this.render(); else this.updateStatus(); };
    this.off.push(app.on('changed', soft), app.on('frame', soft));
    this.show(app.current);
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  show(n: Node | null): void {
    this.node = n;
    this.render();
  }

  private updateStatus(): void {
    const box = this.root.querySelector<HTMLElement>('.perror');
    const n = this.node;
    if (!box || !n) return;
    box.hidden = !n.error && !n.warning;
    box.className = 'perror' + (n.error ? '' : ' warn');
    box.textContent = n.error ?? n.warning ?? '';
  }

  render(): void {
    const n = this.node && this.app.scene.nodesById.get(this.node.id) === this.node ? this.node : null;
    this.root.replaceChildren();
    if (!n) {
      this.root.append(h('div', { className: 'empty' }, 'No node selected.'));
      return;
    }
    const def = n.def, sc = this.app.scene;
    // per-parm evaluation so one failing expression doesn't blank the others
    const p: Record<string, any> = {}, errs: Record<string, string> = {};
    for (const d of n.allParms()) {
      try { p[d.name] = sc.evalParm(n, d, sc.frame, 0); } catch (e) { errs[d.name] = (e as Error).message; }
    }
    const name = h('input', { type: 'text', className: 'pname', value: n.name, 'aria-label': 'Node name', title: n.path() });
    name.addEventListener('change', () => {
      n.name = n.parent!.uniqueName(name.value.trim() || n.name);
      sc.touch();
      this.app.changed();
    });
    const gear = h('button', { className: 'icon-btn', title: 'Parameter interface', 'aria-label': 'Parameter interface' }, '⚙');
    gear.addEventListener('click', (e) => showMenu(this.gearMenu(n), e.clientX, e.clientY));
    const help = h('button', { className: 'icon-btn', title: 'Help', 'aria-label': 'Help', onclick: () => this.app.run('help.node') }, '?');
    const lang = n.exprLang && n.exprLang !== 'hscript' ? n.exprLang : '';
    const badge = lang ? h('span', { className: 'langbadge', title: `Parameter expressions on this node are ${lang} (gear menu > Expression Language)` }, lang === 'python' ? 'Py' : lang) : null;
    this.root.append(
      h('div', { className: 'ph' }, h('span', { className: 'ph-ico', innerHTML: iconSvg(def.icon, def.label) }), h('span', { className: 'ptype' }, def.label), badge, name, gear, help),
      h('div', { className: 'perror', hidden: true }),
    );
    this.updateStatus();

    const all = n.allParms().filter((d) => !d.hideWhen?.(p));
    this.root.append(this.group(n, all, p, errs, ''));
    if (!all.length) this.root.append(h('div', { className: 'empty' }, 'No parameters.'));
    if (n.def.type === 'attribwrangle' || n.spare.length) this.root.append(this.spareHint(n));
  }

  /** Rows of folder `prefix`, then its sub-folders: collapsible sections, then tabs ('A/B' nests B inside A). */
  private group(n: Node, all: ParmDef[], p: Record<string, any>, errs: Record<string, string>, prefix: string): HTMLElement {
    const box = h('div', { className: 'prows' });
    const inside = all.filter((d) => !prefix || d.folder === prefix || d.folder?.startsWith(prefix + '/'));
    const rest = (d: ParmDef) => (d.folder ?? '').slice(prefix ? prefix.length + 1 : 0);
    for (const d of inside) if (!rest(d) && !d.multi) box.append(d.type === 'multi' ? this.multiBlock(n, d, all, p, errs) : this.row(n, d, p, errs));
    const folders = [...new Set(inside.map((d) => rest(d).split('/')[0]).filter(Boolean))];
    const collapsible = (f: string) => inside.some((d) => d.collapsible && rest(d) === f);
    for (const f of folders.filter(collapsible)) {
      const path = prefix ? `${prefix}/${f}` : f, key = n.type + '|' + path, open = !this.closed.has(key);
      const head = h('button', { className: 'fold-head', 'aria-expanded': open }, h('span', { className: 'fold-arrow' }, open ? '▾' : '▸'), f);
      head.addEventListener('click', () => { if (!this.closed.delete(key)) this.closed.add(key); this.render(); });
      box.append(h('div', { className: 'fold-sec' }, head, open ? this.group(n, all, p, errs, path) : null));
    }
    const subs = folders.filter((f) => !collapsible(f));
    if (!subs.length) return box;
    const key = n.type + '|' + prefix;
    let active = this.folder.get(key);
    if (!active || !subs.includes(active)) active = subs[0];
    const tabs = h('div', { className: 'folder-tabs', role: 'tablist' });
    for (const f of subs) {
      const t = h('button', { className: 'folder-tab' + (f === active ? ' active' : ''), role: 'tab', 'aria-selected': f === active }, f);
      t.addEventListener('click', () => { this.folder.set(key, f); this.render(); });
      tabs.append(t);
    }
    box.append(tabs, h('div', { className: 'folder-body', role: 'tabpanel' }, this.group(n, all, p, errs, prefix ? `${prefix}/${active}` : active)));
    return box;
  }

  /** Multiparm block: the count row (+ / − / Clear), then one numbered, collapsible block per instance. */
  private multiBlock(n: Node, d: ParmDef, all: ParmDef[], p: Record<string, any>, errs: Record<string, string>): HTMLElement {
    const box = h('div', { className: 'pmulti' }, this.row(n, d, p, errs));
    const locked = isLocked(n, d.name);
    const op = (label: string, title: string, fn: () => void) => h('button', {
      className: 'icon-btn', title, 'aria-label': title, disabled: locked,
      onclick: () => { fn(); this.app.scene.touch(); this.app.changed(); this.render(); },
    }, label);
    for (let i = 1, count = multiCount(d, n); i <= count; i++) {
      const key = `${n.id}|${d.name}|${i}`, open = !this.closed.has(key);
      const first = Object.values(p[d.name]?.[i - 1] ?? {}).find((v) => typeof v === 'string' && v); // names the instance while collapsed
      const tog = h('button', { className: 'pinst-tog', 'aria-expanded': open, title: open ? 'Collapse' : 'Expand' }, open ? '▾' : '▸');
      tog.addEventListener('click', () => { if (!this.closed.delete(key)) this.closed.add(key); this.render(); });
      const head = h('div', { className: 'pinst-head' }, tog, h('span', { className: 'pinst-num' }, String(i)),
        h('span', { className: 'pinst-sum' }, open ? '' : String(first ?? '')),
        op('+', `Insert an instance before ${i}`, () => insertInstance(n, d, i)), op('✕', `Remove instance ${i}`, () => removeInstance(n, d, i)));
      const rows = open ? all.filter((x) => x.multi === d.name && x.inst === i).map((x) => this.row(n, x, p, errs)) : [];
      box.append(h('div', { className: 'pinst' + (open ? '' : ' closed'), role: 'group', 'aria-label': `${d.label} ${i}` }, head, ...rows));
    }
    return box;
  }

  private spareHint(n: Node): HTMLElement {
    const btn = h('button', {}, 'Create spare parameters from ch() calls');
    btn.addEventListener('click', () => {
      const code = String(n.parms.snippet ?? '');
      const found = [...code.matchAll(/\bch([fivs]?|ramp)\s*\(\s*["']([\w]+)["']/g)];
      let added = 0;
      for (const [, kind, name] of found) {
        if (n.parmDef(name)) continue;
        n.spare.push(kind === 'ramp' ? { name, label: name, type: 'ramp', default: defaultRamp(false) } : kind === 'v' ? { name, label: name, type: 'vec3', default: [0, 0, 0] } : kind === 's' ? { name, label: name, type: 'string', default: '' } : { name, label: name, type: kind === 'i' ? 'int' : 'float', default: 0 });
        added++;
      }
      this.app.status(added ? `Added ${added} spare parameter(s)` : 'No new ch() references found');
      this.app.changed();
      this.render();
    });
    return h('div', { className: 'spare-bar' }, btn);
  }

  private gearMenu(n: Node): MenuItem[] {
    const sc = this.app.scene, store = storage(), presets = store ? readPresets(store, n.type) : {}, names = Object.keys(presets);
    const edit = (fn: () => void) => { fn(); sc.touch(); this.app.changed(); this.render(); };
    const locked = () => n.allParms().filter((d) => isLocked(n, d.name));
    const list = (fn: (name: string) => void): MenuItem[] => (names.length ? names.map((name) => ({ label: name, action: () => fn(name) })) : [{ label: 'No presets', disabled: true }]);
    return [
      { label: 'Edit Parameter Interface…', action: () => this.editInterface(n) },
      { label: 'Add Spare Parameter…', action: () => this.addSpare(n) },
      { label: 'Delete Spare Parameters', disabled: !n.spare.length, action: () => { n.spare = []; this.app.changed(); this.render(); } },
      '-',
      { label: 'Save Preset…', disabled: !store, action: () => void this.savePreset(n) },
      { label: 'Load Preset', submenu: list((name) => edit(() => applyPreset(n, presets[name], locked()))) },
      { label: 'Delete Preset', submenu: list((name) => { delete presets[name]; if (this.writePresets(n, presets)) this.app.status(`Deleted preset "${name}"`); }) },
      { label: 'Export Presets…', disabled: !names.length, action: () => download(`${n.def.type}.presets.json`, JSON.stringify({ type: n.type, presets }, null, 1), 'application/json') },
      { label: 'Import Presets…', disabled: !store, action: () => void this.importPresets(n) },
      '-',
      { label: 'Expression Language', submenu: ['hscript', ...Object.keys(exprLanguages).filter((l) => l !== 'hscript')].map((l) => ({
        label: l === 'hscript' ? 'HScript' : l === 'python' ? 'Python' : l, checked: (n.exprLang || 'hscript') === l,
        action: () => edit(() => { n.exprLang = l === 'hscript' ? undefined : l; }),
      })) },
      '-',
      { label: 'Revert All to Defaults', action: () => edit(() => applyPreset(n, { parms: {} }, locked())) },
    ];
  }

  private writePresets(n: Node, presets: Record<string, ParmPreset>): boolean {
    try {
      writePresets(storage()!, n.type, presets);
      return true;
    } catch (e) {
      this.app.status(`Could not store presets: ${(e as Error).message}`, 'error');
      return false;
    }
  }

  private async savePreset(n: Node): Promise<void> {
    const r = await formDialog(`Save Preset — ${n.def.label}`, [{ name: 'name', label: 'Preset Name', value: n.name }]);
    const name = r?.name.trim();
    if (!name) return;
    const presets = readPresets(storage()!, n.type);
    presets[name] = makePreset(n);
    if (this.writePresets(n, presets)) this.app.status(`Saved preset "${name}" for ${n.def.label} nodes`);
  }

  /** Merges presets from a file written by Export Presets (or a bare { name: preset } object). */
  private async importPresets(n: Node): Promise<void> {
    const f = await pickFile('.json,application/json');
    if (!f) return;
    let data: any;
    try { data = JSON.parse(await f.text()); } catch { return this.app.status(`${f.name} is not JSON`, 'error'); }
    if (data?.type && data.type !== n.type) return this.app.status(`${f.name} holds presets for ${data.type}, not ${n.type}`, 'error');
    const found = Object.entries(data && typeof data === 'object' ? data.presets ?? data : {}).filter((e): e is [string, ParmPreset] => isPreset(e[1]));
    if (!found.length) return this.app.status(`No presets found in ${f.name}`, 'warn');
    if (this.writePresets(n, { ...readPresets(storage()!, n.type), ...Object.fromEntries(found) })) this.app.status(`Imported ${found.length} preset(s)`);
  }

  private async addSpare(n: Node): Promise<void> {
    const r = await formDialog('Add Spare Parameter', [
      { name: 'name', label: 'Name', value: 'parm' },
      { name: 'label', label: 'Label', value: 'Parm' },
      { name: 'type', label: 'Type', type: 'select', value: 'float', options: ['float', 'int', 'vec2', 'vec3', 'color', 'toggle', 'string', 'menu', 'ramp'] },
      { name: 'def', label: 'Default', value: '0' },
      { name: 'menu', label: 'Menu items (comma separated)', value: '' },
    ]);
    if (!r) return;
    const type = r.type as ParmType, menu = r.menu.split(',').map((s) => s.trim()).filter(Boolean);
    const name = r.name.trim().replace(/\W/g, '_');
    if (!name || n.parmDef(name)) return this.app.status(`Parameter "${name}" already exists`, 'error');
    n.spare.push({ name, label: r.label || name, type, default: parseDefault(type, r.def, menu), menu: type === 'menu' ? menu : undefined });
    this.app.changed();
    this.render();
  }

  /**
   * Simplified Type Properties: edit, reorder, rename and delete the node's spare parameters. Parameters named with '#'
   * right after a Multiparm Block are its instance template.
   */
  private editInterface(n: Node): void {
    const from = n.spare.flatMap((d) => (d.type === 'multi' ? [d, ...(d.template ?? [])] : [d])); // originals, parallel to the unfolded list
    const work: ParmDef[] = unfoldSpare(n.spare).map((d) => ({ ...d, default: structuredClone(d.default), menu: d.menu && [...d.menu] }));
    const orig = new Map(work.map((w, i) => [w, from[i]]));
    let sel = 0;
    const list = h('div', { className: 'pi-list', role: 'listbox', 'aria-label': 'Spare parameters' });
    const form = h('div', { className: 'pi-form' });
    const msg = h('div', { className: 'pi-msg muted' }, `Only spare parameters can be edited; built-in ${n.def.label} parameters are fixed. Parameters named with # after a multi parameter are repeated per instance.`);
    const draw = () => {
      sel = Math.max(0, Math.min(sel, work.length - 1));
      list.replaceChildren(...work.map((d, i) => h('div', { className: 'pi-item' + (i === sel ? ' on' : '') + (d.name.includes('#') ? ' sub' : ''), role: 'option', 'aria-selected': i === sel, onclick: () => { sel = i; draw(); } },
        d.type === 'separator' ? '———' : d.label || d.name, h('span', { className: 'muted' }, `  ${d.name} · ${d.type}`))));
      form.replaceChildren();
      const d = work[sel];
      if (!d) return void form.append(h('div', { className: 'empty' }, 'No spare parameters. Use + to add one.'));
      const field = (label: string, input: HTMLElement) => form.append(h('label', { className: 'dlg-row' }, h('span', {}, label), input));
      const text = (label: string, value: string, set: (v: string) => void) => {
        const i = h('input', { type: 'text', value });
        i.addEventListener('change', () => { set(i.value); draw(); });
        field(label, i);
      };
      const select = (label: string, options: [string, string][], value: string, set: (v: string) => void) => {
        const s = h('select', {}, ...options.map(([v, text]) => h('option', { value: v, selected: v === value }, text)));
        s.addEventListener('change', () => { set(s.value); draw(); });
        field(label, s);
      };
      text('Name', d.name, (v) => { d.name = v.trim().replace(/[^\w#]/g, '_') || d.name; });
      text('Label', d.label, (v) => { d.label = v; });
      select('Type', TYPES.map((t) => [t, t]), d.type, (v) => { d.type = v as ParmType; d.default = parseDefault(d.type, fmtDefault(d.default), d.menu); });
      if (d.type === 'menu') text('Menu Items', (d.menu ?? []).join(', '), (v) => { d.menu = v.split(',').map((s) => s.trim()).filter(Boolean); d.default = parseDefault('menu', String(d.default), d.menu); });
      if (!['ramp', 'button', 'separator', 'label'].includes(d.type)) text(d.type === 'multi' ? 'Default Instances' : 'Default', fmtDefault(d.default), (v) => { d.default = parseDefault(d.type, v, d.menu); });
      const bound = (v: string) => (v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
      if (d.type === 'float' || d.type === 'int') {
        text('Range Min', d.min?.toString() ?? '', (v) => { d.min = bound(v); });
        text('Range Max', d.max?.toString() ?? '', (v) => { d.max = bound(v); });
        select('Hard Limits', [['', 'None'], ['min', 'Min'], ['max', 'Max'], ['both', 'Min and Max']], d.hard ?? '', (v) => { d.hard = (v || undefined) as ParmDef['hard']; });
      }
      if (!d.name.includes('#')) { // instance parms always sit in their block's folder
        text('Folder', d.folder ?? '', (v) => { d.folder = v.trim().replace(/^\/+|\/+$/g, '') || undefined; });
        if (d.folder) select('Folder Type', [['', 'Tabs'], ['1', 'Collapsible']], d.collapsible ? '1' : '', (v) => { d.collapsible = !!v || undefined; });
      }
      text('Help', d.help ?? '', (v) => { d.help = v.trim() || undefined; });
    };
    const tool = (label: string, title: string, fn: () => void) => h('button', { className: 'icon-btn', title, 'aria-label': title, onclick: () => { fn(); draw(); } }, label);
    const swap = (a: number, b: number) => { if (b >= 0 && b < work.length) { [work[a], work[b]] = [work[b], work[a]]; sel = b; } };
    const tools = h('div', { className: 'pi-tools' },
      tool('+', 'Add parameter (inside a multi parameter when one or its instance parameters are selected)', () => {
        const inBlock = !!work[sel] && (work[sel].type === 'multi' || work[sel].name.includes('#'));
        const name = (i: number) => 'parm' + i + (inBlock ? '#' : '');
        let i = 1;
        while (n.def.parms.some((p) => p.name === name(i)) || work.some((p) => p.name === name(i))) i++;
        work.splice(sel + 1, 0, { name: name(i), label: 'Parm ' + i, type: 'float', default: 0, folder: inBlock ? undefined : work[sel]?.folder });
        sel = Math.min(sel + 1, work.length - 1);
      }),
      tool('▲', 'Move up', () => swap(sel, sel - 1)),
      tool('▼', 'Move down', () => swap(sel, sel + 1)),
      tool('✕', 'Delete parameter', () => { work.splice(sel, 1); }));
    const close = () => overlay.remove();
    const accept = () => {
      const fail = (text: string) => void ((msg.textContent = text), msg.classList.add('err'));
      const names = work.map((w) => w.name);
      const bad = names.find((x, i) => names.indexOf(x) !== i || n.def.parms.some((p) => p.name === x));
      if (bad) return fail(`Parameter name "${bad}" is used twice.`);
      let spare: ParmDef[];
      try { spare = foldSpare(work); } catch (e) { return fail((e as Error).message); }
      // carry values and keys over renames, instance by instance; new or retyped parms start at their default
      const inst = (t: ParmDef, i: number) => ({ ...t, name: t.name.replaceAll('#', String(i)) });
      const pairs: [ParmDef, ParmDef][] = [];
      for (const w of spare) {
        const o = orig.get(w);
        if (!o || o.type !== w.type) continue;
        pairs.push([o, w]);
        for (let i = 1, count = w.type === 'multi' ? multiCount(o, n) : 0; i <= count; i++)
          for (const t of w.template ?? []) {
            const ot = orig.get(t);
            if (ot?.type === t.type) pairs.push([inst(ot, i), inst(t, i)]);
          }
      }
      const parms = { ...n.parms }, chans = { ...n.channels };
      for (const s of expandParms(n.spare, n)) {
        delete n.parms[s.name];
        for (const c of channelNames(s)) delete n.channels[c];
      }
      for (const [o, w] of pairs) {
        if (o.name in parms) n.parms[w.name] = parms[o.name];
        const nc = channelNames(w);
        channelNames(o).forEach((c, i) => { if (chans[c]) n.channels[nc[i]] = chans[c]; });
      }
      n.spare = spare;
      this.app.scene.touch();
      this.app.changed();
      this.render();
      close();
    };
    const overlay = h('div', { className: 'dlg-overlay' },
      h('div', { className: 'dlg pi-dlg', role: 'dialog', 'aria-label': 'Edit Parameter Interface' },
        h('div', { className: 'dlg-title' }, `Edit Parameter Interface — ${n.path()}`),
        h('div', { className: 'dlg-body' }, h('div', { className: 'pi-main' }, h('div', { className: 'pi-side' }, list, tools), form), msg),
        h('div', { className: 'dlg-buttons' }, h('button', { className: 'primary', onclick: accept }, 'Accept'), h('button', { onclick: close }, 'Cancel'))));
    overlay.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') close();
    });
    document.body.append(overlay);
    draw();
  }

  /** Larger editor for one component's expression (Ctrl+E). */
  private async editExpr(n: Node, d: ParmDef, k: number): Promise<void> {
    const chan = channelNames(d)[k];
    if (chan && n.channels[chan]?.length) return this.app.status(`${chan} is keyframed: delete its channel to use an expression`, 'warn');
    const raw = n.parms[d.name] ?? d.default;
    const cur = Array.isArray(raw) ? raw[k] : raw;
    const r = await formDialog(`Edit Expression — ${n.name}/${chan ?? d.name}`, [{ name: 'expr', label: '', type: 'textarea', value: fmt(cur ?? '') }]);
    if (!r) return;
    setComponent(n, d, k, d.type === 'string' || d.type === 'path' ? r.expr : parse(r.expr));
    this.app.changed();
    this.render();
  }

  // ------------------------------------------------------------------------------------ rows

  private set(n: Node, d: ParmDef, v: ParmValue, commit = true): void {
    try {
      this.app.scene.setParm(n, d.name, typeof v === 'number' ? clampParm(d, v) : v);
    } catch (e) {
      return this.app.status((e as Error).message, 'error');
    }
    this.app.changed(commit);
  }

  /** Keys every channel of a parm at the current frame (Alt+click on the label). */
  private keyAll(n: Node, d: ParmDef): void {
    const sc = this.app.scene;
    try {
      const v = sc.parm(n, d.name);
      channelNames(d).forEach((c, k) => sc.setKey(n, c, sc.frame, +(Array.isArray(v) ? v[k] : v)));
    } catch (e) {
      return this.app.status((e as Error).message, 'error');
    }
    this.app.changed();
    this.render();
  }

  private row(n: Node, d: ParmDef, p: Record<string, any>, errs: Record<string, string>): HTMLElement {
    if (d.type === 'separator') return h('hr', { className: 'psep' });
    if (d.type === 'label') return h('div', { className: 'plabel' }, d.label);
    const sc = this.app.scene;
    const raw = n.parms[d.name] ?? d.default;
    const comps = Array.isArray(raw) ? raw : [raw];
    const chans = channelNames(d);
    const ekey = n.id + '.' + d.name;
    const locked = isLocked(n, d.name);
    const hasExpr = chans.length > 0 && comps.some(isExpr);
    const changed = d.type === 'multi' ? multiCount(d, n) !== Number(d.default)
      : (d.name in n.parms && JSON.stringify(n.parms[d.name]) !== JSON.stringify(d.default)) || chans.some((c) => n.channels[c]?.length);
    const tip = [
      d.label,
      `Parameter: ${d.name}${d.type === 'multi' ? ' (number of instances)' : chans.length > 1 ? `    Channels: ${chans.join(' ')}` : ''}`,
      d.help,
      locked && 'Locked: right-click > Lock Parameter to unlock.',
      hasExpr && `Click the label to show the ${this.showExpr.has(ekey) ? 'value' : 'expression'}.`,
    ].filter(Boolean).join('\n');
    const label = h('label', { className: 'pl' + (changed ? ' changed' : '') + (hasExpr ? ' exprlabel' : ''), title: tip }, d.label);
    const fields = h('div', { className: 'pf' });
    const row = h('div', { className: 'prow' + (d.type === 'code' || d.type === 'ramp' ? ' wide' : '') + (locked ? ' locked' : '') }, label, fields);
    const menu = (e: MouseEvent, k = 0) => { e.preventDefault(); showMenu(this.parmMenu(n, d, k), e.clientX, e.clientY); };
    const ctrlE = (k: number) => (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') { e.preventDefault(); void this.editExpr(n, d, k); } };
    label.addEventListener('contextmenu', (e) => menu(e));
    label.addEventListener('click', (e) => {
      if (e.altKey && chans.length) return this.keyAll(n, d);
      if (!hasExpr) return;
      if (!this.showExpr.delete(ekey)) this.showExpr.add(ekey);
      this.render();
    });

    // number field for component k: green when keyed (bright on a key), blue for expressions, teal for ch() references
    const num = (k: number) => {
      const chan = chans[k], value = comps[k] ?? 0, keys = n.channels[chan];
      const ev = Array.isArray(p[d.name]) ? p[d.name][k] : p[d.name];
      const keyed = !!keys?.length, expr = !keyed && isExpr(value), showRaw = expr && this.showExpr.has(ekey);
      const inp = h('input', { type: 'text', value: (keyed || (expr && !showRaw)) && ev !== undefined ? fmt(ev) : fmt(value), 'aria-label': `${d.label} ${chan}` });
      inp.className = keyed ? (keys.some((key) => key.f === sc.frame) ? 'keyed onkey' : 'keyed') : expr ? (ev === undefined ? 'expr err' : CHREF.test(String(value)) ? 'expr chref' : 'expr') : '';
      if (expr) {
        inp.title = ev === undefined ? `${value}\n${errs[d.name] ?? 'Expression error'}` : showRaw ? `= ${fmt(ev)}` : String(value);
        if (!showRaw && ev !== undefined) { // edit the expression text, show the value again when left unchanged
          inp.addEventListener('focus', () => { inp.value = String(value); inp.select(); });
          inp.addEventListener('blur', () => { if (inp.value === String(value)) inp.value = fmt(ev); });
        }
      }
      inp.addEventListener('change', () => {
        let v = parse(inp.value);
        if (typeof v === 'number' && chans.length === 1) v = clampParm(d, v);
        if (keyed && typeof v === 'number') sc.setKey(n, chan, sc.frame, v);
        else setComponent(n, d, k, v);
        this.app.changed();
      });
      inp.addEventListener('keydown', ctrlE(k));
      inp.addEventListener('contextmenu', (e) => menu(e, k));
      this.ladder(inp, n, d, k);
      return inp;
    };

    switch (d.type) {
      case 'float':
      case 'int': {
        fields.classList.add('nums');
        const inp = num(0);
        fields.append(inp);
        if (d.min !== undefined && d.max !== undefined) {
          // animated values move the slider but are edited in the field
          const animated = typeof raw !== 'number' || !!n.channels[d.name]?.length;
          const slider = h('input', {
            type: 'range', min: String(d.min), max: String(d.max), step: d.type === 'int' ? '1' : 'any', value: String(animated ? p[d.name] ?? d.min : raw),
            disabled: animated, 'aria-label': d.label, title: d.hard ? `Range ${d.min} to ${d.max} (hard ${d.hard === 'both' ? 'limits' : d.hard})` : `Range ${d.min} to ${d.max}`,
          });
          slider.addEventListener('input', () => { inp.value = slider.value; this.set(n, d, +slider.value, false); });
          slider.addEventListener('change', () => this.app.changed());
          fields.append(slider);
        }
        if (!locked) this.scrub(label, n, d, inp);
        break;
      }
      case 'multi': {
        const count = multiCount(d, n);
        const inp = h('input', { type: 'text', className: 'mcount', value: String(count), 'aria-label': `${d.label}: number of instances` });
        inp.addEventListener('change', () => { this.set(n, d, parse(inp.value)); this.render(); }); // setParm rejects non-numbers
        const op = (text: string, title: string, fn: () => void) => h('button', { className: 'icon-btn', title, 'aria-label': title, onclick: () => { fn(); sc.touch(); this.app.changed(); this.render(); } }, text);
        fields.append(inp,
          op('+', 'Add an instance', () => insertInstance(n, d, count + 1)),
          op('−', 'Remove the last instance', () => { if (count) removeInstance(n, d, count); }),
          op('Clear', 'Remove all instances', () => sc.setParm(n, d.name, 0)));
        break;
      }
      case 'vec2': case 'vec3': case 'vec4': case 'color': {
        fields.classList.add('nums', d.type === 'vec4' ? 'n4' : 'n3');
        if (d.type === 'color') {
          const c = (p[d.name] ?? [1, 1, 1]) as number[];
          const hex = '#' + c.map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0')).join('');
          const sw = h('input', { type: 'color', value: hex, className: 'swatch', 'aria-label': `${d.label} color` });
          sw.addEventListener('change', () => this.set(n, d, [1, 3, 5].map((i) => parseInt(sw.value.slice(i, i + 2), 16) / 255)));
          fields.append(sw);
        }
        chans.forEach((_, k) => fields.append(num(k)));
        break;
      }
      case 'toggle': {
        const keyed = !!n.channels[d.name]?.length;
        const cb = h('input', { type: 'checkbox', checked: !!p[d.name], 'aria-label': d.label });
        cb.addEventListener('change', () => {
          if (keyed) { sc.setKey(n, d.name, sc.frame, +cb.checked); this.app.changed(); }
          else this.set(n, d, cb.checked);
        });
        // Houdini puts the checkbox in the field column with the label after it
        const tl = h('label', { className: 'ptoggle' + (changed ? ' changed' : '') + (keyed ? ' keyed' : ''), title: tip }, cb, h('span', {}, d.label));
        tl.addEventListener('contextmenu', (e) => menu(e));
        tl.addEventListener('click', (e) => { if (e.altKey) { e.preventDefault(); this.keyAll(n, d); } });
        label.textContent = '';
        fields.append(tl);
        break;
      }
      case 'menu': {
        const sel = h('select', { 'aria-label': d.label }, ...(d.menu ?? []).map((m, i) => h('option', { value: m, selected: m === raw }, d.menuLabels?.[i] ?? m)));
        sel.addEventListener('change', () => this.set(n, d, sel.value));
        fields.append(sel);
        break;
      }
      case 'string': case 'path': {
        const inp = h('input', { type: 'text', value: String(raw), 'aria-label': d.label, title: String(p[d.name] ?? errs[d.name] ?? '') });
        if (String(raw).includes('`')) inp.className = 'expr';
        inp.addEventListener('change', () => this.set(n, d, inp.value));
        inp.addEventListener('keydown', ctrlE(0));
        fields.append(inp);
        if (d.type === 'path') {
          const pick = h('button', { className: 'icon-btn', title: 'Choose node', 'aria-label': 'Choose node' }, '⌖');
          pick.addEventListener('click', (e) => {
            const items: MenuItem[] = [...this.app.scene.walk()].filter((x) => x.context === 'obj' || x.context === 'sop' || x.context === 'mat' || x.context === 'cop').slice(0, 300).map((x) => ({ label: x.path(), action: () => this.set(n, d, x.path()) }));
            showMenu(items.length ? items : [{ label: 'No nodes', disabled: true }], e.clientX, e.clientY);
          });
          fields.append(pick);
        }
        break;
      }
      case 'code': {
        const ta = h('textarea', { value: String(raw), spellcheck: false, 'aria-label': d.label, className: 'code' });
        const apply = () => { if (ta.value !== String(n.parms[d.name] ?? d.default)) this.set(n, d, ta.value); };
        ta.addEventListener('blur', apply);
        ta.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); apply(); }
          if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end'); }
        });
        fields.append(d.label === 'VEXpression' ? attachVexHighlight(ta) : ta);
        break;
      }
      case 'file': {
        const info = h('span', { className: 'muted' }, raw ? `${String(raw).length.toLocaleString()} bytes loaded` : 'nothing loaded');
        const btn = h('button', {}, 'Load…');
        btn.addEventListener('click', async () => {
          const f = await pickFile('*/*');
          if (!f) return;
          const text = BINARY_FILE.test(f.name) ? await toDataURL(f) : await f.text();
          this.set(n, d, text);
          this.render();
        });
        const clear = h('button', {}, 'Clear');
        clear.addEventListener('click', () => this.set(n, d, ''));
        fields.append(btn, clear, info);
        break;
      }
      case 'button': {
        const btn = h('button', { className: 'pbutton', title: tip }, d.label);
        btn.addEventListener('click', async () => {
          try {
            await n.def.buttons?.[d.name]?.(n, sc);
            this.app.changed();
          } catch (e) {
            this.app.status((e as Error).message, 'error');
          }
        });
        label.textContent = '';
        fields.append(btn);
        break;
      }
      case 'ramp':
        fields.append(this.rampWidget(n, d, isRamp(raw) ? raw : defaultRamp()));
        break;
    }
    // locked: every control is disabled; the label's menu still offers Lock Parameter to unlock
    if (locked) for (const el of fields.querySelectorAll<HTMLInputElement>('input, select, textarea, button, canvas')) { el.disabled = true; el.inert = true; }
    return row;
  }

  private scrub(label: HTMLElement, n: Node, d: ParmDef, inp: HTMLInputElement): void {
    if (typeof (n.parms[d.name] ?? d.default) === 'number' && !n.channels[d.name]?.length) label.classList.add('scrub');
    label.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.altKey) return;
      const start = n.parms[d.name] ?? d.default;
      if (typeof start !== 'number' || n.channels[d.name]?.length) return;
      const x0 = e.clientX, step = d.step ?? (d.type === 'int' ? 0.2 : 0.01);
      this.scrubbing = true;
      drag((m) => {
        let v = start + (m.clientX - x0) * step * (m.shiftKey ? 10 : 1) * (m.ctrlKey ? 0.1 : 1);
        v = d.type === 'int' ? Math.round(v) : Math.round(v * 1e4) / 1e4;
        if (d.min !== undefined && d.type === 'int') v = Math.max(d.min, v);
        v = clampParm(d, v);
        inp.value = String(v);
        this.set(n, d, v, false);
      }, () => {
        this.scrubbing = false;
        this.app.changed();
      });
    });
  }

  /** Middle-drag on a number field: Houdini's value ladder. Up/down picks the step, left/right changes the value. */
  private ladder(inp: HTMLInputElement, n: Node, d: ParmDef, k: number): void {
    inp.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); }); // no autoscroll / focus
    inp.addEventListener('pointerdown', (e) => {
      if (e.button !== 1 || isLocked(n, d.name)) return;
      e.preventDefault();
      const sc = this.app.scene, chan = channelNames(d)[k], keyed = !!n.channels[chan]?.length;
      const raw = n.parms[d.name] ?? d.default, cur = Array.isArray(raw) ? raw[k] : raw;
      if (!keyed && typeof cur !== 'number') return; // expressions have no ladder
      let v: number;
      try { const ev = sc.parm(n, d.name); v = Number(Array.isArray(ev) ? ev[k] : ev); } catch { return; }
      const steps = d.type === 'int' ? [100, 10, 1] : [100, 10, 1, 0.1, 0.01, 0.001];
      const CELL = 24, first = d.type === 'int' ? 2 : 3;
      const cells = steps.map((s) => h('div', { className: 'ladder-cell' }, String(s)));
      const box = h('div', { className: 'ladder' }, ...cells);
      const top = e.clientY - CELL * (first + 0.5);
      Object.assign(box.style, { left: e.clientX - 36 + 'px', top: top + 'px' });
      document.body.append(box);
      let idx = -1, base = v, x0 = e.clientX, moved = false;
      const pick = (m: PointerEvent) => {
        const i = Math.max(0, Math.min(steps.length - 1, Math.floor((m.clientY - top) / CELL)));
        if (i === idx) return;
        idx = i;
        base = v;
        x0 = m.clientX;
        cells.forEach((c, j) => c.classList.toggle('on', j === i));
        cells[i].dataset.v = fmt(v);
      };
      pick(e);
      this.scrubbing = true;
      drag((m) => {
        pick(m);
        v = base + Math.round((m.clientX - x0) / 10) * steps[idx];
        v = d.type === 'int' ? Math.round(v) : Math.round(v * 1e6) / 1e6;
        if (parmSize(d.type) === 1) v = clampParm(d, v);
        cells[idx].dataset.v = inp.value = fmt(v);
        if (keyed) sc.setKey(n, chan, sc.frame, v);
        else setComponent(n, d, k, v);
        moved = true;
        this.app.changed(false);
      }, () => {
        box.remove();
        this.scrubbing = false;
        if (moved) this.app.changed();
      });
    });
  }

  private parmMenu(n: Node, d: ParmDef, k = 0): MenuItem[] {
    const sc = this.app.scene, chans = channelNames(d), locked = isLocked(n, d.name), clip = parmClipboard;
    const hasKeys = chans.some((c) => n.channels[c]?.length);
    const onKey = chans.some((c) => n.channels[c]?.some((key) => key.f === sc.frame));
    const refable = NUMERIC.includes(d.type) || ['toggle', 'string', 'path'].includes(d.type);
    const parent = n.parent?.owner;
    const edit = (fn: () => void) => {
      try { fn(); } catch (e) { this.app.status((e as Error).message, 'error'); }
      sc.touch();
      this.app.changed();
      this.render();
    };
    const items: MenuItem[] = [
      { label: 'Revert to Default', disabled: locked, action: () => edit(() => { pinCount(n, d); revertParm(n, d); }) },
      { label: 'Lock Parameter', checked: locked, disabled: d.type === 'button', action: () => edit(() => {
        const s = new Set(n.lockedParms);
        if (!s.delete(d.name)) s.add(d.name);
        n.lockedParms = s.size ? [...s] : undefined;
      }) },
      '-',
      { label: 'Set Keyframe', key: 'Alt+LMB', disabled: !chans.length || locked, action: () => this.keyAll(n, d) },
      { label: 'Delete Keyframe', disabled: !onKey || locked, action: () => edit(() => {
        pinCount(n, d);
        for (const c of chans) {
          const ks = n.channels[c]?.filter((key) => key.f !== sc.frame);
          if (ks?.length) n.channels[c] = ks;
          else delete n.channels[c];
        }
      }) },
      { label: 'Delete Channels', disabled: !hasKeys || locked, action: () => edit(() => { pinCount(n, d); sc.deleteChannels(n, d); }) },
      '-',
      { label: 'Edit Expression…', key: 'Ctrl+E', disabled: !refable || locked || !!n.channels[chans[k]]?.length, action: () => void this.editExpr(n, d, k) },
      '-',
      { label: 'Copy Parameter', disabled: d.type === 'multi' || d.type === 'button', action: () => {
        let value: unknown;
        try { value = sc.parm(n, d.name); } catch { value = n.parms[d.name] ?? d.default; }
        parmClipboard = { path: n.path(), parm: d.name, value };
      } },
      { label: 'Paste Value', disabled: !clip || locked || d.type === 'multi' || d.type === 'button', action: () => edit(() => this.pasteValue(n, d, clip!.value)) },
      { label: 'Paste Relative Reference', disabled: !clip || locked || !refable, action: () => {
        const src = sc.node(clip!.path);
        if (!src) return this.app.status(`${clip!.path} no longer exists`, 'warn');
        const rel = relPath(n, src);
        const sd = src.parmDef(clip!.parm);
        const size = parmSize(d.type);
        const ref = (k: number) => `ch("${rel}/${sd ? channelNames(sd)[k] ?? sd.name : clip!.parm}")`;
        this.set(n, d, size > 1 ? Array.from({ length: size }, (_, k) => ref(k)) : d.type === 'string' || d.type === 'path' ? '`chs("' + rel + '/' + clip!.parm + '")`' : ref(0));
        this.render();
      } },
    ];
    if (parent && parent.net && parent.context === n.context && d.type !== 'multi' && (parent.def.type === 'subnet' || parent.def.asset || parent.def.childContext === n.context))
      items.push('-', { label: `Promote to ${parent.name}`, action: () => {
        let name = d.name;
        for (let i = 2; parent.parmDef(name); i++) name = d.name + i;
        parent.spare.push({ ...d, name, hideWhen: undefined, folder: undefined, multi: undefined, inst: undefined });
        const size = parmSize(d.type);
        if (size > 1) parent.parms[name] = n.parms[d.name] ?? d.default;
        const ref = (k: number) => `ch("../${size > 1 ? channelNames({ ...d, name })[k] : name}")`;
        this.set(n, d, size > 1 ? Array.from({ length: size }, (_, k) => ref(k)) : d.type === 'string' || d.type === 'menu' ? n.parms[d.name] ?? d.default : ref(0));
        this.app.status(`Promoted ${d.name} to ${parent.path()}`);
        this.render();
      } });
    return items;
  }

  /** Paste Value: the copied (evaluated) value, component by component; keyed components get a key at this frame. */
  private pasteValue(n: Node, d: ParmDef, v: unknown): void {
    const sc = this.app.scene, chans = channelNames(d), at = (k: number) => (Array.isArray(v) ? v[k] ?? v[0] : v);
    if (d.type === 'ramp') return void (isRamp(v) && sc.setParm(n, d.name, structuredClone(v)));
    if (!chans.length) return sc.setParm(n, d.name, String(at(0)));
    chans.forEach((c, k) => {
      const x = Number(at(k)) || 0;
      if (n.channels[c]?.length) sc.setKey(n, c, sc.frame, x);
      else setComponent(n, d, k, d.type === 'toggle' ? !!x : chans.length === 1 ? clampParm(d, x) : x);
    });
  }

  // ------------------------------------------------------------------------------------ ramp widget

  private rampWidget(n: Node, d: ParmDef, ramp: Ramp): HTMLElement {
    const r: Ramp = structuredClone(ramp);
    let sel = 0;
    const cv = h('canvas', { className: 'ramp', width: 300, height: 48 });
    const value = h('div', { className: 'ramp-val' });
    const commit = (final = true) => this.set(n, d, structuredClone(r), final);
    const draw = () => {
      const g = cv.getContext('2d');
      if (!g) return;
      const w = cv.width, ht = cv.height;
      g.clearRect(0, 0, w, ht);
      const keys = [...r.keys].sort((a, b) => a.t - b.t);
      const at = (t: number) => {
        if (t <= keys[0].t) return keys[0].v;
        for (let i = 0; i < keys.length - 1; i++) if (t <= keys[i + 1].t) {
          const u = (t - keys[i].t) / (keys[i + 1].t - keys[i].t || 1);
          const a = keys[i].v, b = keys[i + 1].v;
          return typeof a === 'number' ? a + ((b as number) - a) * u : (a as number[]).map((x, k) => x + ((b as number[])[k] - x) * u);
        }
        return keys[keys.length - 1].v;
      };
      if (r.color) {
        for (let x = 0; x < w; x++) {
          const c = at(x / (w - 1)) as number[];
          g.fillStyle = `rgb(${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)).join(',')})`;
          g.fillRect(x, 0, 1, ht - 10);
        }
      } else {
        g.fillStyle = '#262626';
        g.fillRect(0, 0, w, ht - 10);
        g.beginPath();
        for (let x = 0; x < w; x++) g.lineTo(x, (ht - 12) * (1 - (at(x / (w - 1)) as number)) + 1);
        g.lineTo(w, ht - 10), g.lineTo(0, ht - 10);
        g.fillStyle = '#5b7da6';
        g.fill();
      }
      r.keys.forEach((k, i) => {
        g.fillStyle = i === sel ? '#ffcc33' : '#ddd';
        g.beginPath();
        g.moveTo(k.t * (w - 1), ht - 10), g.lineTo(k.t * (w - 1) - 5, ht), g.lineTo(k.t * (w - 1) + 5, ht);
        g.fill();
      });
      const k = r.keys[sel];
      value.replaceChildren();
      if (!k) return;
      const pos = h('input', { type: 'text', value: fmt(k.t), 'aria-label': 'Key position' });
      pos.addEventListener('change', () => { k.t = Math.min(1, Math.max(0, +pos.value || 0)); commit(); });
      value.append(h('span', { className: 'muted' }, 'Pos'), pos);
      if (r.color) {
        const c = k.v as number[];
        const sw = h('input', { type: 'color', className: 'swatch', value: '#' + c.map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0')).join(''), 'aria-label': 'Key color' });
        sw.addEventListener('change', () => { k.v = [1, 3, 5].map((i) => parseInt(sw.value.slice(i, i + 2), 16) / 255); commit(); });
        value.append(h('span', { className: 'muted' }, 'Color'), sw);
      } else {
        const v = h('input', { type: 'text', value: fmt(k.v), 'aria-label': 'Key value' });
        v.addEventListener('change', () => { k.v = +v.value || 0; commit(); });
        value.append(h('span', { className: 'muted' }, 'Value'), v);
      }
      const interp = h('select', { 'aria-label': 'Interpolation' }, ...['linear', 'smooth', 'constant'].map((m) => h('option', { value: m, selected: (k.interp ?? 'linear') === m }, m)));
      interp.addEventListener('change', () => { k.interp = interp.value as any; commit(); });
      value.append(interp);
    };
    cv.addEventListener('pointerdown', (e) => {
      const rect = cv.getBoundingClientRect(), t = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      let i = r.keys.findIndex((k) => Math.abs(k.t - t) * rect.width < 7);
      if (e.button === 2) {
        if (i >= 0 && r.keys.length > 1) { r.keys.splice(i, 1); sel = 0; commit(); }
        return;
      }
      if (i < 0) {
        const keys = [...r.keys].sort((a, b) => a.t - b.t);
        const near = keys.reduce((b, k) => (Math.abs(k.t - t) < Math.abs(b.t - t) ? k : b), keys[0]);
        r.keys.push({ t, v: structuredClone(near.v) });
        i = r.keys.length - 1;
      }
      sel = i;
      this.scrubbing = true;
      draw();
      drag((m) => { r.keys[sel].t = Math.min(1, Math.max(0, (m.clientX - rect.left) / rect.width)); draw(); commit(false); }, () => { this.scrubbing = false; commit(); });
    });
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    queueMicrotask(draw);
    return h('div', { className: 'ramp-wrap' }, cv, value);
  }
}

// binary files are stored as data URLs; readers sniff the decoded bytes (src/core/fileio.ts)
const BINARY_FILE = /\.(png|jpe?g|exr|hdr|webp|tiff?|fbx|abc|glb|stl|ply|bgeo|usdc|usdz|wav|mp3|ogg|flac|m4a|aac|opus|weba|bin)$/i;

function toDataURL(f: File): Promise<string> {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(f); });
}

/** Relative node path from `from` to `to` (Houdini style, via common ancestor). */
export function relPath(from: Node, to: Node): string {
  const chain = (n: Node) => { const out: Node[] = []; for (let c: Node | null = n; c; c = c.parent?.owner ?? null) out.unshift(c); return out; };
  const a = chain(from), b = chain(to);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const ups = a.length - i;
  return [...Array(ups).fill('..'), ...b.slice(i).map((n) => n.name)].join('/') || '.';
}

registerPane({
  id: 'parms', label: 'Parameters',
  create(host, app) {
    const p = new ParmsPane(host, app);
    return { dispose: () => p.dispose() };
  },
});
