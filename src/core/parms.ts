// Parameter definitions, ramps and keyframe channels.

export type ParmType =
  | 'float' | 'int' | 'vec2' | 'vec3' | 'vec4' | 'color'
  | 'toggle' | 'string' | 'code' | 'menu' | 'file' | 'path'
  | 'ramp' | 'button' | 'separator' | 'label' | 'multi';

export type RampKey = { t: number; v: number | number[]; interp?: 'linear' | 'constant' | 'smooth' };
export type Ramp = { color: boolean; keys: RampKey[] };
export type ParmValue = number | string | boolean | (number | string)[] | Ramp;

export interface ParmDef {
  name: string;
  label: string;
  type: ParmType;
  default: ParmValue;
  /** Menu items (values). `menuLabels` gives display text when it differs. */
  menu?: string[];
  menuLabels?: string[];
  step?: number;
  min?: number;
  max?: number;
  /** Folder (tab) in the parameter pane. Parms without a folder go above the tabs. */
  folder?: string;
  help?: string;
  /** Hide the parm when this returns true for the node's evaluated parms. */
  hideWhen?: (p: Record<string, any>) => boolean;
  /** Join with the next parm on one row (Houdini "horizontally join"). */
  joinNext?: boolean;
  /** Which ends of min/max are hard limits (values are clamped); otherwise they only set the slider range. */
  hard?: 'min' | 'max' | 'both';
  /** The parm's innermost folder is drawn as a collapsible section instead of a tab. */
  collapsible?: boolean;
  /** Multiparm block: parms of one instance, names (and labels) with '#' for the instance number (joint# → joint1). */
  template?: ParmDef[];
  /** Multiparm block: defaults of the first instances that differ from the template's, keyed by `instKey`. */
  instanceDefaults?: Record<string, ParmValue>[];
  /** Set on the instance parms `allParms()` expands: the multiparm's name and the instance number (from 1). */
  multi?: string;
  inst?: number;
}

/** A node's raw values and keyframes (`Node` has both). */
export type ParmHolder = { parms: Record<string, ParmValue>; channels: Record<string, Key[]> };

/** Number of float components for vector-like parm types (1 for scalars). */
export function parmSize(t: ParmType): number {
  return t === 'vec2' ? 2 : t === 'vec3' || t === 'color' ? 3 : t === 'vec4' ? 4 : 1;
}

/** Channel (animatable component) names, Houdini style: t -> tx ty tz, color -> colorr colorg colorb. */
export function channelNames(d: ParmDef): string[] {
  const n = parmSize(d.type);
  if (d.type === 'color') return ['r', 'g', 'b'].map((c) => d.name + c);
  if (n > 1) return ['x', 'y', 'z', 'w'].slice(0, n).map((c) => d.name + c);
  return d.type === 'float' || d.type === 'int' || d.type === 'toggle' ? [d.name] : [];
}

// ------------------------------------------------------------------------------------- ramps

export function defaultRamp(color = false): Ramp {
  return color
    ? { color, keys: [{ t: 0, v: [0, 0, 0] }, { t: 1, v: [1, 1, 1] }] }
    : { color, keys: [{ t: 0, v: 0 }, { t: 1, v: 1 }] };
}

export function isRamp(v: unknown): v is Ramp {
  return !!v && typeof v === 'object' && Array.isArray((v as Ramp).keys);
}

/** Evaluates a ramp at t (clamped). Returns a number or an [r,g,b] array for color ramps. */
export function evalRamp(r: Ramp, t: number): number | number[] {
  const keys = [...r.keys].sort((a, b) => a.t - b.t);
  const zero = r.color ? [0, 0, 0] : 0;
  if (!keys.length) return zero;
  if (t <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (t >= last.t) return last.v;
  let i = 0;
  while (keys[i + 1].t < t) i++;
  const a = keys[i], b = keys[i + 1];
  let u = (t - a.t) / (b.t - a.t || 1);
  if (a.interp === 'constant') u = 0;
  else if (a.interp === 'smooth') u = u * u * (3 - 2 * u);
  if (typeof a.v === 'number' && typeof b.v === 'number') return a.v + (b.v - a.v) * u;
  const av = a.v as number[], bv = b.v as number[];
  return av.map((x, k) => x + ((bv[k] ?? 0) - x) * u);
}

// ------------------------------------------------------------------------------------- channels

export type Key = { f: number; v: number; interp?: 'bezier' | 'linear' | 'constant'; slope?: number };

/** Evaluates keyframes at `frame`. Bezier segments use auto slopes (Catmull-Rom) unless `slope` is set. */
export function evalChannel(keys: Key[], frame: number): number {
  if (!keys.length) return 0;
  if (frame <= keys[0].f) return keys[0].v;
  const n = keys.length;
  if (frame >= keys[n - 1].f) return keys[n - 1].v;
  let i = 0;
  while (keys[i + 1].f < frame) i++;
  const a = keys[i], b = keys[i + 1], dt = b.f - a.f || 1, u = (frame - a.f) / dt;
  const interp = a.interp ?? 'bezier';
  if (interp === 'constant') return a.v;
  if (interp === 'linear') return a.v + (b.v - a.v) * u;
  const slope = (k: number) => {
    const key = keys[k];
    if (key.slope !== undefined) return key.slope;
    if (k === 0 || k === n - 1) return 0;
    return (keys[k + 1].v - keys[k - 1].v) / (keys[k + 1].f - keys[k - 1].f || 1);
  };
  const m0 = slope(i) * dt, m1 = slope(i + 1) * dt, u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * a.v + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * b.v + (u3 - u2) * m1;
}

/** Inserts or replaces a key, keeping the list sorted. */
export function setKey(keys: Key[], key: Key): Key[] {
  const out = keys.filter((k) => k.f !== key.f);
  out.push(key);
  return out.sort((a, b) => a.f - b.f);
}

/** Clamps a float/int value to the hard ends of its range. */
export function clampParm(d: ParmDef, v: number): number {
  if (d.min !== undefined && (d.hard === 'min' || d.hard === 'both')) v = Math.max(d.min, v);
  if (d.max !== undefined && (d.hard === 'max' || d.hard === 'both')) v = Math.min(d.max, v);
  return v;
}

// ------------------------------------------------------------------------------------- multiparms

/** Key of a template parm in the evaluated instance objects: its name without '#' (joint# → joint). */
export const instKey = (t: ParmDef): string => t.name.replaceAll('#', '');

/** Parms of instance `i` (from 1) of multiparm `d`. */
// shortcut: every '#' becomes the instance number, so nested multiparms (pt#_#) are not supported; add per-level numbering when a node needs them.
export function instanceParms(d: ParmDef, i: number): ParmDef[] {
  return (d.template ?? []).map((t) => ({
    ...t, name: t.name.replaceAll('#', String(i)), label: t.label.replaceAll('#', String(i)), folder: d.folder, multi: d.name, inst: i,
    default: d.instanceDefaults?.[i - 1]?.[instKey(t)] ?? t.default,
    // template hideWhen sees its own instance's values (p.joint) besides the node's
    hideWhen: t.hideWhen && ((p: Record<string, any>) => t.hideWhen!({ ...p, ...p[d.name]?.[i - 1] })),
  }));
}

/**
 * Instance count of multiparm `d` (its stored value). Without a stored count, as in files and scripts from before
 * multiparms that set numbered slots (joint3, r3x keys), the highest numbered value or channel counts.
 */
export function multiCount(d: ParmDef, n: ParmHolder): number {
  const v = n.parms[d.name];
  if (v !== undefined) return Math.max(0, Math.floor(Number(v)) || 0);
  let c = Math.max(0, Math.floor(Number(d.default)) || 0);
  if (!d.template?.length) return c;
  const re = new RegExp(`^(?:${d.template.map((t) => t.name.replace('#', '(\\d+)')).join('|')})[xyzwrgb]?$`);
  for (const k of [...Object.keys(n.parms), ...Object.keys(n.channels)]) {
    const m = re.exec(k);
    if (m) c = Math.max(c, Number(m.slice(1).find(Boolean)));
  }
  return c;
}

/** The parm list with every multiparm followed by the parms of its instances. */
export function expandParms(defs: ParmDef[], n: ParmHolder): ParmDef[] {
  if (!defs.some((d) => d.type === 'multi')) return defs;
  return defs.flatMap((d) => (d.type === 'multi' ? [d, ...Array.from({ length: multiCount(d, n) }, (_, i) => instanceParms(d, i + 1)).flat()] : [d]));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Moves instance `from`'s values and channels to instance `to`; to = 0 just clears `from`. */
function moveInstance(n: ParmHolder, d: ParmDef, from: number, to: number): void {
  const dst = to ? instanceParms(d, to) : [];
  instanceParms(d, from).forEach((p, k) => {
    const q = dst[k];
    // write the effective value: the two instances may have different defaults (instanceDefaults)
    const v = n.parms[p.name] ?? p.default;
    delete n.parms[p.name];
    if (q && !same(v, q.default)) n.parms[q.name] = structuredClone(v);
    else if (q) delete n.parms[q.name];
    const qc = q ? channelNames(q) : [];
    channelNames(p).forEach((c, j) => {
      const keys = n.channels[c];
      delete n.channels[c];
      if (!qc[j]) return;
      if (keys) n.channels[qc[j]] = keys;
      else delete n.channels[qc[j]];
    });
  });
}

/** Sets a multiparm's instance count; instances past the new count lose their values and channels. */
export function resizeMulti(n: ParmHolder, d: ParmDef, count: number): void {
  count = Math.max(0, Math.floor(count) || 0);
  for (let i = multiCount(d, n); i > count; i--) moveInstance(n, d, i, 0);
  n.parms[d.name] = count;
}

/** Inserts a new instance (at its defaults) before instance `at`; count + 1 appends. */
export function insertInstance(n: ParmHolder, d: ParmDef, at: number): void {
  const count = multiCount(d, n);
  for (let i = count; i >= at; i--) moveInstance(n, d, i, i + 1);
  n.parms[d.name] = count + 1;
}

/** Removes instance `at`; the instances after it move down one. */
export function removeInstance(n: ParmHolder, d: ParmDef, at: number): void {
  const count = multiCount(d, n);
  moveInstance(n, d, at, 0);
  for (let i = at + 1; i <= count; i++) moveInstance(n, d, i, i - 1);
  n.parms[d.name] = Math.max(0, count - 1);
}

/** Reverts a parm to its default and drops its channels. A multiparm reverts its count and removes all instance values. */
export function revertParm(n: ParmHolder, d: ParmDef): void {
  if (d.type === 'multi') resizeMulti(n, d, 0);
  delete n.parms[d.name];
  for (const c of channelNames(d)) delete n.channels[c];
}

/**
 * Spare parm lists as the Edit Parameter Interface shows them: flat, each multiparm followed by its template parms
 * (names with '#'). `foldSpare` puts '#' parms that follow a multiparm back into its template.
 */
export function unfoldSpare(defs: ParmDef[]): ParmDef[] {
  return defs.flatMap((d) => (d.type === 'multi' ? [{ ...d, template: undefined }, ...(d.template ?? [])] : [d]));
}
export function foldSpare(flat: ParmDef[]): ParmDef[] {
  const out: ParmDef[] = [];
  let block: ParmDef | null = null;
  for (const d of flat) {
    if (block && d.name.includes('#') && d.type !== 'multi') block.template!.push(d);
    else {
      if (d.name.includes('#')) throw new Error(`"${d.name}": only parameters inside a multiparm block have '#' in their name`);
      block = d.type === 'multi' ? d : null;
      if (block) block.template = [];
      out.push(d);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------- presets

/** A node type's saved parameter values (Save / Load Preset). */
export type ParmPreset = { parms: Record<string, ParmValue>; channels?: Record<string, Key[]> };
const presetKey = (type: string) => `nodeforge.presets.${type}`;

export function isPreset(v: unknown): v is ParmPreset {
  const p = v as ParmPreset;
  return !!p && typeof p === 'object' && !!p.parms && typeof p.parms === 'object' && !Array.isArray(p.parms)
    && (p.channels === undefined || (typeof p.channels === 'object' && Object.values(p.channels).every((ks) => Array.isArray(ks) && ks.every((k) => Number.isFinite(k?.f) && Number.isFinite(k?.v)))));
}

/** Presets of a node type ('sop/box') by name, from `localStorage` or any Storage-like store. Bad entries are skipped. */
export function readPresets(store: Pick<Storage, 'getItem'>, type: string): Record<string, ParmPreset> {
  let v: unknown;
  try { v = JSON.parse(store.getItem(presetKey(type)) ?? '{}'); } catch { return {}; }
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, p]) => isPreset(p))) : {};
}

export function writePresets(store: Pick<Storage, 'setItem'>, type: string, presets: Record<string, ParmPreset>): void {
  store.setItem(presetKey(type), JSON.stringify(presets));
}

export function makePreset(n: ParmHolder): ParmPreset {
  return structuredClone(Object.keys(n.channels).length ? { parms: n.parms, channels: n.channels } : { parms: n.parms });
}

/** Replaces the node's values and channels with the preset's. Parms in `keep` (locked ones) stay as they are. */
export function applyPreset(n: ParmHolder, pr: ParmPreset, keep: ParmDef[] = []): void {
  const parms = structuredClone(pr.parms), channels = structuredClone(pr.channels ?? {});
  for (const d of keep) {
    if (d.name in n.parms) parms[d.name] = n.parms[d.name];
    else delete parms[d.name];
    for (const c of channelNames(d)) {
      if (n.channels[c]) channels[c] = n.channels[c];
      else delete channels[c];
    }
  }
  n.parms = parms;
  n.channels = channels;
}

// ------------------------------------------------------------------------------------- parm builders

export const P = {
  float: (name: string, label: string, def: number | string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'float', default: def, ...o }),
  int: (name: string, label: string, def: number | string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'int', default: def, ...o }),
  vec2: (name: string, label: string, def: number[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'vec2', default: def, ...o }),
  vec3: (name: string, label: string, def: number[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'vec3', default: def, ...o }),
  vec4: (name: string, label: string, def: number[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'vec4', default: def, ...o }),
  color: (name: string, label: string, def: number[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'color', default: def, ...o }),
  toggle: (name: string, label: string, def: boolean, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'toggle', default: def, ...o }),
  string: (name: string, label: string, def: string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'string', default: def, ...o }),
  code: (name: string, label: string, def: string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'code', default: def, ...o }),
  path: (name: string, label: string, def: string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'path', default: def, ...o }),
  file: (name: string, label: string, def = '', o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'file', default: def, ...o }),
  menu: (name: string, label: string, menu: string[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'menu', menu, default: menu[0], ...o }),
  ramp: (name: string, label: string, color = false, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'ramp', default: defaultRamp(color), ...o }),
  button: (name: string, label: string, o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'button', default: 0, ...o }),
  separator: (name = 'sep'): ParmDef => ({ name, label: '', type: 'separator', default: 0 }),
  /**
   * Multiparm block: the value is the instance count (`default`, 0 unless given); `template` parms are repeated per
   * instance with '#' in their names replaced by the instance number (joint# → joint1, joint2; vector r# → channels r1x …).
   * Cook code gets one object per instance, keyed by the names without '#': p.joints = [{ joint: 'hip', r: [0, 0, 0] }].
   */
  multi: (name: string, label: string, template: ParmDef[], o: Partial<ParmDef> = {}): ParmDef => ({ name, label, type: 'multi', default: 0, template, ...o }),
  /** Standard "Group" field used by most SOPs. */
  group: (o: Partial<ParmDef> = {}): ParmDef => ({ name: 'group', label: 'Group', type: 'string', default: '', help: 'Pattern: numbers (0 3-7 10-20:2), group names, @attr>value, ! to negate, ^ to remove', ...o }),
};
