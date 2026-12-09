// UI extensions of the vex pack: Help > VEX Functions, and the styles for attachVexHighlight (src/vex/highlight.ts).
// Imported from src/ui/panes/extra.ts.
import './vex.css';
import { h } from '../dom.ts';
import { menuContributions } from '../shell.ts';
import { SIGS } from '../../vex/lib.ts';
import '../../vex/geo.ts'; // registers the geometry builtins listed in the dialog

/** Modal, filterable list of every VEX builtin signature. */
function showVexFunctions(): void {
  const all = [...SIGS.values()].flat().map((s) => s.text).sort((a, b) => a.replace(/^\S+\s+/, '').localeCompare(b.replace(/^\S+\s+/, '')));
  const list = h('ul', { 'aria-label': 'VEX functions' });
  const filter = h('input', { type: 'text', placeholder: 'Filter (e.g. noise, point, quaternion)', 'aria-label': 'Filter functions' });
  const fill = () => {
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren(...all.filter((t) => t.toLowerCase().includes(q)).map((t) => h('li', {}, t)));
  };
  const close = () => overlay.remove();
  const overlay = h('div', { className: 'dlg-overlay' },
    h('div', { className: 'dlg vex-help', role: 'dialog', 'aria-label': 'VEX Functions' },
      h('div', { className: 'dlg-title' }, `VEX Functions (${all.length})`),
      h('div', { className: 'dlg-body' },
        h('div', { className: 'muted' }, 'Generic types: <f> float or vector (componentwise), <n> like <f> keeping int, <v> any vector, <m> any matrix, <T> any type, <w> the type being assigned to, & = by reference. Constants: M_PI, M_TWO_PI, M_E, XFORM_SRT…XFORM_TRS, XFORM_XYZ…XFORM_ZYX.'),
        filter, list),
      h('div', { className: 'dlg-buttons' }, h('button', { className: 'primary', onclick: close }, 'Close'))));
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); e.stopPropagation(); });
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(); });
  filter.addEventListener('input', fill);
  fill();
  document.body.append(overlay);
  filter.focus();
}

menuContributions.Help.push(() => [{ label: 'VEX Functions', action: showVexFunctions }]);
