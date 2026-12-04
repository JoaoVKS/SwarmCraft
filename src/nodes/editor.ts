import { FOLDERS } from '../params/defs';
import { PARAM_HINTS } from '../params/hints';
import { nodeHint, socketHint } from './hints';
import type { Color, ParamDef, ParamRegistry } from '../params/registry';
import type { NodeGraph } from './graph';
import { FOLDER_NODE_TYPES, NODE_TYPES, NODE_TYPE, convert, drivable, nodeTitle, type GraphNode, type NodeCategory, type Rgb, type SettingDef, type SocketDef, type Value } from './types';

/**
 * DOM node editor for NodeGraph: nodes are absolutely positioned divs inside a
 * pan/zoom "world", links are SVG curves on top.
 *
 *   right-click / Shift+A   add node (type to search)
 *   drag a socket           link (drag a linked input away to unlink)
 *   drag a node / empty     move / pan;  wheel zooms
 *   X / Delete, Ctrl+D      delete / duplicate selected;  Home frames all
 */

export interface EditorHooks {
  /** A parameter's base value was edited from a node (refresh the sliders, respawn if needed, save). */
  onParamEdit(key: string): void;
  /** Graph changed (save). */
  onChange(): void;
  /**
   * App actions from node buttons and the session toolbar: 'audio:mic',
   * 'render:start', 'preset:<name>', 'respawn', 'reset', 'export', …
   */
  action(name: string): void;
  /** Status text for a node's status line ('audio', 'render'). */
  status(name: string): string;
  /** Built-in preset names for the toolbar. */
  presets: string[];
}

const UI_KEY = 'swarmcraft.nodeui.v1';

const BUTTON_HINTS: Record<string, string> = {
  'audio:mic': 'Listen to the microphone (the browser asks for permission).',
  'audio:system': 'Capture system or tab audio: in the share picker, tick "Share system audio" or "Share tab audio".',
  'audio:file': 'Play an audio file in a loop and analyse it. Needed for audio-synced renders.',
  'audio:stop': 'Stop the audio input; Audio outputs fall to 0.',
  'render:frame': 'Outline the output frame in the viewport, to frame the shot before rendering.',
  'render:start': 'Pick an output folder and render the sequence with the settings above.',
  'render:cancel': 'Stop the render after the current frame.',
  'render:markAudio': 'Set Audio start to the current playback position of the audio file.',
  'mesh:load': 'Open a 3D file (FBX, OBJ, glTF/GLB, STL, PLY, DAE, 3MF) for the Mesh spawn shapes. You can also drop it onto the window.',
  'mesh:clear': 'Forget the loaded 3D file.',
};

interface Field {
  update(): void;
}

interface NodeView {
  el: HTMLElement;
  readouts: Array<() => void>;
  fields: Field[];
}

const CATEGORIES: NodeCategory[] = ['Input', 'Generator', 'Math', 'Color', 'Output'];
const SVG_NS = 'http://www.w3.org/2000/svg';

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const fmt = (v: number) => {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : a >= 10 ? v.toFixed(2) : v.toFixed(3);
};
const toHex = (c: Rgb) =>
  '#' + c.map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0')).join('');
const fromHex = (s: string): Rgb => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as Rgb;
const cssColor = (c: Rgb) => toHex(c);

/** Shows a number or a color swatch in a readout span, writing the DOM only on change. */
function readoutSetter(el: HTMLElement): (v: Value | undefined, show?: (n: number) => string) => void {
  let last = '';
  return (v, show = fmt) => {
    const key = v === undefined ? '' : typeof v === 'number' ? `n${show(v)}` : `c${cssColor(v)}`;
    if (key === last) return;
    last = key;
    const swatch = key.startsWith('c');
    el.classList.toggle('ne-swatch', swatch);
    el.textContent = key.startsWith('n') ? key.slice(1) : '';
    el.style.background = swatch ? key.slice(1) : '';
  };
}

/** Blender-style number field: drag sideways to scrub (Shift = fine), click to type. */
function dragNumber(
  label: string,
  get: () => number,
  set: (v: number) => void,
  o: { step?: number; min?: number; max?: number },
): { el: HTMLElement; field: Field } {
  const el = h('div', 'ne-num');
  const lab = h('span', 'ne-num-label', label);
  const val = h('span', 'ne-num-value');
  el.append(lab, val);
  if (o.min !== undefined && o.max !== undefined) el.classList.add('ne-num-ranged');
  let editing = false;
  const step = o.step ?? 0.01;

  // Polled ~12×/s for every field: only touch the DOM when the value changed.
  let shown: number | undefined;
  const update = () => {
    if (editing) return;
    const v = get();
    if (v === shown) return;
    shown = v;
    val.textContent = step >= 1 && Number.isInteger(v) ? String(v) : fmt(v);
    if (o.min !== undefined && o.max !== undefined && o.max > o.min) {
      const t = Math.min(1, Math.max(0, (v - o.min) / (o.max - o.min)));
      el.style.setProperty('--fill', `${(t * 100).toFixed(1)}%`);
    }
  };
  const clampV = (v: number) => {
    if (o.min !== undefined) v = Math.max(o.min, v);
    if (o.max !== undefined) v = Math.min(o.max, v);
    return v;
  };
  const perPx = o.min !== undefined && o.max !== undefined ? Math.max(step / 4, (o.max - o.min) / 300) : step;
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step)) + 1));

  el.addEventListener('pointerdown', (e) => {
    if (editing || e.button !== 0) return;
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const v0 = get();
    let moved = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 3) return;
      moved = true;
      const v = clampV(v0 + dx * perPx * (ev.shiftKey ? 0.1 : 1));
      set(Number(v.toFixed(decimals)));
      update();
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (!moved) startEdit();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });

  function startEdit() {
    editing = true;
    const input = h('input', 'ne-num-input');
    input.value = String(Number(get().toFixed(decimals)));
    val.replaceWith(input);
    input.focus();
    input.select();
    const finish = (commit: boolean) => {
      if (!editing) return;
      editing = false;
      const v = Number(input.value.replace(',', '.'));
      if (commit && Number.isFinite(v)) set(clampV(v));
      input.replaceWith(val);
      shown = undefined;
      update();
    };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') finish(true);
      if (ev.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  }

  update();
  return { el, field: { update } };
}

export class NodeEditor {
  readonly root: HTMLElement;
  private readonly view: HTMLElement;
  private readonly world: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly tempPath: SVGPathElement;
  private readonly menu: HTMLElement;
  private readonly enabledBox: HTMLInputElement;
  private views = new Map<string, NodeView>();
  private selected: string | null = null;
  private hovered = false;
  private lastReadout = 0;
  private nodesOnly = false;
  private readonly modeBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  /** Last pointer position over the editor, for Shift+A placement. */
  private lastPointer = { x: 0, y: 0 };

  constructor(
    container: HTMLElement,
    private readonly graph: NodeGraph,
    private readonly registry: ParamRegistry,
    private readonly hooks: EditorHooks,
  ) {
    this.root = h('div', 'ne-root');
    this.root.hidden = true;

    const grip = h('div', 'ne-grip');
    const bar = h('div', 'ne-bar');
    bar.append(h('span', 'ne-title', 'Nodes'));
    const enabled = h('label', 'ne-check');
    this.enabledBox = h('input');
    this.enabledBox.type = 'checkbox';
    this.enabledBox.addEventListener('change', () => {
      this.graph.data.enabled = this.enabledBox.checked;
      this.root.classList.toggle('ne-disabled', !this.enabledBox.checked);
      this.hooks.onChange();
    });
    enabled.append(this.enabledBox, document.createTextNode(' Enabled'));
    const btn = (title: string, fn: () => void, tip = '') => {
      const b = h('button', 'ne-btn', title);
      b.title = tip;
      b.addEventListener('click', fn);
      return b;
    };
    // Session controls, shown only in nodes-only mode (the panel has them otherwise).
    const session = h('span', 'ne-session');
    const preset = h('select', 'ne-select ne-preset');
    preset.append(new Option('Preset…', ''));
    for (const p of hooks.presets) preset.append(new Option(p, p));
    preset.addEventListener('change', () => {
      if (preset.value) hooks.action(`preset:${preset.value}`);
      preset.value = '';
    });
    session.append(
      preset,
      btn('Respawn', () => hooks.action('respawn')),
      btn('Reset', () => hooks.action('reset'), 'Reset every parameter to its default'),
      btn('Export', () => hooks.action('export'), 'Export preset JSON (parameters + nodes)'),
      btn('Import', () => hooks.action('import'), 'Import preset JSON'),
      btn('Benchmark', () => hooks.action('benchmark')),
    );
    this.modeBtn = btn('Nodes only', () => this.setNodesOnly(!this.nodesOnly), 'Hide the slider panel and work only with nodes');
    this.closeBtn = btn('×', () => this.toggle(false), 'Close');
    bar.append(
      enabled,
      btn('Add', () => {
        const r = this.view.getBoundingClientRect();
        this.openMenu(r.left + 40, r.top + 20);
      }, 'Add node (right-click or Shift+A in the editor)'),
      btn('All params', () => this.addAllParams(), 'Add one node per parameter folder, plus Audio and Render Output'),
      btn('Example', () => this.loadExample(), 'Replace the graph with a small example'),
      btn('Frame', () => this.frameAll(), 'Fit all nodes (Home)'),
      btn('Tidy', () => this.tidy(), 'Re-stack each column of nodes so none overlap'),
      btn('Clear', () => {
        if (this.graph.data.nodes.length && !confirm('Remove every node?')) return;
        this.graph.clear();
        this.rebuild();
        this.hooks.onChange();
      }),
      session,
      h('span', 'ne-hint', 'right-click: add · drag sockets: link · X: delete · Ctrl+D: duplicate · wheel: zoom'),
      this.modeBtn,
      this.closeBtn,
    );

    this.view = h('div', 'ne-view');
    this.world = h('div', 'ne-world');
    this.svg = document.createElementNS(SVG_NS, 'svg');
    this.svg.classList.add('ne-links');
    this.tempPath = document.createElementNS(SVG_NS, 'path');
    this.tempPath.classList.add('ne-link', 'ne-link-temp');
    this.view.append(this.world);
    this.world.append(this.svg);
    this.menu = h('div', 'ne-menu');
    this.menu.hidden = true;
    this.root.append(grip, bar, this.view, this.menu);
    container.append(this.root);

    this.bindView();
    this.bindGrip(grip);
    this.root.addEventListener('pointerenter', () => (this.hovered = true));
    this.root.addEventListener('pointerleave', () => (this.hovered = false));
    window.addEventListener('pointermove', (e) => (this.lastPointer = { x: e.clientX, y: e.clientY }), { passive: true });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('resize', () => {
      // Keep a docked editor inside a window that got smaller.
      const hv = parseFloat(document.body.style.getPropertyValue('--ne-h'));
      if (Number.isFinite(hv)) this.setHeight(hv);
    });
    this.rebuild();

    try {
      const ui = JSON.parse(localStorage.getItem(UI_KEY) ?? '{}') as { open?: boolean; nodesOnly?: boolean; height?: number };
      if (typeof ui.height === 'number') this.setHeight(ui.height);
      if (ui.nodesOnly) this.setNodesOnly(true);
      else if (ui.open) this.toggle(true);
    } catch {
      /* ignore corrupt storage */
    }
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  toggle(show = this.root.hidden): void {
    this.root.hidden = !show;
    if (show) this.rebuild();
    this.saveUi();
  }

  /**
   * Nodes-only mode: the slider panel is hidden, the editor docks under the
   * viewport (the canvas shrinks to the space above it) and shows the
   * session controls. An empty graph gets one node per parameter folder.
   */
  setNodesOnly(on: boolean): void {
    this.nodesOnly = on;
    document.body.classList.toggle('nodes-only', on);
    this.modeBtn.textContent = on ? 'Show panel' : 'Nodes only';
    this.modeBtn.title = on ? 'Back to the slider panel (the graph stays)' : 'Hide the slider panel and work only with nodes';
    this.closeBtn.hidden = on;
    this.root.hidden = false;
    this.rebuild();
    if (on && !this.graph.data.nodes.length) this.addAllParams();
    this.saveUi();
  }

  private setHeight(px: number): void {
    const hgt = Math.min(window.innerHeight - 80, Math.max(160, px));
    document.body.style.setProperty('--ne-h', `${hgt}px`);
  }

  private saveUi(): void {
    const hv = parseFloat(document.body.style.getPropertyValue('--ne-h'));
    localStorage.setItem(
      UI_KEY,
      JSON.stringify({ open: !this.root.hidden, nodesOnly: this.nodesOnly, height: Number.isFinite(hv) ? hv : undefined }),
    );
  }

  /** Adds the folder output nodes (and Audio, Render Output) that are not in the graph yet. */
  addAllParams(): void {
    const have = new Set(this.graph.data.nodes.map((n) => n.type));
    const types = ['audio', ...FOLDER_NODE_TYPES, 'render'].filter((t) => !have.has(t));
    if (!types.length) return this.frameAll();
    // Columns to the right of whatever is already there.
    let x0 = 0;
    for (const v of this.views.values()) x0 = Math.max(x0, v.el.offsetLeft + v.el.offsetWidth + 60);
    let x = x0;
    let y = 0;
    for (const t of types) {
      const n = this.graph.addNode(t, x, y);
      if (!n) continue;
      this.buildNode(n);
      const hgt = this.views.get(n.id)!.el.offsetHeight;
      y += hgt + 20;
      if (y > 700) {
        x += 230;
        y = 0;
      }
    }
    this.drawLinks();
    this.frameAll();
    this.hooks.onChange();
  }

  /** Call every frame; refreshes value readouts ~12×/s. */
  tick(now: number): void {
    if (this.root.hidden || now - this.lastReadout < 80) return;
    this.lastReadout = now;
    for (const v of this.views.values()) {
      for (const r of v.readouts) r();
      for (const f of v.fields) f.update();
    }
  }

  // ── building ──

  rebuild(): void {
    this.enabledBox.checked = this.graph.data.enabled;
    this.root.classList.toggle('ne-disabled', !this.graph.data.enabled);
    for (const v of this.views.values()) v.el.remove();
    this.views.clear();
    for (const n of this.graph.data.nodes) this.buildNode(n);
    this.applyView();
    this.drawLinks();
  }

  private rebuildNode(n: GraphNode): void {
    this.views.get(n.id)?.el.remove();
    this.buildNode(n);
    this.drawLinks();
  }

  private buildNode(n: GraphNode): void {
    const t = NODE_TYPE.get(n.type);
    if (!t) return;
    const el = h('div', `ne-node ne-cat-${t.category.toLowerCase()}`);
    el.dataset.id = n.id;
    el.style.left = `${n.x}px`;
    el.style.top = `${n.y}px`;
    if (n.id === this.selected) el.classList.add('ne-selected');
    const view: NodeView = { el, readouts: [], fields: [] };

    const head = h('div', 'ne-head');
    head.append(h('span', 'ne-head-title', nodeTitle(n, this.registry)), h('span', 'ne-head-cat', t.category));
    head.title = nodeHint(n.type, typeof t.title === 'string' ? t.title : undefined);
    const del = h('button', 'ne-del', '×');
    del.title = 'Delete node';
    del.addEventListener('pointerdown', (e) => e.stopPropagation());
    del.addEventListener('click', () => this.deleteNode(n.id));
    head.append(del);
    el.append(head);

    // Outputs, then settings, then inputs (Blender's order).
    for (const s of this.graph.outputsOf(n)) {
      const row = h('div', 'ne-row ne-row-out');
      row.title = socketHint(n.type, s.key);
      const readout = h('span', 'ne-readout');
      row.append(readout, h('span', 'ne-label', s.label), this.socket(n, s, 'out'));
      el.append(row);
      const show = readoutSetter(readout);
      view.readouts.push(() => show(this.graph.outputs.get(n.id)?.[s.key]));
    }
    if (t.status) {
      const line = h('div', 'ne-row ne-status');
      const key = t.status;
      el.append(line);
      view.readouts.push(() => {
        const text = this.hooks.status(key);
        if (line.textContent !== text) line.textContent = text;
      });
    }
    if (t.buttons?.length) {
      const row = h('div', 'ne-row ne-buttons');
      for (const b of t.buttons) {
        const button = h('button', 'ne-btn', b.label);
        button.title = BUTTON_HINTS[b.action] ?? '';
        button.addEventListener('pointerdown', (e) => e.stopPropagation());
        button.addEventListener('click', () => this.hooks.action(b.action));
        row.append(button);
      }
      el.append(row);
    }
    for (const s of t.settings ?? []) el.append(this.settingRow(n, s, view));
    for (const s of this.graph.inputsOf(n)) el.append(this.inputRow(n, s, view));
    if (!this.graph.inputsOf(n).length && t.category === 'Output') {
      el.append(h('div', 'ne-row ne-empty', 'nothing drivable'));
    }

    this.world.append(el);
    this.views.set(n.id, view);
    for (const r of view.readouts) r();
  }

  private socket(n: GraphNode, s: SocketDef, side: 'in' | 'out'): HTMLElement {
    const k = h('span', `ne-sock ne-sock-${side} ne-type-${s.type}`);
    k.dataset.node = n.id;
    k.dataset.sock = s.key;
    k.dataset.side = side;
    k.title = s.type;
    return k;
  }

  private settingRow(n: GraphNode, s: SettingDef, view: NodeView): HTMLElement {
    const row = h('div', 'ne-row ne-row-setting');
    row.title = socketHint(n.type, s.key);
    const changed = () => {
      this.graph.prune();
      this.rebuildNode(n);
      this.hooks.onChange();
    };
    if (s.kind === 'enum' || s.kind === 'param') {
      const sel = h('select', 'ne-select');
      if (s.kind === 'enum') {
        for (const [label, value] of Object.entries(s.options ?? {})) sel.append(new Option(label, String(value)));
        sel.value = String(n.settings[s.key]);
      } else {
        this.paramOptions(sel, n.type === 'set' ? drivable : () => true);
        sel.value = String(n.settings[s.key]);
      }
      sel.addEventListener('pointerdown', (e) => e.stopPropagation());
      sel.addEventListener('change', () => {
        n.settings[s.key] = s.kind === 'enum' ? Number(sel.value) : sel.value;
        changed();
      });
      row.append(sel);
    } else if (s.kind === 'bool') {
      const lab = h('label', 'ne-check');
      const box = h('input');
      box.type = 'checkbox';
      box.checked = Boolean(n.settings[s.key]);
      box.addEventListener('pointerdown', (e) => e.stopPropagation());
      box.addEventListener('change', () => {
        n.settings[s.key] = box.checked;
        this.hooks.onChange();
      });
      lab.append(box, document.createTextNode(` ${s.label}`));
      row.append(lab);
    } else {
      const { el, field } = dragNumber(
        s.label,
        () => Number(n.settings[s.key]),
        (v) => {
          n.settings[s.key] = v;
          this.hooks.onChange();
        },
        { step: s.step },
      );
      view.fields.push(field);
      row.append(el);
    }
    return row;
  }

  private paramOptions(sel: HTMLSelectElement, filter: (d: ParamDef) => boolean): void {
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const d of this.registry.defs) {
      if (!filter(d) || d.folder === FOLDERS.RENDER) continue;
      let g = groups.get(d.folder);
      if (!g) {
        g = document.createElement('optgroup');
        g.label = d.folder;
        groups.set(d.folder, g);
        sel.append(g);
      }
      g.append(new Option(d.label, d.key));
    }
  }

  private inputRow(n: GraphNode, s: SocketDef, view: NodeView): HTMLElement {
    const row = h('div', 'ne-row ne-row-in');
    row.title = socketHint(n.type, s.key, s.param);
    const def = s.param ? this.registry.def(s.param) : undefined;
    if (s.linkable === false && def && (def.kind === 'enum' || def.kind === 'bool')) {
      row.append(this.paramChoice(def, view));
      return row;
    }
    if (s.linkable !== false) row.append(this.socket(n, s, 'in'));
    else row.classList.add('ne-plain');
    const link = this.graph.linkInto(n.id, s.key);
    if (link) {
      // Driven: label plus the incoming value.
      const readout = h('span', 'ne-readout');
      row.classList.add('ne-linked');
      row.append(h('span', 'ne-label', s.label), readout);
      const show = readoutSetter(readout);
      // Show what the input actually receives: converted to its type, clamped like the parameter.
      view.readouts.push(() => {
        const v = this.graph.outputs.get(link.from)?.[link.out];
        show(v === undefined ? undefined : convert(v, s.type), (x) => fmt(this.clampTo(s, x)));
      });
      return row;
    }
    const reg = this.registry;
    if (s.type === 'color') {
      const getC = (): Rgb => {
        if (s.param) {
          const c = reg.values[s.param] as Color;
          return [c.r, c.g, c.b];
        }
        const v = n.inputs[s.key] ?? s.default ?? [0.5, 0.5, 0.5];
        return typeof v === 'number' ? [v, v, v] : v;
      };
      const input = h('input', 'ne-color');
      input.type = 'color';
      input.addEventListener('pointerdown', (e) => e.stopPropagation());
      input.addEventListener('input', () => {
        const c = fromHex(input.value);
        if (s.param) {
          reg.apply({ [s.param]: { r: c[0], g: c[1], b: c[2] } });
          this.hooks.onParamEdit(s.param);
        } else {
          n.inputs[s.key] = c;
          this.hooks.onChange();
        }
      });
      row.append(h('span', 'ne-label', s.label), input);
      view.fields.push({
        update: () => {
          if (document.activeElement !== input) input.value = toHex(getC());
        },
      });
      view.fields[view.fields.length - 1].update();
      return row;
    }
    const { el, field } = dragNumber(
      s.label,
      () => {
        if (s.param) return reg.values[s.param] as number;
        const v: Value = n.inputs[s.key] ?? s.default ?? 0;
        return typeof v === 'number' ? v : v[0];
      },
      (v) => {
        if (s.param) {
          reg.apply({ [s.param]: v });
          this.hooks.onParamEdit(s.param);
        } else {
          n.inputs[s.key] = v;
          this.hooks.onChange();
        }
      },
      { step: s.step, min: s.min, max: s.max },
    );
    if (s.param) el.classList.add('ne-num-param');
    view.fields.push(field);
    row.append(el);
    return row;
  }

  /** Select / checkbox bound to an enum or bool parameter. */
  private paramChoice(def: ParamDef, view: NodeView): HTMLElement {
    const reg = this.registry;
    const commit = (v: number | boolean) => {
      reg.apply({ [def.key]: v });
      this.hooks.onParamEdit(def.key);
    };
    if (def.kind === 'bool') {
      const lab = h('label', 'ne-check ne-param-check');
      lab.title = PARAM_HINTS[def.key] ?? '';
      const box = h('input');
      box.type = 'checkbox';
      box.addEventListener('pointerdown', (e) => e.stopPropagation());
      box.addEventListener('change', () => commit(box.checked));
      lab.append(box, document.createTextNode(` ${def.label}`));
      view.fields.push({ update: () => (box.checked = Boolean(reg.values[def.key])) });
      view.fields[view.fields.length - 1].update();
      return lab;
    }
    const wrap = h('div', 'ne-choice');
    wrap.title = PARAM_HINTS[def.key] ?? '';
    const sel = h('select', 'ne-select');
    for (const [label, value] of Object.entries(def.options ?? {})) sel.append(new Option(label, String(value)));
    sel.addEventListener('pointerdown', (e) => e.stopPropagation());
    sel.addEventListener('change', () => commit(Number(sel.value)));
    wrap.append(h('span', 'ne-label', def.label), sel);
    view.fields.push({
      update: () => {
        if (document.activeElement !== sel) sel.value = String(reg.values[def.key]);
      },
    });
    view.fields[view.fields.length - 1].update();
    return wrap;
  }

  private clampTo(s: SocketDef, v: number): number {
    if (!s.param) return v;
    const d = this.registry.def(s.param);
    if (d?.kind === 'int') v = Math.round(v);
    if (s.min !== undefined) v = Math.max(s.min, v);
    if (s.max !== undefined) v = Math.min(s.max, v);
    return v;
  }

  // ── links ──

  private socketPos(nodeId: string, key: string, side: 'in' | 'out'): { x: number; y: number } | null {
    const el = this.views.get(nodeId)?.el.querySelector<HTMLElement>(
      `.ne-sock[data-side="${side}"][data-sock="${CSS.escape(key)}"]`,
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return this.toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }

  private curve(a: { x: number; y: number }, b: { x: number; y: number }): string {
    const d = Math.max(30, Math.abs(b.x - a.x) * 0.5);
    return `M${a.x},${a.y} C${a.x + d},${a.y} ${b.x - d},${b.y} ${b.x},${b.y}`;
  }

  private linksQueued = 0;

  /** Redraws links at most once per animation frame (node drags fire many moves per frame). */
  private scheduleLinks(): void {
    if (this.linksQueued) return;
    this.linksQueued = requestAnimationFrame(() => {
      this.linksQueued = 0;
      this.drawLinks();
    });
  }

  private drawLinks(): void {
    if (this.linksQueued) {
      cancelAnimationFrame(this.linksQueued);
      this.linksQueued = 0;
    }
    this.svg.replaceChildren();
    for (const l of this.graph.data.links) {
      const a = this.socketPos(l.from, l.out, 'out');
      const b = this.socketPos(l.to, l.in, 'in');
      if (!a || !b) continue;
      const p = document.createElementNS(SVG_NS, 'path');
      p.classList.add('ne-link');
      const src = this.views.get(l.from)?.el.querySelector(`.ne-sock-out[data-sock="${CSS.escape(l.out)}"]`);
      if (src?.classList.contains('ne-type-color')) p.classList.add('ne-link-color');
      p.setAttribute('d', this.curve(a, b));
      this.svg.append(p);
    }
    this.svg.append(this.tempPath);
    this.tempPath.setAttribute('d', '');
  }

  // ── view / interaction ──

  private toWorld(cx: number, cy: number) {
    const r = this.view.getBoundingClientRect();
    const v = this.graph.data.view;
    return { x: (cx - r.left - v.x) / v.zoom, y: (cy - r.top - v.y) / v.zoom };
  }

  private applyView(): void {
    const v = this.graph.data.view;
    this.world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`;
    this.view.style.backgroundPosition = `${v.x}px ${v.y}px`;
    this.view.style.backgroundSize = `${24 * v.zoom}px ${24 * v.zoom}px`;
  }

  private select(id: string | null): void {
    this.selected = id;
    for (const [nid, v] of this.views) v.el.classList.toggle('ne-selected', nid === id);
  }

  private deleteNode(id: string): void {
    this.graph.removeNode(id);
    if (this.selected === id) this.selected = null;
    this.views.get(id)?.el.remove();
    this.views.delete(id);
    this.rebuildLinkedRows();
    this.hooks.onChange();
  }

  /** Re-renders nodes whose inputs' linked state may have changed, then links. */
  private rebuildLinkedRows(): void {
    for (const n of this.graph.data.nodes) {
      const v = this.views.get(n.id);
      if (!v) continue;
      const linked = new Set(this.graph.data.links.filter((l) => l.to === n.id).map((l) => l.in));
      const shown = new Set([...v.el.querySelectorAll<HTMLElement>('.ne-linked .ne-sock')].map((e) => e.dataset.sock!));
      if (linked.size !== shown.size || [...linked].some((k) => !shown.has(k))) {
        v.el.remove();
        this.buildNode(n);
      }
    }
    this.drawLinks();
  }

  private bindView(): void {
    const view = this.view;
    view.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.openMenu(e.clientX, e.clientY);
    });
    view.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const v = this.graph.data.view;
        const r = view.getBoundingClientRect();
        const mx = e.clientX - r.left;
        const my = e.clientY - r.top;
        const z = Math.min(2, Math.max(0.25, v.zoom * Math.exp(-e.deltaY * 0.0015)));
        v.x = mx - ((mx - v.x) * z) / v.zoom;
        v.y = my - ((my - v.y) * z) / v.zoom;
        v.zoom = z;
        // Links live inside the transformed world: no redraw needed.
        this.applyView();
        this.hooks.onChange();
      },
      { passive: false },
    );

    view.addEventListener('pointerdown', (e) => {
      this.closeMenu();
      const target = e.target as HTMLElement;
      if (e.button === 2) return;
      const sock = target.closest<HTMLElement>('.ne-sock');
      if (sock && e.button === 0) return this.dragLink(e, sock);
      const nodeEl = target.closest<HTMLElement>('.ne-node');
      if (nodeEl && e.button === 0) {
        if (target.closest('input, select, button, .ne-num')) return;
        return this.dragNode(e, nodeEl.dataset.id!);
      }
      if (e.button === 0 || e.button === 1) {
        e.preventDefault();
        if (e.button === 0) this.select(null);
        this.dragPan(e);
      }
    });
  }

  private capture(e: PointerEvent, move: (ev: PointerEvent) => void, up: (ev: PointerEvent) => void): void {
    const el = this.view;
    el.setPointerCapture(e.pointerId);
    const end = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      up(ev);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  private dragPan(e: PointerEvent): void {
    const v = this.graph.data.view;
    const x0 = e.clientX - v.x;
    const y0 = e.clientY - v.y;
    this.capture(
      e,
      (ev) => {
        v.x = ev.clientX - x0;
        v.y = ev.clientY - y0;
        this.applyView();
      },
      () => this.hooks.onChange(),
    );
  }

  private dragNode(e: PointerEvent, id: string): void {
    const n = this.graph.node(id);
    const el = this.views.get(id)?.el;
    if (!n || !el) return;
    this.select(id);
    this.world.append(el); // on top
    const p0 = this.toWorld(e.clientX, e.clientY);
    const nx = n.x;
    const ny = n.y;
    this.capture(
      e,
      (ev) => {
        const p = this.toWorld(ev.clientX, ev.clientY);
        n.x = Math.round(nx + p.x - p0.x);
        n.y = Math.round(ny + p.y - p0.y);
        el.style.left = `${n.x}px`;
        el.style.top = `${n.y}px`;
        this.scheduleLinks();
      },
      () => {
        this.drawLinks();
        this.hooks.onChange();
      },
    );
  }

  private dragLink(e: PointerEvent, sock: HTMLElement): void {
    e.preventDefault();
    let side = sock.dataset.side as 'in' | 'out';
    let node = sock.dataset.node!;
    let key = sock.dataset.sock!;
    if (side === 'in') {
      // Grabbing a linked input picks the link up from its source.
      const l = this.graph.linkInto(node, key);
      if (l) {
        this.graph.disconnect(node, key);
        this.rebuildLinkedRows();
        this.hooks.onChange();
        side = 'out';
        node = l.from;
        key = l.out;
      }
    }
    const anchor = () => this.socketPos(node, key, side);
    this.capture(
      e,
      (ev) => {
        const a = anchor();
        if (!a) return;
        const p = this.toWorld(ev.clientX, ev.clientY);
        this.tempPath.setAttribute('d', side === 'out' ? this.curve(a, p) : this.curve(p, a));
      },
      (ev) => {
        this.tempPath.setAttribute('d', '');
        const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.ne-sock');
        if (!hit || hit.dataset.side === side) return;
        const ok =
          side === 'out'
            ? this.graph.connect(node, key, hit.dataset.node!, hit.dataset.sock!)
            : this.graph.connect(hit.dataset.node!, hit.dataset.sock!, node, key);
        if (ok) {
          this.rebuildLinkedRows();
          this.hooks.onChange();
        }
      },
    );
  }

  private bindGrip(grip: HTMLElement): void {
    grip.addEventListener('pointerdown', (e) => {
      grip.setPointerCapture(e.pointerId);
      const y0 = e.clientY;
      const h0 = this.root.getBoundingClientRect().height;
      const move = (ev: PointerEvent) => this.setHeight(h0 + y0 - ev.clientY);
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        this.saveUi();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }

  private onKey(e: KeyboardEvent): void {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
    // Shift+A works anywhere (over the viewport too): opens the editor if needed.
    if ((e.key === 'A' || e.key === 'a') && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      if (this.root.hidden) this.toggle(true);
      const r = this.view.getBoundingClientRect();
      const inView =
        this.lastPointer.x >= r.left && this.lastPointer.x <= r.right && this.lastPointer.y >= r.top && this.lastPointer.y <= r.bottom;
      if (inView) this.openMenu(this.lastPointer.x, this.lastPointer.y);
      else this.openMenu(r.left + r.width / 2 - 140, r.top + 30, this.toWorld(r.left + r.width / 2, r.top + r.height / 2));
      return;
    }
    if (this.root.hidden || !this.hovered) return;
    if (e.key === 'Escape') this.closeMenu();
    else if ((e.key === 'x' || e.key === 'X' || e.key === 'Delete') && !e.ctrlKey && this.selected) {
      this.deleteNode(this.selected);
    } else if ((e.key === 'd' || e.key === 'D') && (e.ctrlKey || e.shiftKey) && this.selected) {
      e.preventDefault();
      this.duplicate(this.selected);
    } else if (e.key === 'Home') {
      this.frameAll();
    } else return;
    e.stopPropagation();
  }

  private duplicate(id: string): void {
    const src = this.graph.node(id);
    if (!src) return;
    const n = this.graph.addNode(src.type, src.x + 30, src.y + 30);
    if (!n) return;
    n.settings = { ...src.settings };
    n.inputs = JSON.parse(JSON.stringify(src.inputs));
    this.buildNode(n);
    this.select(n.id);
    this.drawLinks();
    this.hooks.onChange();
  }

  /** Groups nodes into columns by x and re-stacks each column top-down without overlaps. */
  tidy(): void {
    const nodes = [...this.graph.data.nodes].sort((a, b) => a.x - b.x);
    const columns: GraphNode[][] = [];
    for (const n of nodes) {
      const col = columns.find((c) => Math.abs(c[0].x - n.x) < 120);
      if (col) col.push(n);
      else columns.push([n]);
    }
    for (const col of columns) {
      col.sort((a, b) => a.y - b.y);
      let y = col[0].y;
      for (const n of col) {
        n.x = col[0].x;
        n.y = Math.max(n.y, y);
        y = n.y + (this.views.get(n.id)?.el.offsetHeight ?? 100) + 20;
      }
    }
    this.rebuild();
    this.hooks.onChange();
  }

  frameAll(): void {
    const els = [...this.views.values()].map((v) => v.el);
    const v = this.graph.data.view;
    if (!els.length) {
      Object.assign(v, { x: 40, y: 40, zoom: 1 });
    } else {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const el of els) {
        x0 = Math.min(x0, el.offsetLeft);
        y0 = Math.min(y0, el.offsetTop);
        x1 = Math.max(x1, el.offsetLeft + el.offsetWidth);
        y1 = Math.max(y1, el.offsetTop + el.offsetHeight);
      }
      const r = this.view.getBoundingClientRect();
      const pad = 30;
      const z = Math.min(1.2, Math.max(0.25, Math.min((r.width - 2 * pad) / (x1 - x0), (r.height - 2 * pad) / (y1 - y0))));
      v.zoom = z;
      v.x = (r.width - (x1 - x0) * z) / 2 - x0 * z;
      v.y = (r.height - (y1 - y0) * z) / 2 - y0 * z;
    }
    this.applyView();
    this.drawLinks();
    this.hooks.onChange();
  }

  // ── add menu ──

  /**
   * Add-node search (Shift+A / right-click), like Blender's: type to filter,
   * arrows to move, Enter to add. Typing a parameter name also offers
   * "Set parameter" / "Parameter" nodes already pointed at it.
   */
  private openMenu(cx: number, cy: number, place?: { x: number; y: number }): void {
    const rootR = this.root.getBoundingClientRect();
    const at = place ?? this.toWorld(cx, cy);
    this.menu.replaceChildren();
    const search = h('input', 'ne-search');
    search.placeholder = 'Search nodes and parameters…';
    const list = h('div', 'ne-menu-list');
    // Keep focus in the search field while clicking items.
    list.addEventListener('mousedown', (e) => e.preventDefault());
    const help = h('div', 'ne-menu-help');
    this.menu.append(search, list, help);

    interface Entry {
      label: string;
      path: string;
      hint: string;
      cat: NodeCategory;
      add(): void;
    }
    const entries: Entry[] = [];
    for (const t of NODE_TYPES) {
      if (t.single && this.graph.data.nodes.some((n) => n.type === t.type)) continue;
      const label = typeof t.title === 'string' ? t.title : menuName(t.type);
      entries.push({ label, path: t.category, hint: nodeHint(t.type, label), cat: t.category, add: () => this.add(t.type, at.x, at.y) });
    }
    // Parameter shortcuts, only listed while searching.
    const paramEntries: Entry[] = [];
    for (const d of this.registry.defs) {
      if (d.folder === FOLDERS.RENDER) continue;
      const hint = PARAM_HINTS[d.key] ?? '';
      if (drivable(d)) {
        paramEntries.push({
          label: d.label,
          path: `Set parameter › ${d.folder}`,
          hint: `Drive "${d.label}" from the graph. ${hint}`,
          cat: 'Output',
          add: () => this.add('set', at.x, at.y, { param: d.key }),
        });
      }
      paramEntries.push({
        label: d.label,
        path: `Parameter › ${d.folder}`,
        hint: `Read the slider value of "${d.label}". ${hint}`,
        cat: 'Input',
        add: () => this.add('param', at.x, at.y, { param: d.key }),
      });
    }

    let shown: Entry[] = [];
    let items: HTMLElement[] = [];
    let active = 0;
    const setActive = (i: number) => {
      if (!items.length) return;
      active = (i + items.length) % items.length;
      items.forEach((el, k) => el.classList.toggle('ne-menu-active', k === active));
      items[active].scrollIntoView({ block: 'nearest' });
      help.textContent = shown[active].hint;
    };
    const fill = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      items = [];
      if (!q) {
        // Browse: grouped by category.
        shown = [];
        for (const cat of CATEGORIES) {
          const inCat = entries.filter((e) => e.cat === cat);
          if (!inCat.length) continue;
          list.append(h('div', `ne-menu-cat ne-cat-${cat.toLowerCase()}`, cat));
          shown.push(...inCat);
        }
      } else {
        // Search: flat, best matches first (name start, word start, anywhere).
        const score = (e: Entry) => {
          const l = e.label.toLowerCase();
          if (l.startsWith(q)) return 0;
          if (l.split(/[\s·(]+/).some((w) => w.startsWith(q))) return 1;
          if (l.includes(q)) return 2;
          if (e.path.toLowerCase().includes(q)) return 3;
          return -1;
        };
        shown = [...entries, ...paramEntries]
          .map((e) => [score(e), e] as const)
          .filter(([sc]) => sc >= 0)
          .sort((a, b) => a[0] - b[0])
          .slice(0, 40)
          .map(([, e]) => e);
        if (!shown.length) list.append(h('div', 'ne-menu-none', 'No match'));
      }
      let i = 0;
      let lastCat = '';
      for (const e of shown) {
        if (!q && e.cat !== lastCat) {
          lastCat = e.cat;
          list.append(list.querySelector(`.ne-cat-${e.cat.toLowerCase()}`)!);
        }
        const item = h('div', 'ne-menu-item');
        item.append(h('span', 'ne-menu-name', e.label));
        if (q) item.append(h('span', 'ne-menu-path', e.path));
        item.title = e.hint;
        const k = i++;
        item.addEventListener('pointerenter', () => setActive(k));
        item.addEventListener('click', () => e.add());
        list.append(item);
        items.push(item);
      }
      setActive(0);
      if (!items.length) help.textContent = '';
    };
    fill();
    search.addEventListener('input', fill);
    search.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') this.closeMenu();
      else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive(active + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(active - 1);
      } else if (e.key === 'Enter' && shown[active]) shown[active].add();
    });
    search.addEventListener('blur', () => {
      // Clicking an item fires before blur closes the menu.
      setTimeout(() => {
        if (!this.menu.contains(document.activeElement)) this.closeMenu();
      }, 150);
    });

    this.menu.hidden = false;
    const mw = 280;
    const left = Math.min(cx - rootR.left, rootR.width - mw - 8);
    const top = Math.max(4, Math.min(cy - rootR.top, rootR.height - 220));
    this.menu.style.left = `${Math.max(4, left)}px`;
    this.menu.style.top = `${top}px`;
    this.menu.style.maxHeight = `${Math.max(160, rootR.height - top - 8)}px`;
    search.focus();
  }

  private closeMenu(): void {
    this.menu.hidden = true;
  }

  private add(type: string, x: number, y: number, settings: GraphNode['settings'] = {}): void {
    this.closeMenu();
    const n = this.graph.addNode(type, Math.round(x), Math.round(y));
    if (!n) return;
    Object.assign(n.settings, settings);
    this.buildNode(n);
    this.select(n.id);
    this.drawLinks();
    this.hooks.onChange();
  }

  private loadExample(): void {
    if (this.graph.data.nodes.length && !confirm('Replace the current graph with the example?')) return;
    const g = this.graph;
    g.clear();
    const audio = g.addNode('audio', 0, 0)!;
    const map = g.addNode('maprange', 220, -10)!;
    map.inputs = { toMin: 0.15, toMax: 2.5 };
    const lfo = g.addNode('lfo', 0, 230)!;
    lfo.inputs = { rate: 0.05 };
    const hsv = g.addNode('hsv', 220, 230)!;
    hsv.inputs = { s: 0.55, v: 0.95 };
    const forces = g.addNode(`out:${FOLDERS.FORCES}`, 460, -20)!;
    const set = g.addNode('set', 460, 300)!;
    set.settings.param = 'colorC';
    g.connect(audio.id, 'bass', map.id, 'value');
    g.connect(map.id, 'value', forces.id, 'curlStrength');
    g.connect(lfo.id, 'value', hsv.id, 'h');
    g.connect(hsv.id, 'color', set.id, 'colorC');
    g.data.enabled = true;
    this.rebuild();
    this.frameAll();
    this.hooks.onChange();
  }
}

function menuName(type: string): string {
  if (type === 'lfo') return 'LFO';
  if (type === 'math') return 'Math';
  if (type === 'set') return 'Set parameter';
  if (type === 'envelope') return 'Envelope';
  return type;
}
