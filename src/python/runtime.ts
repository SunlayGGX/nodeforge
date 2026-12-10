// Python: CPython compiled to WebAssembly (Pyodide), loaded on first use. The `hou` module (hou_py.ts) reaches the
// scene through the `_nf` bridge below, which hands out the JavaScript hou classes (src/ui/hou.ts). DOM-free.
import type { PyodideInterface } from 'pyodide';
import type { PyProxy } from 'pyodide/ffi';
import { App } from '../app.ts';
import type { Geometry } from '../core/geometry.ts';
import type { Node, Scene } from '../core/scene.ts';
import { batchEdits, cookGeometry, editBatch, HouNode, makeHou } from '../ui/hou.ts';
import { viewportHooks } from '../ui/viewport_hooks.ts';
import { HOU_PY } from './hou_py.ts';

export type PythonRuntime = {
  py: PyodideInterface;
  /** Python version, e.g. '3.14.2'. */
  version: string;
  /** hou module helpers (Python functions). */
  fns: { run: PyProxy & ((src: string, name: string) => string | undefined); item: PyProxy & ((src: string, name: string, index: number, attribs: string) => string); expr: PyProxy & ((src: string, name: string) => unknown); shell: PyProxy & ((out: (s: string) => void, err: (s: string) => void) => PyProxy) };
};

/** Node types whose cooks run Python (recooked once Python has loaded). */
export const PYTHON_TYPES = new Set<string>();
/** Receives Python output written outside the shell (print in a Python SOP …); console when nobody listens. */
export const pythonOutput = new Set<(text: string, err: boolean) => void>();
const print = (text: string, err: boolean) => {
  if (pythonOutput.size) for (const f of pythonOutput) f(text + '\n', err);
  else (err ? console.error : console.log)(text);
};

// ------------------------------------------------------------------------------- where code runs

/** The app Python edits, and for cooks and expressions the node and frame (hou.pwd(), hou.frame()). */
type Where = { app: App; node?: Node; frame?: number };
const stack: Where[] = [];
const apps = new WeakMap<Scene, App>();
let shellApp: App | null = null;

/** Makes `app` the one Python works on outside cooks (shell, scripts). */
export function usePythonApp(app: App): void {
  shellApp = app;
  apps.set(app.scene, app);
}

/** The app that owns `scene`: the UI's, one given to usePythonApp, else a private one (no undo or autosave). */
export function appFor(scene: Scene): App {
  if (viewportHooks.app?.scene === scene) return viewportHooks.app;
  let a = apps.get(scene);
  if (!a) {
    a = new App();
    a.scene = scene;
    a.cwd = scene.obj;
    a.commit = () => {};
    apps.set(scene, a);
  }
  return a;
}

const where = (): Where => {
  const w = stack.at(-1);
  if (w) return w;
  const app = shellApp ?? viewportHooks.app;
  if (!app) throw new Error('Python has no scene yet');
  return { app };
};
const here = (w: Where): Node => w.node ?? w.app.cwd.owner;

function within<T>(w: Where, fn: () => T): T {
  if (stack.length > 64) throw new Error('Python calls nest too deep (an expression that references itself?)');
  stack.push(w);
  try {
    return batchEdits(fn);
  } finally {
    stack.pop();
  }
}

/** The `_nf` module imported by hou.py. */
const bridge = {
  node: (path: string) => { const w = where(), n = w.app.scene.node(path, here(w)); return n ? new HouNode(w.app, n) : null; },
  pwd: () => { const w = where(); return new HouNode(w.app, here(w)); },
  root: () => { const w = where(); return new HouNode(w.app, w.app.scene.root); },
  cd: (path: string) => makeHou(where().app).cd(path),
  selected: () => { const w = where(); return w.app.selection.map((n) => new HouNode(w.app, n)); },
  frame: () => { const w = where(); return w.frame ?? w.app.scene.frame; },
  setFrame: (f: number) => where().app.setFrame(f),
  fps: () => where().app.scene.fps,
  evalParm: (path: string) => { const w = where(); return w.app.scene.chAny(here(w), path, w.frame ?? w.app.scene.frame, stack.length); },
  batch: (delta: 1 | -1) => editBatch(delta),
};

// ------------------------------------------------------------------------------- loading

let rt: PythonRuntime | null = null;
let failed: Error | null = null;
let loading: Promise<PythonRuntime> | null = null;
const waiting = new Set<Scene>();

/** Loads Python once (about 12 MB: interpreter and standard library). */
export function loadPython(): Promise<PythonRuntime> {
  return (loading ??= start().then(
    (r) => { rt = r; refresh(); return r; },
    (e) => { failed = new Error(`Python could not load: ${e?.message ?? e}`); refresh(); throw failed; },
  ));
}

async function start(): Promise<PythonRuntime> {
  // browser: next to the page (vite.config.ts serves or copies node_modules/pyodide there); Node: the npm package
  const base = typeof document === 'undefined' ? undefined : new URL('pyodide/', document.baseURI).href;
  const { loadPyodide } = await import(/* @vite-ignore */ base ? base + 'pyodide.mjs' : 'pyodide'); // 'pyodide' is external in builds
  const py: PyodideInterface = await loadPyodide({ indexURL: base, stdout: (s: string) => print(s, false), stderr: (s: string) => print(s, true) });
  py.registerJsModule('_nf', bridge);
  py.FS.mkdirTree('/nodeforge');
  py.FS.writeFile('/nodeforge/hou.py', HOU_PY);
  py.runPython("import sys; sys.path.insert(0, '/nodeforge'); import hou");
  const hou = py.pyimport('hou');
  return { py, version: py.runPython("sys.version.split()[0]"), fns: { run: hou._run, item: hou._item, expr: hou._expr, shell: hou._shell } };
}

/** Recooks what waited for Python: its nodes lose their cache and the apps redraw. */
function refresh(): void {
  for (const scene of waiting) {
    for (const n of scene.walk()) if (n.exprLang === 'python' || PYTHON_TYPES.has(n.type)) n.sig = undefined;
    scene.touch();
    appFor(scene).changed(false);
  }
  waiting.clear();
}

/** Python if it's loaded. Otherwise starts loading (`scene` recooks when it's ready) and returns null. */
export function python(scene?: Scene): PythonRuntime | null {
  if (rt) return rt;
  if (failed) throw failed;
  if (scene) waiting.add(scene);
  loadPython().catch(() => {}); // the error reaches the waiting nodes when they recook
  return null;
}

// ------------------------------------------------------------------------------- running code

/** Runs a script as one undo step (hou.pwd() is the current network). Throws an Error holding the Python traceback. */
export function runScript(r: PythonRuntime, app: App, code: string, name = '<script>'): void {
  const tb = within({ app }, () => r.fns.run(code, name));
  if (tb) throw new Error(tb);
}

/**
 * Runs code for a node's cook at `frame` (hou.pwd() is the node; with `geo`, hou.pwd().geometry() returns it,
 * writable). Throws an Error holding the Python traceback.
 */
export function runForNode(r: PythonRuntime, scene: Scene, node: Node, frame: number, code: string, geo?: Geometry): void {
  if (geo) cookGeometry.set(node, geo);
  try {
    const tb = within({ app: appFor(scene), node, frame }, () => r.fns.run(code, node.path()));
    if (tb) throw new Error(tb.replace(/^\s*[~^]+\s*\n/gm, '')); // ~~^^ markers need a monospace font; node errors aren't
  } finally {
    cookGeometry.delete(node);
  }
}

/** Runs a Python Script TOP on one work item's attributes; returns the new attributes and the traceback, if any. */
export function runWorkItem(r: PythonRuntime, scene: Scene, node: Node, frame: number, code: string, index: number, attribs: Record<string, unknown>): { attribs: Record<string, number | string>; error: string | null } {
  return JSON.parse(within({ app: appFor(scene), node, frame }, () => r.fns.item(code, node.path(), index, JSON.stringify(attribs))));
}

/** Evaluates a Python parameter expression of `node` at `frame`. */
export function evalPython(r: PythonRuntime, scene: Scene, node: Node, frame: number, src: string): unknown {
  const v = within({ app: appFor(scene), node, frame }, () => r.fns.expr(src, node.path()));
  if (v instanceof Error) throw v;
  return v;
}

export type PythonShell = {
  /** Pushes one line: 'incomplete' asks for more lines (a block), else it ran (output arrives through the callbacks). */
  run(line: string): 'incomplete' | 'syntax-error' | 'complete';
  /** Completions of the word before the end of `source`: [start index, ...words]. */
  complete(source: string): [number, ...string[]];
  destroy(): void;
};

/** An interactive console (pyodide.console) with hou imported; output and results go to `out` / `err`. */
export function pythonShell(r: PythonRuntime, out: (s: string) => void, err: (s: string) => void): PythonShell {
  const sh = r.fns.shell(out, err) as PyProxy & { run: PyProxy; completions: PyProxy };
  const run = sh.run as PyProxy & PythonShell['run'], complete = sh.completions as PyProxy & PythonShell['complete'];
  return { run, complete, destroy: () => { run.destroy(); complete.destroy(); sh.destroy(); } };
}
