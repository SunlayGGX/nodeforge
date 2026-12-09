import { Scene, type Network, type Node, type SceneJSON } from './core/scene.ts';

export type AppEvent =
  | 'changed' // scene edited (parms, nodes, wires, flags)
  | 'selection' // selected nodes changed
  | 'cwd' // current network changed
  | 'frame' // current frame changed
  | 'playing' // playback started/stopped
  | 'status' // status message
  | 'loaded'; // whole scene replaced (new/open/undo)

export type Command = { id: string; label: string; key?: string; run: (app: App) => void | Promise<void> };

const STORE = 'nodeforge.scene.v2';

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
  commands = new Map<string, Command>();
  private listeners = new Map<AppEvent, Set<(data?: any) => void>>();
  private history: string[] = [];
  private hIdx = -1;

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
    this.emit('status', this.lastStatus);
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
    if (this.history.length > 150) this.history.shift();
    this.hIdx = this.history.length - 1;
    this.autosave(s);
  }

  private autosave(s: string): void {
    try {
      globalThis.localStorage?.setItem(STORE, s);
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
    this.autosave(this.history[i]);
    this.relink(cwdPath, sel);
    this.status(label);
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

  /** Replaces the scene (open file, new scene, example). Undoable. */
  load(data: SceneJSON | unknown, msg = ''): void {
    this.scene.load(data);
    this.relink('/obj', []);
    this.commit();
    if (msg) this.status(msg);
  }

  /** Restores the autosaved session; returns false when there is none. */
  restoreSession(): boolean {
    const saved = globalThis.localStorage?.getItem(STORE);
    if (!saved) return false;
    try {
      this.load(JSON.parse(saved), 'Restored last session');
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
