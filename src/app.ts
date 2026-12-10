import { Scene, type Network, type Node, type SceneJSON } from './core/scene.ts';

export type AppEvent =
  | 'changed' // scene edited (parms, nodes, wires, flags)
  | 'selection' // selected nodes changed
  | 'cwd' // current network changed
  | 'frame' // current frame changed
  | 'playing' // playback started/stopped
  | 'status' // status message
  | 'loaded' // whole scene replaced (new/open/undo)
  | 'dirty' // unsaved-changes state or file name may have changed
  | 'progress'; // long task progress: { label, fraction? }, or null when done

export type Command = { id: string; label: string; key?: string; run: (app: App) => void | Promise<void> };
export type StatusMsg = { msg: string; level: 'info' | 'warn' | 'error'; time: number };

const STORE = 'nodeforge.scene.v2';
const META = STORE + '.meta'; // { time, dirty, file } of the autosave, read by the startup recovery prompt

function readJSON(key: string): unknown {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------- preferences

/** Preference defaults (Edit > Preferences). Saved values must have the same type. */
export const PREF_DEFAULTS = {
  'general.scheme': 'Dark', // Dark | Light | Pro
  'general.fontSize': 12, // UI font size in px
  'general.autosave': 0, // seconds between autosaves, 0 = after every change
  'general.undoLevels': 150,
  'general.desktop': '', // desktop at startup, '' = last used layout
  'network.grid': 'Lines', // Lines | Dots | None
  'network.wires': 'Normal', // Thin | Normal | Thick
  'viewport.shading': 'smoothwire', // a Shading of src/ui/viewport/build.ts
  'viewport.pointSize': 5,
  'viewport.background': 'Gradient dark',
};
export type Prefs = typeof PREF_DEFAULTS;
export type PrefKey = keyof Prefs;

/** The defaults overlaid with the saved values that have the right type; unknown keys are dropped. */
export function mergePrefs(saved: unknown): Prefs {
  const out: Record<string, unknown> = { ...PREF_DEFAULTS };
  if (saved && typeof saved === 'object')
    for (const [k, v] of Object.entries(saved)) if (k in out && typeof v === typeof out[k]) out[k] = v;
  return out as Prefs;
}

const PREFS_STORE = 'nodeforge.prefs';
let prefValues = mergePrefs(readJSON(PREFS_STORE));
const prefListeners = new Set<(key: PrefKey, value: Prefs[PrefKey]) => void>();

/** User preferences, saved in localStorage. Read with `prefs.get`, react to edits with `prefs.onChange`. */
export const prefs = {
  get<K extends PrefKey>(key: K): Prefs[K] {
    return prefValues[key];
  },
  set<K extends PrefKey>(key: K, value: Prefs[K]): void {
    if (prefValues[key] === value) return;
    prefValues = { ...prefValues, [key]: value };
    try {
      globalThis.localStorage?.setItem(PREFS_STORE, JSON.stringify(prefValues));
    } catch { /* storage full or blocked: keep the value for this session */ }
    for (const fn of [...prefListeners]) {
      try {
        fn(key, value);
      } catch (e) {
        console.error(`preference listener for "${key}" failed`, e);
      }
    }
  },
  /** Calls `fn(key, value)` after each change; returns an unsubscribe function. */
  onChange(fn: (key: PrefKey, value: Prefs[PrefKey]) => void): () => void {
    prefListeners.add(fn);
    return () => prefListeners.delete(fn);
  },
  reset(): void {
    for (const k of Object.keys(PREF_DEFAULTS) as PrefKey[]) prefs.set(k, PREF_DEFAULTS[k]);
  },
};

/** Save with Increment naming: 'shot_v001.nfscene' → 'shot_v002.nfscene', 'shot.nfscene' → 'shot_v002.nfscene'. */
export function incrementName(name: string): string {
  const [, base, num, ext = ''] = /^(.*?)(\d*)(\.[^.]*)?$/.exec(name)!;
  return num ? base + String(+num + 1).padStart(num.length, '0') + ext : `${base}_v002${ext}`;
}

/**
 * Application state shared by all panes: the scene, current network (cwd), node selection,
 * undo history and playback. Panes listen with `app.on(event, fn)`.
 */
export class App {
  scene = new Scene();
  cwd: Network;
  selection: Node[] = [];
  playing: 0 | 1 | -1 = 0;
  realtime = true;
  lastStatus = { msg: '', level: 'info' as 'info' | 'warn' | 'error' };
  /** Recent status messages, oldest first (status bar history). */
  statusLog: StatusMsg[] = [];
  /** Scene file name: shown in the window title, used by Save. */
  fileName = 'untitled.nfscene';
  commands = new Map<string, Command>();
  private listeners = new Map<AppEvent, Set<(data?: any) => void>>();
  private history: string[] = [];
  private hIdx = -1;
  private clean = ''; // history entry matching the last save/open
  private stored = ''; // scene string last written to localStorage
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.cwd = this.scene.obj;
  }

  // ----------------------------------------------------------------------------- events

  on(evt: AppEvent, fn: (data?: any) => void): () => void {
    let set = this.listeners.get(evt);
    if (!set) this.listeners.set(evt, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }
  emit(evt: AppEvent, data?: unknown): void {
    for (const fn of [...(this.listeners.get(evt) ?? [])]) {
      try {
        fn(data);
      } catch (e) {
        console.error(`listener for "${evt}" failed`, e);
      }
    }
  }

  status(msg: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.lastStatus = { msg, level };
    if (msg) this.statusLog.push({ msg, level, time: Date.now() });
    if (this.statusLog.length > 200) this.statusLog.shift();
    this.emit('status', this.lastStatus);
  }

  /** Progress of a long task (cook, render) in the status bar: `fraction` 0..1, omitted when unknown; `null` clears it. */
  progress(label: string | null, fraction?: number): void {
    this.emit('progress', label === null ? null : { label, fraction });
  }

  // ----------------------------------------------------------------------------- navigation & selection

  get current(): Node | null {
    return this.selection.at(-1) ?? null;
  }

  setCwd(net: Network): void {
    if (this.cwd === net) return;
    this.cwd = net;
    this.selection = this.selection.filter((n) => n.parent === net);
    this.emit('cwd', net);
    this.emit('selection');
  }

  /** Dives into a node's network (Enter / I in Houdini). */
  dive(node: Node): void {
    if (node.net) this.setCwd(node.net);
  }
  /** Goes to the parent network (U). */
  up(): void {
    const owner = this.cwd.owner;
    if (owner.parent && owner.parent.context !== 'root') this.setCwd(owner.parent);
    else if (owner.parent) this.setCwd(owner.parent);
  }

  select(nodes: Node[], add = false): void {
    const next = add ? [...this.selection.filter((n) => !nodes.includes(n)), ...nodes] : nodes;
    if (next.length === this.selection.length && next.every((n, i) => n === this.selection[i])) return;
    this.selection = next;
    this.emit('selection');
  }

  // ----------------------------------------------------------------------------- edits & undo

  /** Call after editing the scene. `commit` records an undo step (skip it during drags). */
  changed(commit = true): void {
    if (commit) this.commit();
    this.emit('changed');
  }

  commit(): void {
    const s = JSON.stringify(this.scene.toJSON());
    if (s === this.history[this.hIdx]) return;
    this.history = this.history.slice(0, this.hIdx + 1);
    this.history.push(s);
    while (this.history.length > Math.max(1, prefs.get('general.undoLevels')) + 1) this.history.shift();
    this.hIdx = this.history.length - 1;
    this.autosave();
    this.emit('dirty');
  }

  /** True when the scene differs from the last save/open (undoing back to it makes it clean again). */
  get dirty(): boolean {
    return (this.history[this.hIdx] ?? '') !== this.clean;
  }
  /** Marks the current state as saved (after Save, Open, New). */
  markClean(): void {
    this.clean = this.history[this.hIdx] ?? '';
    this.flushAutosave();
    this.emit('dirty');
  }

  /** Writes the session to localStorage now, or once per autosave interval (Preferences). */
  private autosave(): void {
    const sec = prefs.get('general.autosave');
    if (sec > 0) this.saveTimer ??= setTimeout(() => this.flushAutosave(), sec * 1000);
    else this.flushAutosave();
  }
  /** Writes a pending autosave now (also call when the page is hidden). */
  flushAutosave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const s = this.history[this.hIdx];
    if (s === undefined) return;
    try {
      if (s !== this.stored) globalThis.localStorage?.setItem(STORE, s);
      this.stored = s;
      globalThis.localStorage?.setItem(META, JSON.stringify({ time: Date.now(), dirty: this.dirty, file: this.fileName }));
    } catch {
      this.status('Autosave failed (storage full?) — use File > Save', 'warn');
    }
  }

  canUndo(): boolean {
    return this.hIdx > 0;
  }
  canRedo(): boolean {
    return this.hIdx < this.history.length - 1;
  }
  undo(): void {
    if (this.canUndo()) this.restore(this.hIdx - 1, 'Undo');
  }
  redo(): void {
    if (this.canRedo()) this.restore(this.hIdx + 1, 'Redo');
  }

  private restore(i: number, label: string): void {
    const cwdPath = this.cwd.path(), sel = this.selection.map((n) => n.path());
    this.hIdx = i;
    this.scene.load(JSON.parse(this.history[i]));
    this.autosave();
    this.relink(cwdPath, sel);
    this.status(label);
    this.emit('dirty');
  }

  /** Re-resolves cwd and selection after the scene object graph was rebuilt. */
  private relink(cwdPath: string, sel: string[]): void {
    const owner = this.scene.node(cwdPath);
    this.cwd = owner?.net ?? this.scene.obj;
    this.selection = sel.map((p) => this.scene.node(p)).filter((n): n is Node => !!n && n.parent === this.cwd);
    this.emit('loaded');
    this.emit('cwd', this.cwd);
    this.emit('selection');
    this.emit('changed');
    this.emit('frame');
  }

  /** Replaces the scene (open file, new scene, example) and names it `file`; the result counts as saved. Undoable. */
  load(data: SceneJSON | unknown, msg = '', file = 'untitled.nfscene'): void {
    this.scene.load(data);
    this.fileName = file;
    this.relink('/obj', []);
    this.commit();
    this.markClean();
    if (msg) this.status(msg);
  }

  /** Time, unsaved-changes flag and file name of the autosaved session, or null when there is none. */
  sessionMeta(): { time: number; dirty: boolean; file: string } | null {
    const m = globalThis.localStorage?.getItem(STORE) ? (readJSON(META) as { time?: unknown; dirty?: unknown; file?: unknown } | null) : null;
    return m ? { time: Number(m.time) || 0, dirty: m.dirty === true, file: typeof m.file === 'string' ? m.file : 'untitled.nfscene' } : null;
  }

  /** Restores the autosaved session (unsaved changes stay marked unsaved); returns false when there is none. */
  restoreSession(): boolean {
    const saved = globalThis.localStorage?.getItem(STORE);
    if (!saved) return false;
    try {
      const meta = this.sessionMeta();
      this.load(JSON.parse(saved), meta?.dirty ? 'Recovered unsaved changes from the last session' : 'Restored last session', meta?.file);
      if (meta?.dirty) {
        this.clean = '';
        this.flushAutosave();
        this.emit('dirty');
      }
      return true;
    } catch (e) {
      this.status(`Could not restore last session: ${(e as Error).message}`, 'warn');
      return false;
    }
  }

  // ----------------------------------------------------------------------------- time

  setFrame(f: number): void {
    const [a, b] = this.scene.range;
    const nf = Math.min(b, Math.max(a, Math.round(f) || a));
    if (nf === this.scene.frame) return;
    this.scene.frame = nf;
    this.emit('frame', nf);
  }

  play(dir: 0 | 1 | -1): void {
    this.playing = dir;
    this.emit('playing', dir);
  }

  // ----------------------------------------------------------------------------- commands

  command(c: Command): void {
    this.commands.set(c.id, c);
  }
  async run(id: string): Promise<void> {
    const c = this.commands.get(id);
    if (!c) return this.status(`Unknown command ${id}`, 'error');
    try {
      await c.run(this);
    } catch (e) {
      this.status((e as Error).message, 'error');
    }
  }
}
