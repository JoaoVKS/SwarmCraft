import { AUDIO_SIGNALS, type AudioFeatures } from '../audio/analyzer';
import { FOLDERS } from '../params/defs';
import type { ParamDef, ParamRegistry } from '../params/registry';

/**
 * Node types for the parameter graph.
 *
 * Every socket carries either a float or a color ([r, g, b], linear 0..1-ish).
 * Links between the two convert automatically (float -> gray, color ->
 * luminance), so any output can feed any input.
 *
 * Output nodes ("Forces", "Look", "Set parameter", …) list parameters as
 * inputs. An unconnected parameter input IS the slider: it shows and edits the
 * same base value. A connected one drives the parameter (see graph.ts).
 */

export type Rgb = [number, number, number];
export type Value = number | Rgb;
export type SocketType = 'float' | 'color';

export interface SocketDef {
  key: string;
  label: string;
  type: SocketType;
  default?: Value;
  min?: number;
  max?: number;
  step?: number;
  /** Output nodes: the input edits / drives this registry parameter. */
  param?: string;
  /** false: a plain field with no socket (parameters that cannot be driven). */
  linkable?: boolean;
}

export interface SettingDef {
  key: string;
  label: string;
  kind: 'enum' | 'number' | 'param' | 'bool';
  /** enum: label -> value. */
  options?: Record<string, number>;
  default: number | string | boolean;
  step?: number;
}

export interface GraphNode {
  id: string;
  type: string;
  x: number;
  y: number;
  settings: Record<string, number | string | boolean>;
  /** Values of unconnected (non-parameter) inputs. */
  inputs: Record<string, Value>;
}

export interface EvalContext {
  /** Seconds; live: since the page started, offline: relative to frame 0. */
  time: number;
  dt: number;
  audio: AudioFeatures;
  registry: ParamRegistry;
}

export type NodeCategory = 'Input' | 'Generator' | 'Math' | 'Color' | 'Output';

/** A button on a node; `action` is handled by the app (see EditorHooks.action). */
export interface NodeButton {
  label: string;
  action: string;
}

export interface NodeType {
  type: string;
  title: string | ((n: GraphNode, reg: ParamRegistry) => string);
  category: NodeCategory;
  settings?: SettingDef[];
  buttons?: NodeButton[];
  /** Read-only status line supplied by the app (EditorHooks.status). */
  status?: string;
  /** Only one per graph (app-level nodes such as Render Output). */
  single?: boolean;
  inputs(n: GraphNode, reg: ParamRegistry): SocketDef[];
  outputs(n: GraphNode, reg: ParamRegistry): SocketDef[];
  /** Outputs from resolved inputs. `state` is per node, cleared by reset(). */
  eval?(inp: Record<string, Value>, n: GraphNode, ctx: EvalContext, state: Record<string, number>): Record<string, Value>;
}

// ── value helpers ──

export const toFloat = (v: Value): number => (typeof v === 'number' ? v : 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]);
export const toRgb = (v: Value): Rgb => (typeof v === 'number' ? [v, v, v] : v);
export const convert = (v: Value, t: SocketType): Value => (t === 'float' ? toFloat(v) : toRgb(v));

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const fract = (x: number) => x - Math.floor(x);

function hsvToRgb(h: number, s: number, v: number): Rgb {
  h = fract(h) * 6;
  s = clamp(s, 0, 1);
  const f = (n: number) => {
    const k = (n + h) % 6;
    return v * (1 - s * clamp(Math.min(k, 4 - k), 0, 1));
  };
  return [f(5), f(3), f(1)];
}

/** Smooth 1D value noise in 0..1. */
function noise1(x: number, seed: number): number {
  const hash = (i: number) => fract(Math.sin(i * 127.1 + seed * 311.7) * 43758.5453);
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash(i) + (hash(i + 1) - hash(i)) * u;
}

// ── parameter lists ──

/** Parameters a graph may drive: per-frame safe (no respawn, no buffer resize). */
const NOT_DRIVABLE = new Set(['renderScale', 'substeps', 'trailCount', 'trailLength', 'count']);
const NOT_DRIVABLE_FOLDERS = new Set<string>([FOLDERS.AUDIO, FOLDERS.RENDER]);

export function drivable(d: ParamDef): boolean {
  return (
    (d.kind === 'float' || d.kind === 'int' || d.kind === 'color') &&
    !d.respawn &&
    !NOT_DRIVABLE.has(d.key) &&
    !NOT_DRIVABLE_FOLDERS.has(d.folder)
  );
}

export const paramSocket = (d: ParamDef): SocketDef => ({
  key: d.key,
  label: d.label,
  type: d.kind === 'color' ? 'color' : 'float',
  min: d.min,
  max: d.max,
  step: d.kind === 'int' ? 1 : d.step,
  param: d.key,
  linkable: drivable(d),
});

/**
 * Every parameter of a folder: drivable ones get a socket, the rest are plain
 * fields. Cached: the definitions never change and the graph asks every frame.
 */
const socketCache = new WeakMap<ParamRegistry, Map<string, SocketDef[]>>();
const folderSockets = (reg: ParamRegistry, folder: string): SocketDef[] => {
  let byFolder = socketCache.get(reg);
  if (!byFolder) socketCache.set(reg, (byFolder = new Map()));
  let list = byFolder.get(folder);
  if (!list) byFolder.set(folder, (list = reg.defs.filter((d) => d.folder === folder).map(paramSocket)));
  return list;
};

const f = (key: string, label: string, def = 0, extra: Partial<SocketDef> = {}): SocketDef => ({
  key,
  label,
  type: 'float',
  default: def,
  step: 0.01,
  ...extra,
});
const c = (key: string, label: string, def: Rgb = [0.5, 0.5, 0.5]): SocketDef => ({ key, label, type: 'color', default: def });

// ── node types ──

const MATH_OPS = {
  Add: 0,
  Subtract: 1,
  Multiply: 2,
  Divide: 3,
  Power: 4,
  Minimum: 5,
  Maximum: 6,
  Modulo: 7,
  Snap: 8,
  'Greater than': 9,
  'Less than': 10,
  Absolute: 11,
  Sine: 12,
  Cosine: 13,
  Fract: 14,
  'One minus': 15,
} as const;
const UNARY_FROM = 11;
const opName = (v: number) => Object.entries(MATH_OPS).find(([, n]) => n === v)?.[0] ?? 'Math';

function mathOp(op: number, a: number, b: number): number {
  switch (op) {
    case 0: return a + b;
    case 1: return a - b;
    case 2: return a * b;
    case 3: return b === 0 ? 0 : a / b;
    case 4: return a < 0 && !Number.isInteger(b) ? 0 : a ** b;
    case 5: return Math.min(a, b);
    case 6: return Math.max(a, b);
    case 7: return b === 0 ? 0 : a - b * Math.floor(a / b);
    case 8: return b === 0 ? a : Math.floor(a / b) * b;
    case 9: return a > b ? 1 : 0;
    case 10: return a < b ? 1 : 0;
    case 11: return Math.abs(a);
    case 12: return Math.sin(a);
    case 13: return Math.cos(a);
    case 14: return fract(a);
    case 15: return 1 - a;
    default: return a;
  }
}

const LFO_SHAPES = { Sine: 0, Triangle: 1, Saw: 2, Square: 3, 'Random steps': 4, 'Smooth random': 5 };

function wave(shape: number, phase: number, seed: number): number {
  const p = fract(phase);
  switch (shape) {
    case 0: return 0.5 - 0.5 * Math.cos(2 * Math.PI * p);
    case 1: return 1 - Math.abs(2 * p - 1);
    case 2: return p;
    case 3: return p < 0.5 ? 1 : 0;
    case 4: return fract(Math.sin(Math.floor(phase) * 91.3458 + seed * 47.13) * 43758.5453);
    default: return noise1(phase, seed);
  }
}

/** Integrates `rate` into a phase; the first call starts at rate·time, so a constant rate gives exactly rate·time. */
function advance(state: Record<string, number>, key: string, rate: number, ctx: EvalContext): number {
  const p = state[key] === undefined ? rate * ctx.time : state[key] + rate * ctx.dt;
  state[key] = p;
  return p;
}

const folderNode = (title: string, folder: string, extra: Partial<NodeType> = {}): NodeType => ({
  type: `out:${folder}`,
  title,
  category: 'Output',
  inputs: (_n, reg) => folderSockets(reg, folder),
  outputs: () => [],
  ...extra,
});

/** Output node types that together cover every parameter folder. */
export const FOLDER_NODE_TYPES = [
  FOLDERS.SIM,
  FOLDERS.FORCES,
  FOLDERS.STRUCT,
  FOLDERS.LOOK,
  FOLDERS.LIT,
  FOLDERS.LIGHTS,
  FOLDERS.ENV,
  FOLDERS.SHADOWS,
  FOLDERS.GI,
  FOLDERS.GLOW,
  FOLDERS.BLOOM,
  FOLDERS.DOF,
  FOLDERS.TRAILS,
].map((f) => `out:${f}`);

export const NODE_TYPES: NodeType[] = [
  // Input
  {
    type: 'time',
    title: 'Time',
    category: 'Input',
    inputs: () => [],
    outputs: () => [f('seconds', 'Seconds')],
    eval: (_i, _n, ctx) => ({ seconds: ctx.time }),
  },
  {
    type: 'audio',
    title: 'Audio',
    category: 'Input',
    status: 'audio',
    buttons: [
      { label: 'Microphone', action: 'audio:mic' },
      { label: 'System / tab', action: 'audio:system' },
      { label: 'File…', action: 'audio:file' },
      { label: 'Stop', action: 'audio:stop' },
    ],
    // Analysis settings as plain fields (they shape the outputs, not drivable).
    inputs: (_n, reg) => folderSockets(reg, FOLDERS.AUDIO),
    outputs: () => AUDIO_SIGNALS.map((s) => f(s, s[0].toUpperCase() + s.slice(1))),
    eval: (_i, _n, ctx) => ({ ...ctx.audio }),
  },
  {
    type: 'param',
    title: 'Parameter',
    category: 'Input',
    settings: [{ key: 'param', label: 'Param', kind: 'param', default: 'curlStrength' }],
    inputs: () => [],
    outputs: (n, reg) => {
      const d = reg.def(String(n.settings.param));
      return [{ key: 'value', label: 'Value', type: d?.kind === 'color' ? 'color' : 'float' }];
    },
    eval: (_i, n, ctx) => {
      const key = String(n.settings.param);
      const v = ctx.registry.values[key];
      if (v === undefined) return { value: 0 };
      if (typeof v === 'object') return { value: [v.r, v.g, v.b] };
      return { value: typeof v === 'boolean' ? (v ? 1 : 0) : v };
    },
  },
  {
    type: 'value',
    title: 'Value',
    category: 'Input',
    settings: [{ key: 'value', label: 'Value', kind: 'number', default: 0.5, step: 0.01 }],
    inputs: () => [],
    outputs: () => [f('value', 'Value')],
    eval: (_i, n) => ({ value: Number(n.settings.value) }),
  },

  // Generator
  {
    type: 'lfo',
    title: (n) => `LFO · ${Object.keys(LFO_SHAPES)[Number(n.settings.shape)] ?? ''}`,
    category: 'Generator',
    settings: [
      { key: 'shape', label: 'Shape', kind: 'enum', options: LFO_SHAPES, default: 0 },
      { key: 'seed', label: 'Seed', kind: 'number', default: 1, step: 1 },
    ],
    inputs: () => [
      f('rate', 'Rate (Hz)', 0.25, { min: 0 }),
      f('phase', 'Phase', 0),
      f('min', 'Min', 0),
      f('max', 'Max', 1),
    ],
    outputs: () => [f('value', 'Value')],
    eval: (i, n, ctx, st) => {
      const p = advance(st, 'phase', toFloat(i.rate), ctx) + toFloat(i.phase);
      const w = wave(Number(n.settings.shape), p, Number(n.settings.seed));
      return { value: toFloat(i.min) + (toFloat(i.max) - toFloat(i.min)) * w };
    },
  },
  {
    type: 'noise',
    title: 'Noise',
    category: 'Generator',
    settings: [{ key: 'seed', label: 'Seed', kind: 'number', default: 1, step: 1 }],
    inputs: () => [f('speed', 'Speed', 0.5, { min: 0 }), f('min', 'Min', 0), f('max', 'Max', 1)],
    outputs: () => [f('value', 'Value')],
    eval: (i, n, ctx, st) => {
      const x = advance(st, 'x', toFloat(i.speed), ctx);
      const s = Number(n.settings.seed);
      // Two octaves: smoother than a single value-noise lattice.
      const w = (noise1(x, s) * 2 + noise1(x * 2.13 + 17.1, s + 3)) / 3;
      return { value: toFloat(i.min) + (toFloat(i.max) - toFloat(i.min)) * w };
    },
  },
  {
    type: 'envelope',
    title: 'Envelope',
    category: 'Generator',
    settings: [],
    inputs: () => [
      f('trigger', 'Trigger', 0),
      f('threshold', 'Threshold', 0.5),
      f('attack', 'Attack (s)', 0.01, { min: 0 }),
      f('decay', 'Decay (s)', 0.5, { min: 0 }),
    ],
    outputs: () => [f('value', 'Value'), f('count', 'Count')],
    eval: (i, _n, ctx, st) => {
      // Rising edge over the threshold restarts an attack/decay envelope.
      const on = toFloat(i.trigger) > toFloat(i.threshold);
      if (on && !st.on) {
        st.t = 0;
        st.count = (st.count ?? 0) + 1;
      }
      st.on = on ? 1 : 0;
      st.t = (st.t ?? Infinity) + ctx.dt;
      const a = Math.max(1e-4, toFloat(i.attack));
      const d = Math.max(1e-4, toFloat(i.decay));
      const t = st.t;
      const v = !Number.isFinite(t) ? 0 : t < a ? t / a : Math.max(0, 1 - (t - a) / d);
      return { value: v, count: st.count ?? 0 };
    },
  },

  // Math
  {
    type: 'math',
    title: (n) => opName(Number(n.settings.op)),
    category: 'Math',
    settings: [
      { key: 'op', label: 'Operation', kind: 'enum', options: MATH_OPS, default: 2 },
      { key: 'clamp', label: 'Clamp 0..1', kind: 'bool', default: false },
    ],
    inputs: (n) => (Number(n.settings.op) >= UNARY_FROM ? [f('a', 'Value', 0.5)] : [f('a', 'A', 0.5), f('b', 'B', 0.5)]),
    outputs: () => [f('value', 'Value')],
    eval: (i, n) => {
      const v = mathOp(Number(n.settings.op), toFloat(i.a), toFloat(i.b ?? 0));
      return { value: n.settings.clamp ? clamp(v, 0, 1) : v };
    },
  },
  {
    type: 'maprange',
    title: 'Map Range',
    category: 'Math',
    settings: [
      { key: 'interp', label: 'Curve', kind: 'enum', options: { Linear: 0, Smooth: 1, 'Ease in': 2, 'Ease out': 3 }, default: 0 },
      { key: 'clamp', label: 'Clamp', kind: 'bool', default: true },
    ],
    inputs: () => [f('value', 'Value', 0.5), f('fromMin', 'From min', 0), f('fromMax', 'From max', 1), f('toMin', 'To min', 0), f('toMax', 'To max', 1)],
    outputs: () => [f('value', 'Value')],
    eval: (i, n) => {
      const a = toFloat(i.fromMin);
      const b = toFloat(i.fromMax);
      let t = a === b ? 0 : (toFloat(i.value) - a) / (b - a);
      if (n.settings.clamp) t = clamp(t, 0, 1);
      const interp = Number(n.settings.interp);
      const tc = clamp(t, 0, 1);
      if (interp === 1) t = tc * tc * (3 - 2 * tc);
      else if (interp === 2) t = tc * tc;
      else if (interp === 3) t = 1 - (1 - tc) * (1 - tc);
      return { value: toFloat(i.toMin) + (toFloat(i.toMax) - toFloat(i.toMin)) * t };
    },
  },
  {
    type: 'mix',
    title: 'Mix',
    category: 'Math',
    inputs: () => [f('factor', 'Factor', 0.5, { min: 0, max: 1 }), f('a', 'A', 0), f('b', 'B', 1)],
    outputs: () => [f('value', 'Value')],
    eval: (i) => {
      const t = toFloat(i.factor);
      return { value: toFloat(i.a) + (toFloat(i.b) - toFloat(i.a)) * t };
    },
  },
  {
    type: 'clamp',
    title: 'Clamp',
    category: 'Math',
    inputs: () => [f('value', 'Value', 0.5), f('min', 'Min', 0), f('max', 'Max', 1)],
    outputs: () => [f('value', 'Value')],
    eval: (i) => ({ value: clamp(toFloat(i.value), toFloat(i.min), toFloat(i.max)) }),
  },
  {
    type: 'smooth',
    title: 'Smooth',
    category: 'Math',
    inputs: () => [f('value', 'Value', 0), f('attack', 'Rise (s)', 0.05, { min: 0 }), f('release', 'Fall (s)', 0.3, { min: 0 })],
    outputs: () => [f('value', 'Value')],
    eval: (i, _n, ctx, st) => {
      const x = toFloat(i.value);
      if (st.v === undefined) st.v = x;
      const tau = Math.max(1e-4, toFloat(x > st.v ? i.attack : i.release));
      st.v += (x - st.v) * (1 - Math.exp(-ctx.dt / tau));
      return { value: st.v };
    },
  },

  // Color
  {
    type: 'hsv',
    title: 'Combine HSV',
    category: 'Color',
    inputs: () => [f('h', 'Hue', 0), f('s', 'Saturation', 0.8, { min: 0, max: 1 }), f('v', 'Value', 1, { min: 0 })],
    outputs: () => [c('color', 'Color')],
    eval: (i) => ({ color: hsvToRgb(toFloat(i.h), toFloat(i.s), toFloat(i.v)) }),
  },
  {
    type: 'rgb',
    title: 'Combine RGB',
    category: 'Color',
    inputs: () => [f('r', 'R', 1), f('g', 'G', 1), f('b', 'B', 1)],
    outputs: () => [c('color', 'Color')],
    eval: (i) => ({ color: [toFloat(i.r), toFloat(i.g), toFloat(i.b)] }),
  },
  {
    type: 'mixcolor',
    title: 'Mix Color',
    category: 'Color',
    inputs: () => [f('factor', 'Factor', 0.5, { min: 0, max: 1 }), c('a', 'A', [0, 0, 0]), c('b', 'B', [1, 1, 1])],
    outputs: () => [c('color', 'Color')],
    eval: (i) => {
      const t = toFloat(i.factor);
      const a = toRgb(i.a);
      const b = toRgb(i.b);
      return { color: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t] };
    },
  },

  // Output
  {
    type: 'set',
    title: (n, reg) => `Set · ${reg.def(String(n.settings.param))?.label ?? '—'}`,
    category: 'Output',
    settings: [{ key: 'param', label: 'Param', kind: 'param', default: 'curlStrength' }],
    inputs: (n, reg) => {
      const d = reg.def(String(n.settings.param));
      return d && drivable(d) ? [paramSocket(d)] : [];
    },
    outputs: () => [],
  },
  folderNode('Simulation', FOLDERS.SIM, {
    status: 'mesh',
    buttons: [
      { label: 'Load mesh…', action: 'mesh:load' },
      { label: 'Clear mesh', action: 'mesh:clear' },
    ],
  }),
  folderNode('Forces', FOLDERS.FORCES),
  folderNode('Structure', FOLDERS.STRUCT),
  folderNode('Look', FOLDERS.LOOK),
  folderNode('Lit', FOLDERS.LIT),
  folderNode('Lights', FOLDERS.LIGHTS),
  folderNode('Environment', FOLDERS.ENV),
  folderNode('Shadows & ground', FOLDERS.SHADOWS),
  folderNode('GI & fog', FOLDERS.GI),
  folderNode('Glow', FOLDERS.GLOW),
  folderNode('Bloom', FOLDERS.BLOOM),
  folderNode('Depth of field', FOLDERS.DOF),
  folderNode('Trails', FOLDERS.TRAILS),
  {
    type: 'render',
    title: 'Render Output',
    category: 'Output',
    single: true,
    status: 'render',
    buttons: [
      { label: 'Show / hide frame', action: 'render:frame' },
      { label: 'Choose folder & render', action: 'render:start' },
      { label: 'Cancel', action: 'render:cancel' },
      { label: 'Audio start = playback', action: 'render:markAudio' },
    ],
    inputs: (_n, reg) => folderSockets(reg, FOLDERS.RENDER),
    outputs: () => [],
  },
];

export const NODE_TYPE = new Map(NODE_TYPES.map((t) => [t.type, t]));

export const nodeTitle = (n: GraphNode, reg: ParamRegistry): string => {
  const t = NODE_TYPE.get(n.type);
  if (!t) return n.type;
  return typeof t.title === 'string' ? t.title : t.title(n, reg);
};
