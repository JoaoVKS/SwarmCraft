import type { ParamDef, ParamRegistry } from '../params/registry';
import { AUDIO_SIGNALS, type AudioFeatures, type AudioSignal } from './analyzer';

/**
 * Modulation slots: each routes one audio signal to one parameter.
 *
 *   value = base + amount · range · signal      (clamped to the param's range)
 *
 * `range` is the parameter's max - min, so amount 0.25 at full signal moves
 * the value a quarter of its slider. Several slots may target the same
 * parameter; their offsets add. The base value (the slider, presets, saves)
 * is never touched: modulated values go to `registry.overrides`.
 */

export interface ModSlot {
  /** Parameter key, or '' for an empty slot. */
  target: string;
  source: AudioSignal;
  /** -1..1, fraction of the parameter's range. */
  amount: number;
}

export const MOD_SLOT_COUNT = 6;

export const newSlots = (): ModSlot[] =>
  Array.from({ length: MOD_SLOT_COUNT }, () => ({ target: '', source: 'bass' as AudioSignal, amount: 0.25 }));

/** Parameters that can be modulated: continuous, GPU-side, no respawn. */
export function modulatable(registry: ParamRegistry): ParamDef[] {
  return registry.defs.filter((d) => d.kind === 'float' && !d.cpu && !d.respawn);
}

/** Copies (possibly stale or partial) saved slots into `slots`, in place. */
export function loadSlots(slots: ModSlot[], raw: unknown, registry: ParamRegistry): void {
  const list = Array.isArray(raw) ? raw : [];
  const valid = new Set(modulatable(registry).map((d) => d.key));
  slots.forEach((slot, i) => {
    const r = (list[i] ?? {}) as Partial<ModSlot>;
    slot.target = typeof r.target === 'string' && valid.has(r.target) ? r.target : '';
    slot.source = AUDIO_SIGNALS.includes(r.source as AudioSignal) ? (r.source as AudioSignal) : 'bass';
    slot.amount = typeof r.amount === 'number' && Number.isFinite(r.amount) ? Math.max(-1, Math.min(1, r.amount)) : 0.25;
  });
}

/** Recomputes `registry.overrides` from the slots and the current audio features. */
export function applyModulation(registry: ParamRegistry, slots: ModSlot[], features: AudioFeatures): void {
  registry.overrides.clear();
  const offsets = new Map<string, number>();
  for (const s of slots) {
    if (!s.target || s.amount === 0) continue;
    const def = registry.def(s.target);
    if (!def) continue;
    const base = registry.values[s.target] as number;
    const range = def.min !== undefined && def.max !== undefined ? def.max - def.min : Math.max(Math.abs(base), 1);
    offsets.set(s.target, (offsets.get(s.target) ?? 0) + s.amount * range * features[s.source]);
  }
  for (const [key, offset] of offsets) {
    const def = registry.def(key)!;
    let v = (registry.values[key] as number) + offset;
    if (def.min !== undefined) v = Math.max(def.min, v);
    if (def.max !== undefined) v = Math.min(def.max, v);
    registry.overrides.set(key, v);
  }
}
