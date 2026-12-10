// Python Shell pane: a Python REPL (CPython in WebAssembly with `hou` imported, see src/python) and a JavaScript
// mode with the JavaScript hou API (../hou.ts).
import './parms.css';
import { loadPython, pythonOutput, pythonShell, usePythonApp, type PythonShell } from '../../python/runtime.ts';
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

/** Longest common prefix of completion words. */
const common = (words: string[]) => words.reduce((a, w) => { let k = 0; while (k < a.length && a[k] === w[k]) k++; return a.slice(0, k); });

registerPane({
  id: 'pythonshell', label: 'Python Shell',
  create(host, app) {
    usePythonApp(app);
    let mode: 'py' | 'js' = 'py';
    let alive = true;
    let sh: PythonShell | null = null;
    let more = false; // a Python block continues ('...' prompt)
    const waiting: string[] = []; // Python entered while it loads
    const log = h('div', { className: 'py-log', role: 'log', 'aria-live': 'polite' });
    const prompt = h('span', { className: 'py-prompt' });
    const input = h('textarea', { className: 'py-in', rows: 1, spellcheck: false, 'aria-label': 'Shell input' });
    const tabs = h('div', { className: 'ss-classes', role: 'tablist', 'aria-label': 'Shell language' });
    host.append(h('div', { className: 'ss-bar' }, tabs), log, h('div', { className: 'py-row' }, prompt, input));

    // output: writes may end mid-line (print(x, end='')); a newline closes the current line
    let open: HTMLElement | null = null;
    const write = (text: string, cls = '') => {
      text.split('\n').forEach((part, i) => {
        if (i > 0) {
          if (!open) log.append(h('div', { className: 'py-line' }));
          open = null;
        }
        if (!part) return;
        if (!open) log.append((open = h('div', { className: 'py-line' })));
        open.append(cls ? h('span', { className: cls }, part) : part);
      });
      log.scrollTop = log.scrollHeight;
    };
    const fromCooks = (text: string, err: boolean) => write(text, err ? 'py-err' : '');
    pythonOutput.add(fromCooks);

    // ------------------------------------------------------------------ Python
    const pyRun = (code: string) => {
      if (!sh) return void waiting.push(code);
      const lines = code.split('\n');
      for (const line of lines) {
        const l = line.trim() ? line : '';
        write(`${more ? '...' : '>>>'} ${l}\n`, 'py-echo');
        more = sh.run(l) === 'incomplete';
      }
      prompt.textContent = more ? '...' : '>>>';
      // continuation lines start indented like the last one, one level deeper after a colon
      if (more) input.value = /^\s*/.exec(lines.at(-1)!)![0] + (/:\s*$/.test(lines.at(-1)!) ? '    ' : '');
    };
    const startPython = () => {
      write('Loading Python…\n', 'py-info');
      loadPython().then((r) => {
        if (!alive) return;
        sh = pythonShell(r, (s) => write(s), (s) => write(s, 'py-err'));
        write(`Python ${r.version} (CPython in WebAssembly). hou is imported. Enter runs a line (blocks continue with ...), Tab completes, Up/Down browse history.\n`, 'py-info');
        for (const code of waiting.splice(0)) pyRun(code);
      }, (e) => write(`${(e as Error).message}\nThe JavaScript shell still works (JavaScript tab).\n`, 'py-err'));
    };

    // ------------------------------------------------------------------ JavaScript
    let jsStarted = false;
    const vars: Record<string, unknown> = {
      hou: makeHou(app), app,
      print: (...a: unknown[]) => write(a.map((v) => (typeof v === 'string' ? v : show(v))).join(' ') + '\n'),
      help: (o?: unknown) => write((o === undefined ? HOU_HELP : `${show(o)}\n  ${methods(o).join(' ')}`) + '\n', 'py-info'),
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
    const jsRun = (code: string) => {
      write(code.split('\n').map((l, i) => (i ? '... ' : 'js> ') + l).join('\n') + '\n', 'py-echo');
      try {
        // shortcut: top-level let/const/var become scope assignments so they survive; block scoping is lost.
        const r = run(scope, code.replace(/^(\s*)(?:let|const|var)\s+(?=[A-Za-z_$][\w$]*\s*=)/gm, '$1'));
        if (r instanceof Promise) r.then((v) => v !== undefined && write(show(v) + '\n', 'py-res'), (e) => write(show(e) + '\n', 'py-err'));
        else if (r !== undefined) write(show(r) + '\n', 'py-res');
      } catch (e) {
        write(show(e) + '\n', 'py-err');
      }
    };

    const setMode = (m: 'py' | 'js') => {
      mode = m;
      tabs.querySelectorAll('.ss-cls').forEach((b, i) => { b.classList.toggle('active', (i === 0) === (m === 'py')); b.setAttribute('aria-selected', String((i === 0) === (m === 'py'))); });
      prompt.textContent = m === 'js' ? 'js>' : more ? '...' : '>>>';
      if (m === 'js' && !jsStarted) {
        jsStarted = true;
        write('JavaScript shell: `hou` and `app` are in scope; help() lists the API. Shift+Enter adds a line.\n', 'py-info');
      }
      input.focus();
    };
    for (const [m, label] of [['py', 'Python'], ['js', 'JavaScript']] as const)
      tabs.append(h('button', { className: 'ss-cls', role: 'tab', onclick: () => setMode(m) }, label));

    // ------------------------------------------------------------------ input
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
        if (!code.trim() && !(mode === 'py' && more)) return;
        if (code.trim() && hist.at(-1) !== code) hist.push(code);
        hi = hist.length;
        input.value = '';
        if (mode === 'py') pyRun(code);
        else jsRun(code);
        fit();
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
        const from = input.value.lastIndexOf('\n', caret - 1) + 1, line = input.value.slice(from, caret);
        if (mode !== 'py' || !sh || !/[\w.]$/.test(line)) return input.setRangeText('    ', caret, end, 'end');
        const [start, ...words] = sh.complete(line);
        if (!words.length) return;
        const best = words.length === 1 ? words[0] : common(words);
        if (best.length > line.length - start) input.setRangeText(best, from + start, caret, 'end');
        else write(words.join('  ') + '\n', 'py-info');
      }
    });
    host.addEventListener('click', () => { if (!getSelection()?.toString()) input.focus(); });
    setMode('py');
    startPython();
    return {
      dispose() {
        alive = false;
        pythonOutput.delete(fromCooks);
        sh?.destroy();
      },
    };
  },
});
