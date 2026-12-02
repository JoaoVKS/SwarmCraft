/**
 * Parameter registry: every knob is declared once (see defs.ts) and from that
 * single declaration we derive
 *   - the UI control (panel.ts),
 *   - the WGSL `Params` uniform struct and its byte layout,
 *   - preset save/load (JSON).
 * Modulation (audio slots, the node graph) writes temporary values into
 * `overrides` / `colorOverrides`; they win in `num()`, `color()` and `pack()`
 * but never touch `values`, so sliders, presets and saves keep the base value.
 */

export type Color = { r: number; g: number; b: number };
export type ParamValue = number | boolean | Color;
export type ParamKind = 'float' | 'int' | 'enum' | 'bool' | 'color';

export interface ParamDef {
  key: string;
  label: string;
  folder: string;
  kind: ParamKind;
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  /** For kind 'enum': label -> numeric value. */
  options?: Record<string, number>;
  /** Changing this value re-spawns every particle. */
  respawn?: boolean;
  /** Lives only on the CPU; not uploaded to the GPU. */
  cpu?: boolean;
}

interface Field {
  key: string;
  type: 'f32' | 'vec3f';
  offset: number;
}

const clone = (v: ParamValue): ParamValue =>
  typeof v === 'object' ? { r: v.r, g: v.g, b: v.b } : v;

export class ParamRegistry {
  readonly values: Record<string, ParamValue> = {};
  /** Modulated values for numeric params, recomputed every frame. */
  readonly overrides = new Map<string, number>();
  /** Same for color params. */
  readonly colorOverrides = new Map<string, Color>();
  readonly byteSize: number;
  private readonly fields: Field[] = [];
  private readonly byKey = new Map<string, ParamDef>();

  constructor(readonly defs: ParamDef[]) {
    let offset = 0;
    for (const d of defs) {
      if (this.byKey.has(d.key)) throw new Error(`Duplicate param key "${d.key}"`);
      this.byKey.set(d.key, d);
      this.values[d.key] = clone(d.default);
      if (d.cpu) continue;
      // WGSL uniform layout rules: f32 aligns to 4, vec3f aligns to 16 (size 12).
      const type = d.kind === 'color' ? 'vec3f' : 'f32';
      const align = type === 'vec3f' ? 16 : 4;
      offset = Math.ceil(offset / align) * align;
      this.fields.push({ key: d.key, type, offset });
      offset += type === 'vec3f' ? 12 : 4;
    }
    this.byteSize = Math.max(16, Math.ceil(offset / 16) * 16);
  }

  def(key: string): ParamDef | undefined {
    return this.byKey.get(key);
  }

  num(key: string): number {
    const o = this.overrides.get(key);
    if (o !== undefined) return o;
    const v = this.values[key];
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') return v;
    throw new Error(`Param "${key}" is not numeric`);
  }

  color(key: string): Color {
    return this.colorOverrides.get(key) ?? (this.values[key] as Color);
  }

  bool(key: string): boolean {
    return Boolean(this.values[key]);
  }

  /** WGSL declaration of the uniform struct, prepended to every shader. */
  wgslStruct(): string {
    const body = this.fields.map((f) => `  ${f.key}: ${f.type},`).join('\n');
    return `struct Params {\n${body || '  _pad: f32,'}\n}\n`;
  }

  /** Writes current values into a Float32Array of byteSize/4 elements. */
  pack(dst: Float32Array): void {
    for (const f of this.fields) {
      const v = this.values[f.key];
      const i = f.offset / 4;
      if (f.type === 'vec3f') {
        const c = this.colorOverrides.get(f.key) ?? (v as Color);
        dst[i] = c.r;
        dst[i + 1] = c.g;
        dst[i + 2] = c.b;
      } else {
        dst[i] = this.overrides.get(f.key) ?? (typeof v === 'boolean' ? (v ? 1 : 0) : (v as number));
      }
    }
  }

  snapshot(): Record<string, ParamValue> {
    const out: Record<string, ParamValue> = {};
    for (const d of this.defs) out[d.key] = clone(this.values[d.key]);
    return out;
  }

  /**
   * Applies a (possibly partial, possibly stale) set of values. Unknown keys and
   * wrongly-typed values are ignored, numbers are clamped. Returns changed keys.
   */
  apply(partial: Record<string, unknown>): string[] {
    const changed: string[] = [];
    for (const [key, raw] of Object.entries(partial)) {
      const d = this.byKey.get(key);
      if (!d) continue;
      let next: ParamValue | undefined;
      if (d.kind === 'color') {
        const c = raw as Partial<Color> | null;
        if (c && typeof c.r === 'number' && typeof c.g === 'number' && typeof c.b === 'number') {
          next = { r: c.r, g: c.g, b: c.b };
        }
      } else if (d.kind === 'bool') {
        if (typeof raw === 'boolean') next = raw;
      } else if (typeof raw === 'number' && Number.isFinite(raw)) {
        let n = raw;
        if (d.min !== undefined) n = Math.max(d.min, n);
        if (d.max !== undefined) n = Math.min(d.max, n);
        if (d.kind === 'int' || d.kind === 'enum') n = Math.round(n);
        // Enums only accept one of their options (a stale or hand-edited preset
        // could otherwise select a shape / resolution that does not exist).
        if (d.kind !== 'enum' || !d.options || Object.values(d.options).includes(n)) next = n;
      }
      if (next === undefined) continue;
      if (JSON.stringify(next) !== JSON.stringify(this.values[key])) changed.push(key);
      this.values[key] = next;
    }
    return changed;
  }

  resetToDefaults(): string[] {
    const defaults: Record<string, ParamValue> = {};
    for (const d of this.defs) defaults[d.key] = clone(d.default);
    return this.apply(defaults);
  }
}
