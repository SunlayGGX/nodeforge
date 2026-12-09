// Parameter definitions, ramps and keyframe channels.

export type ParmType =
  | 'float' | 'int' | 'vec2' | 'vec3' | 'vec4' | 'color'
  | 'toggle' | 'string' | 'code' | 'menu' | 'file' | 'path'
  | 'ramp' | 'button' | 'separator' | 'label';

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
}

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
  /** Standard "Group" field used by most SOPs. */
  group: (o: Partial<ParmDef> = {}): ParmDef => ({ name: 'group', label: 'Group', type: 'string', default: '', help: 'Pattern: numbers (0 3-7 10-20:2), group names, @attr>value, ! to negate, ^ to remove', ...o }),
};
