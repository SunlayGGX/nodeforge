// Material Palette pane: lists /mat materials with swatches, creates Principled Shaders and assigns them.
import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import type { MaterialDesc } from '../../nodes/mat.ts';
import { h } from '../dom.ts';
import { registerPane } from '../panes.ts';
import { appendToObject } from '../shelf_registry.ts';

/** h() types `style` as a full CSSStyleDeclaration; it accepts partial objects at runtime. */
const S = (s: Partial<CSSStyleDeclaration>) => s as CSSStyleDeclaration;

const css = (c: number[], k = 1) => `rgb(${c.map((x) => Math.round(255 * Math.min(1, Math.max(0, x * k)) ** (1 / 2.2))).join(',')})`;

function swatch(d: MaterialDesc | null): Partial<CSSStyleDeclaration> {
  const c = d?.basecolor ?? [0.5, 0.5, 0.5], gloss = d ? (1 - d.rough) * (0.4 + 0.6 * d.metallic) : 0.2;
  const glow = d && Math.max(...d.emit) > 0;
  return {
    width: '56px', height: '56px', borderRadius: '50%', margin: '0 auto 4px',
    background: `radial-gradient(circle at 35% 30%, rgba(255,255,255,${gloss.toFixed(2)}), ${css(c)} 35%, ${css(c, 0.15)} 100%)`,
    boxShadow: glow ? `0 0 14px ${css(d!.emit)}` : 'none', opacity: d && d.transmission > 0.5 ? '0.6' : '1',
  };
}

/** Material SOP in the current object, else the Material parm of the selected objects. */
function assign(app: App, mat: Node | null): void {
  if (!mat) return app.status('Pick a material in the palette first', 'warn');
  if (app.cwd.context === 'sop') {
    appendToObject(app, 'material', { shop_materialpath: mat.path() });
    return app.status(`Assigned ${mat.path()} with a Material SOP`);
  }
  const objs = app.selection.filter((n) => n.parmDef('shop_materialpath'));
  if (!objs.length) return app.status('Select a geometry object first', 'warn');
  for (const o of objs) app.scene.setParm(o, 'shop_materialpath', mat.path());
  app.changed();
  app.status(`Assigned ${mat.path()} to ${objs.map((o) => o.name).join(', ')}`);
}

registerPane({
  id: 'matpalette', label: 'Material Palette',
  create(host, app) {
    let picked: Node | null = null;
    const list = h('div', { role: 'listbox', 'aria-label': 'Materials', style: S({ flex: '1', overflow: 'auto', display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '8px', alignContent: 'flex-start' }) });
    const draw = () => {
      const mats = app.scene.mgr('mat').list();
      if (picked && !mats.includes(picked)) picked = null;
      list.replaceChildren(...mats.map((n) => {
        const d = app.scene.cook(n) as MaterialDesc | null;
        const el = h('button', {
          role: 'option', 'aria-selected': n === picked, title: `${n.path()} (double-click to edit)`,
          style: S({ width: '84px', padding: '6px 2px', background: 'var(--bg2)', border: n === picked ? '2px solid var(--accent)' : '2px solid var(--field)', borderRadius: '4px', color: 'inherit', overflow: 'hidden', textOverflow: 'ellipsis' }),
        }, h('div', { style: S(swatch(d)) }), n.name);
        el.addEventListener('click', () => { picked = n; draw(); });
        el.addEventListener('dblclick', () => { app.setCwd(n.parent!); app.select([n]); });
        return el;
      }));
      if (!mats.length) list.append(h('span', { className: 'muted' }, 'No materials in /mat yet'));
    };
    const create = () => {
      const net = app.scene.mgr('mat');
      picked = net.add('principledshader', { x: (net.list().length % 6) * 140, y: Math.floor(net.list().length / 6) * 100 });
      app.changed();
      app.status(`Created ${picked.path()}`);
    };
    const bar = h('div', { role: 'toolbar', 'aria-label': 'Material palette', style: S({ display: 'flex', gap: '6px', padding: '4px 6px', flexWrap: 'wrap' }) },
      h('button', { onclick: create }, 'New Principled Shader'),
      h('button', { onclick: () => assign(app, picked) }, 'Assign to Selected Object'));
    host.append(bar, list);
    draw();
    const off = [app.on('changed', draw), app.on('loaded', draw)];
    return { dispose: () => off.forEach((f) => f()) };
  },
});
