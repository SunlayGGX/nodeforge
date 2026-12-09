// Python Shell pane: a JavaScript REPL with a Houdini-like `hou` object (see ../hou.ts).
import './parms.css';
import { h } from '../dom.ts';
import { HOU_HELP, makeHou } from '../hou.ts';
import { registerPane } from '../panes.ts';

/** Readable one-line representation of a result. */
export function show(v: unknown, d = 0): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'function') return `<function ${v.name || 'anonymous'}>`;
  if (v === null || typeof v !== 'object') return String(v);
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (v instanceof Map || v instanceof Set) return `${v.constructor.name}(${v.size}) ${d > 1 ? '…' : show([...v], d + 1)}`;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    const a = Array.from(v as ArrayLike<unknown>);
    return d > 2 ? '[…]' : `[${a.slice(0, 50).map((x) => show(x, d + 1)).join(', ')}${a.length > 50 ? `, … ${a.length} items` : ''}]`;
  }
  if (v.toString !== Object.prototype.toString) return String(v); // hou wrappers
  if (d > 1) return '{…}';
  const ks = Object.keys(v);
  return `{${ks.slice(0, 30).map((k) => `${k}: ${show((v as any)[k], d + 1)}`).join(', ')}${ks.length > 30 ? ', …' : ''}}`;
}

const methods = (o: unknown): string[] => {
  const out = new Set<string>();
  for (let p = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p))
    for (const k of Object.getOwnPropertyNames(p)) if (k !== 'constructor' && !k.startsWith('_')) out.add(k);
  return [...out].sort();
};

// Sloppy-mode function so the direct eval inside `with` returns the completion value of statements.
const run = new Function('__scope', '__code', 'with (__scope) { return eval(__code); }') as (scope: object, code: string) => unknown;

registerPane({
  id: 'pythonshell', label: 'Python Shell',
  create(host, app) {
    const log = h('div', { className: 'py-log', role: 'log', 'aria-live': 'polite' });
    const input = h('textarea', { className: 'py-in', rows: 1, spellcheck: false, 'aria-label': 'Shell input' });
    host.append(log, h('div', { className: 'py-row' }, h('span', { className: 'py-prompt' }, '>>>'), input));
    const out = (text: string, cls = '') => {
      log.append(h('div', { className: 'py-line ' + cls }, text));
      log.scrollTop = log.scrollHeight;
    };
    const vars: Record<string, unknown> = {
      hou: makeHou(app), app,
      print: (...a: unknown[]) => out(a.map((v) => (typeof v === 'string' ? v : show(v))).join(' ')),
      help: (o?: unknown) => out(o === undefined ? HOU_HELP : `${show(o)}\n  ${methods(o).join(' ')}`, 'py-info'),
    };
    // Captures every free identifier that isn't a browser global, so `x = 1` persists between entries.
    const scope = new Proxy(vars, {
      has: (t, k) => k in t || (typeof k === 'string' && k !== '__code' && !(k in globalThis)),
      get: (t, k) => {
        if (k in t) return t[k as string];
        if (typeof k === 'string' && !(k in globalThis)) throw new ReferenceError(`${k} is not defined`);
        return (globalThis as any)[k];
      },
    });
    const exec = (code: string) => {
      out(code.split('\n').map((l, i) => (i ? '... ' : '>>> ') + l).join('\n'), 'py-echo');
      try {
        // shortcut: top-level let/const/var become scope assignments so they survive; block scoping is lost.
        const r = run(scope, code.replace(/^(\s*)(?:let|const|var)\s+(?=[A-Za-z_$][\w$]*\s*=)/gm, '$1'));
        if (r instanceof Promise) r.then((v) => v !== undefined && out(show(v), 'py-res'), (e) => out(show(e), 'py-err'));
        else if (r !== undefined) out(show(r), 'py-res');
      } catch (e) {
        out(show(e), 'py-err');
      }
    };
    const hist: string[] = [];
    let hi = 0;
    const fit = () => { input.rows = Math.min(12, input.value.split('\n').length); };
    input.addEventListener('input', fit);
    input.addEventListener('keydown', (e) => {
      if (!e.ctrlKey && !e.metaKey) e.stopPropagation(); // keep app hotkeys out of the editor
      const caret = input.selectionStart, end = input.selectionEnd;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const code = input.value;
        if (!code.trim()) return;
        if (hist.at(-1) !== code) hist.push(code);
        hi = hist.length;
        input.value = '';
        fit();
        exec(code);
      } else if (e.key === 'ArrowUp' && !input.value.slice(0, caret).includes('\n') && hi > 0) {
        e.preventDefault();
        input.value = hist[--hi];
        fit();
      } else if (e.key === 'ArrowDown' && !input.value.slice(end).includes('\n') && hi < hist.length) {
        e.preventDefault();
        input.value = hist[++hi] ?? '';
        fit();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        input.setRangeText('    ', caret, end, 'end');
      }
    });
    host.addEventListener('click', () => { if (!getSelection()?.toString()) input.focus(); });
    out('Nodeforge shell (JavaScript). `hou` and `app` are in scope. help() lists the API. Enter runs, Shift+Enter adds a line, Up/Down browse history.', 'py-info');
    return {};
  },
});
