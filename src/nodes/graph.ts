import type { ParamRegistry } from '../params/registry';
import { NODE_TYPE, convert, type EvalContext, type GraphNode, type SocketDef, type Value } from './types';

/**
 * The parameter node graph: a second, optional way to set parameters.
 *
 * The sliders stay the source of truth for base values. Each frame the graph
 * is evaluated and every *connected* parameter input of an output node writes
 * its result into `registry.overrides` / `colorOverrides` — the same
 * mechanism audio modulation uses — so disabling or clearing the graph always
 * falls back to exactly the slider values. Unconnected parameter inputs are
 * just another view of the slider.
 */

export interface Link {
  from: string;
  out: string;
  to: string;
  in: string;
}

export interface GraphData {
  enabled: boolean;
  nodes: GraphNode[];
  links: Link[];
  view: { x: number; y: number; zoom: number };
}

const emptyData = (): GraphData => ({ enabled: true, nodes: [], links: [], view: { x: 40, y: 40, zoom: 1 } });

export class NodeGraph {
  data: GraphData = emptyData();
  /** Last evaluated outputs per node, for the editor's value readouts. */
  readonly outputs = new Map<string, Record<string, Value>>();
  /** Parameter keys the graph drove in the last evaluation. */
  readonly driven = new Set<string>();
  private state = new Map<string, Record<string, number>>();

  constructor(private readonly registry: ParamRegistry) {}

  inputsOf(n: GraphNode): SocketDef[] {
    return NODE_TYPE.get(n.type)?.inputs(n, this.registry) ?? [];
  }

  outputsOf(n: GraphNode): SocketDef[] {
    return NODE_TYPE.get(n.type)?.outputs(n, this.registry) ?? [];
  }

  node(id: string): GraphNode | undefined {
    return this.data.nodes.find((n) => n.id === id);
  }

  addNode(type: string, x: number, y: number): GraphNode | null {
    const t = NODE_TYPE.get(type);
    if (!t || (t.single && this.data.nodes.some((n) => n.type === type))) return null;
    let i = this.data.nodes.length + 1;
    while (this.node(`n${i}`)) i++;
    const settings: GraphNode['settings'] = {};
    for (const s of t.settings ?? []) settings[s.key] = s.default;
    const n: GraphNode = { id: `n${i}`, type, x, y, settings, inputs: {} };
    this.data.nodes.push(n);
    return n;
  }

  removeNode(id: string): void {
    this.data.nodes = this.data.nodes.filter((n) => n.id !== id);
    this.data.links = this.data.links.filter((l) => l.from !== id && l.to !== id);
    this.state.delete(id);
    this.outputs.delete(id);
  }

  linkInto(to: string, input: string): Link | undefined {
    return this.data.links.find((l) => l.to === to && l.in === input);
  }

  /** Connects an output to an input (replacing what fed it). False if it would make a cycle. */
  connect(from: string, out: string, to: string, input: string): boolean {
    if (from === to || this.reaches(to, from)) return false;
    const a = this.node(from);
    const b = this.node(to);
    if (!a || !b || !this.outputsOf(a).some((s) => s.key === out)) return false;
    const target = this.inputsOf(b).find((s) => s.key === input);
    if (!target || target.linkable === false) return false;
    this.disconnect(to, input);
    this.data.links.push({ from, out, to, in: input });
    return true;
  }

  disconnect(to: string, input: string): void {
    this.data.links = this.data.links.filter((l) => !(l.to === to && l.in === input));
  }

  /** True if `target` is downstream of `start`. */
  private reaches(start: string, target: string): boolean {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === target) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const l of this.data.links) if (l.from === id) stack.push(l.to);
    }
    return false;
  }

  /** Drops links whose sockets no longer exist (e.g. after a node setting changed). */
  prune(): void {
    this.data.links = this.data.links.filter((l) => {
      const a = this.node(l.from);
      const b = this.node(l.to);
      return (
        a && b && this.outputsOf(a).some((s) => s.key === l.out) && this.inputsOf(b).some((s) => s.key === l.in)
      );
    });
  }

  /** Clears stateful nodes (LFO phases, smoothing, envelopes). */
  reset(): void {
    this.state.clear();
  }

  clear(): void {
    const { enabled, view } = this.data;
    this.data = { ...emptyData(), enabled, view };
    this.reset();
    this.outputs.clear();
  }

  toJSON(): GraphData {
    return this.data;
  }

  /** Loads saved data, dropping anything unknown or malformed. */
  load(raw: unknown): void {
    const r = (raw ?? {}) as Partial<GraphData>;
    const d = emptyData();
    if (typeof r.enabled === 'boolean') d.enabled = r.enabled;
    if (r.view && [r.view.x, r.view.y, r.view.zoom].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      // Same zoom range as the editor's wheel.
      d.view = { x: r.view.x, y: r.view.y, zoom: Math.min(2, Math.max(0.25, r.view.zoom)) };
    }
    for (const n of Array.isArray(r.nodes) ? r.nodes : []) {
      const t = n && NODE_TYPE.get(n.type);
      if (!t || typeof n.id !== 'string' || d.nodes.some((m) => m.id === n.id)) continue;
      const settings: GraphNode['settings'] = {};
      for (const s of t.settings ?? []) {
        const v = n.settings?.[s.key];
        settings[s.key] = typeof v === typeof s.default ? v : s.default;
      }
      const inputs: GraphNode['inputs'] = {};
      for (const [k, v] of Object.entries(n.inputs ?? {})) {
        if (typeof v === 'number' || (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number'))) {
          inputs[k] = v as Value;
        }
      }
      d.nodes.push({ id: n.id, type: n.type, x: Number(n.x) || 0, y: Number(n.y) || 0, settings, inputs });
    }
    this.data = d;
    for (const l of Array.isArray(r.links) ? r.links : []) {
      if (l && [l.from, l.out, l.to, l.in].every((v) => typeof v === 'string')) this.connect(l.from, l.out, l.to, l.in);
    }
    this.prune();
    this.reset();
    this.outputs.clear();
  }

  /**
   * Evaluates the graph and writes driven parameters into the registry's
   * overrides (on top of whatever audio modulation already put there).
   */
  evaluate(ctx: Omit<EvalContext, 'registry'>): void {
    this.driven.clear();
    if (!this.data.enabled) {
      // No stale readouts in the editor while the graph is off.
      if (this.outputs.size) this.outputs.clear();
      return;
    }
    if (!this.data.nodes.length) return;
    this.indexLinks();
    const full: EvalContext = { ...ctx, registry: this.registry };
    this.computeAll(full);
    const reg = this.registry;
    for (const n of this.data.nodes) {
      const t = NODE_TYPE.get(n.type);
      if (!t || t.eval) continue;
      const incoming = this.incoming.get(n.id);
      if (!incoming) continue; // nothing linked: every input is just the slider
      for (const s of this.inputsOf(n)) {
        if (!s.param) continue;
        if (s.linkable === false) continue;
        const v = this.resolve(n, s);
        if (v === undefined) continue;
        const def = reg.def(s.param);
        if (!def) continue;
        if (s.type === 'color') {
          const [r, g, b] = convert(v, 'color') as number[];
          reg.colorOverrides.set(s.param, { r: Math.max(0, r), g: Math.max(0, g), b: Math.max(0, b) });
        } else {
          let x = convert(v, 'float') as number;
          if (!Number.isFinite(x)) continue;
          if (def.kind === 'int') x = Math.round(x);
          if (def.min !== undefined) x = Math.max(def.min, x);
          if (def.max !== undefined) x = Math.min(def.max, x);
          reg.overrides.set(s.param, x);
        }
        this.driven.add(s.param);
      }
    }
  }

  /** Value arriving at a linked input, converted to its type; undefined if unconnected. */
  /** Links grouped by target node and input, rebuilt once per evaluation. */
  private incoming = new Map<string, Map<string, Link>>();
  private byId = new Map<string, GraphNode>();

  private indexLinks(): void {
    this.incoming.clear();
    this.byId.clear();
    for (const n of this.data.nodes) this.byId.set(n.id, n);
    for (const l of this.data.links) {
      let m = this.incoming.get(l.to);
      if (!m) this.incoming.set(l.to, (m = new Map()));
      m.set(l.in, l);
    }
  }

  private resolve(n: GraphNode, s: SocketDef): Value | undefined {
    const l = this.incoming.get(n.id)?.get(s.key);
    if (!l) return undefined;
    const v = this.outputs.get(l.from)?.[l.out];
    return v === undefined ? undefined : convert(v, s.type);
  }

  private computeAll(ctx: EvalContext): void {
    const done = new Set<string>();
    const visit = (n: GraphNode) => {
      if (done.has(n.id)) return;
      done.add(n.id);
      for (const l of this.incoming.get(n.id)?.values() ?? []) {
        const src = this.byId.get(l.from);
        if (src) visit(src);
      }
      const t = NODE_TYPE.get(n.type);
      if (!t?.eval) return;
      const inp: Record<string, Value> = {};
      for (const s of this.inputsOf(n)) {
        inp[s.key] = this.resolve(n, s) ?? n.inputs[s.key] ?? s.default ?? 0;
        if (typeof inp[s.key] !== 'number' && s.type === 'float') inp[s.key] = convert(inp[s.key], 'float');
      }
      let st = this.state.get(n.id);
      if (!st) this.state.set(n.id, (st = {}));
      this.outputs.set(n.id, t.eval(inp, n, ctx, st));
    };
    for (const n of this.data.nodes) visit(n);
  }
}
