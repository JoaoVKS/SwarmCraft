import { Pane } from 'tweakpane';
import { AUDIO_SIGNALS, type AudioFeatures } from '../audio/analyzer';
import type { ModSlot } from '../audio/modulation';
import { FOLDERS } from '../params/defs';
import { LIGHT_RIGS } from '../params/lightRigs';
import { PARAM_HINTS } from '../params/hints';
import type { ParamDef, ParamRegistry } from '../params/registry';

export interface PanelHooks {
  onParamChange(def: ParamDef): void;
  onPreset(name: string): void;
  onRespawn(): void;
  onResetDefaults(): void;
  onExport(): void;
  onImport(): void;
  onBenchmark(): void;
  onRender(): void;
  onCancelRender(): void;
  /** Sets "Audio start" to the current playback position of the audio file. */
  onMarkAudioStart(): void;
  onToggleNodes(): void;
  /** A lighting setup was picked (see params/lightRigs.ts). */
  onLightRig(name: string): void;
  /** Opens a Radiance .hdr file as the environment. */
  onLoadHdri(): void;
  /** Opens an image as the matcap. */
  onLoadMatcap(): void;
  /** Current environment, shown read-only and polled. */
  envState: { status: string };
  /** `frameGuide.show` was toggled in the panel. */
  onFrameGuide(): void;
  /** Render frame guide state (not a preset parameter: presets leave it alone). */
  frameGuide: { show: boolean };
  /** Opens a 3D file for the mesh spawn shapes. */
  onLoadMesh(): void;
  onClearMesh(): void;
  /** Loaded mesh description, shown read-only and polled. */
  meshState: { status: string; clip: string; animated: boolean };
}

/** Audio controls that are not plain parameters: sources, meters, modulation slots. */
export interface AudioPanel {
  /** `status` is shown read-only and polled. */
  state: { status: string };
  features: AudioFeatures;
  slots: ModSlot[];
  /** Menu label -> parameter key for modulation targets. */
  targets: Record<string, string>;
  onMicrophone(): void;
  onSystemAudio(): void;
  onFile(): void;
  onStop(): void;
  onSlotChange(): void;
}

export interface Panel {
  refresh(): void;
  /** Shows `name` in the Preset selector ('' = "—", edited since the last preset). */
  setPreset(name: string): void;
  /** Marks the sliders of parameters the node graph currently drives. */
  setDriven(keys: ReadonlySet<string>): void;
}

/** Sets a blade's tooltip (native title) and returns it. */
function tip<T extends { element: HTMLElement }>(api: T, text: string): T {
  api.element.title = text;
  return api;
}

const SIGNAL_HINTS: Record<string, string> = {
  level: 'Overall loudness, 0..1 (auto-gained to the recent peak).',
  bass: 'Low frequencies, 30–150 Hz (kick, bass).',
  mid: 'Middle frequencies, 150 Hz–2 kHz (voice, most instruments).',
  treble: 'High frequencies, 2–12 kHz (hi-hats, air).',
  beat: 'Jumps to 1 on each detected beat, then decays.',
};

/** Builds the Tweakpane UI straight from the parameter definitions. */
export function createPanel(
  container: HTMLElement,
  registry: ParamRegistry,
  presets: string[],
  hooks: PanelHooks,
  audio?: AudioPanel,
): Panel {
  const pane = new Pane({ container, title: 'SwarmCraft' });

  const top = pane.addFolder({ title: 'Session' });
  // Shows the preset last loaded, or "—" once anything was edited (or at
  // startup: the saved session is not necessarily a built-in look). Going back
  // to "—" is what lets the same preset be picked again to reapply it.
  const presetState = { preset: '' };
  let syncingPreset = false;
  const presetApi = top
    .addBinding(presetState, 'preset', {
      label: 'Preset',
      options: { '—': '', ...Object.fromEntries(presets.map((p) => [p, p])) },
    })
    .on('change', (ev) => {
      if (!syncingPreset && ev.value) hooks.onPreset(ev.value);
    });
  const setPreset = (name: string) => {
    if (presetState.preset === name) return;
    presetState.preset = name;
    syncingPreset = true;
    presetApi.refresh();
    syncingPreset = false;
  };
  tip(presetApi, 'Built-in looks. Loading one replaces the slider values and camera; the node graph is kept.');
  tip(top.addButton({ title: 'Node editor' }).on('click', () => hooks.onToggleNodes()), 'Open the node editor: drive parameters with nodes (LFOs, audio, math…). The sliders keep working.');
  tip(top.addButton({ title: 'Respawn particles' }).on('click', () => hooks.onRespawn()), 'Send every particle back to its spawn position.');
  tip(top.addButton({ title: 'Reset to defaults' }).on('click', () => hooks.onResetDefaults()), 'Set every parameter back to its default (the node graph is kept).');
  tip(top.addButton({ title: 'Export preset JSON' }).on('click', () => hooks.onExport()), 'Download the current parameters, modulation slots and node graph as a JSON file.');
  tip(top.addButton({ title: 'Import preset JSON' }).on('click', () => hooks.onImport()), 'Load a preset JSON exported earlier.');
  tip(top.addButton({ title: 'Run benchmark' }).on('click', () => hooks.onBenchmark()), 'Measure GPU time from 0.5M to 30M particles in the current render mode (takes ~30 s).');

  /** True while pane.refresh() pushes values in (not a user edit). */
  let refreshing = false;
  const folders = new Map<string, ReturnType<typeof pane.addFolder>>();
  const bindings = new Map<string, { label: string | null | undefined; hidden: boolean }>();
  /** Extra blades (buttons, readouts) that follow a parameter's visibility. */
  const companions = new Map<string, { hidden: boolean }[]>();
  const follow = (key: string, blade: { hidden: boolean }) => {
    companions.set(key, [...(companions.get(key) ?? []), blade]);
    return blade;
  };
  for (const def of registry.defs) {
    let folder = folders.get(def.folder);
    if (!folder) {
      const open: string[] = [FOLDERS.SIM, FOLDERS.FORCES, FOLDERS.LOOK, FOLDERS.LIT, FOLDERS.LIGHTS, FOLDERS.ENV, FOLDERS.SHADOWS, FOLDERS.GI, FOLDERS.GLOW];
      folder = pane.addFolder({ title: def.folder, expanded: open.includes(def.folder) });
      folders.set(def.folder, folder);
    }
    const opts: Record<string, unknown> = { label: def.label };
    if (def.kind === 'float' || def.kind === 'int') {
      opts.min = def.min;
      opts.max = def.max;
      opts.step = def.kind === 'int' ? 1 : def.step;
    } else if (def.kind === 'enum') {
      opts.options = def.options;
    } else if (def.kind === 'color') {
      opts.color = { type: 'float' };
    }
    const binding = folder.addBinding(registry.values, def.key, opts).on('change', () => {
      // Slider edits (not refreshes after a preset load) make the look "custom".
      if (!refreshing) setPreset('');
      hooks.onParamChange(def);
      syncVisibility();
    });
    bindings.set(def.key, binding);
    const hint = PARAM_HINTS[def.key];
    if (hint) binding.element.title = hint;
    else if (import.meta.env.DEV) console.warn(`[swarmcraft] no hint for param "${def.key}"`);
  }

  const simFolder = folders.get(FOLDERS.SIM);
  if (simFolder) {
    const clipAt = simFolder.children.findIndex((c) => 'key' in c && c.key === 'meshAnimate');
    if (clipAt >= 0) {
      follow('meshAnimate', tip(
        simFolder.addBinding(hooks.meshState, 'clip', { label: 'Clip', readonly: true, interval: 200, index: clipAt }),
        'Animation clip being played: number / count, name, and the current time in it.',
      ));
    }
    let at = simFolder.children.findIndex((c) => 'key' in c && c.key === 'meshUpAxis');
    at = at >= 0 ? at : simFolder.children.length;
    follow('meshUpAxis', tip(
      simFolder.addBinding(hooks.meshState, 'status', { label: 'Mesh', readonly: true, interval: 500, index: at }),
      'The loaded 3D file used by the "Mesh surface" / "Mesh vertices" spawn shapes. You can also drop a file onto the window.',
    ));
    tip(
      simFolder.addButton({ title: 'Load mesh…', index: at + 1 }).on('click', () => hooks.onLoadMesh()),
      'Open a 3D file (FBX, OBJ, glTF/GLB, STL, PLY, DAE, 3MF) or drop one onto the window. Particles spawn on its surface and the rest spring holds them in its shape.',
    );
    follow('meshUpAxis', tip(
      simFolder.addButton({ title: 'Clear mesh', index: at + 2 }).on('click', () => hooks.onClearMesh()),
      'Forget the loaded file (mesh shapes fall back to a sphere).',
    ));
  }

  const lightsFolder = folders.get(FOLDERS.LIGHTS);
  if (lightsFolder) {
    // A one-shot picker: applying a rig sets plain parameters, then it goes back to "—".
    const rig = { name: '' };
    const rigApi = lightsFolder.addBinding(rig, 'name', {
      label: 'Rig',
      index: 0,
      options: { '—': '', ...Object.fromEntries(Object.keys(LIGHT_RIGS).map((n) => [n, n])) },
    });
    rigApi.on('change', (ev) => {
      if (!ev.value) return;
      hooks.onLightRig(ev.value);
      rig.name = '';
      queueMicrotask(() => rigApi.refresh());
    });
    tip(rigApi, 'Lighting setups: sets the key, fill and back lights, the ambient and the shadows. Everything else (colors, swarm, ground) is kept. Tweak the sliders afterwards.');
  }

  const envFolder = folders.get(FOLDERS.ENV);
  if (envFolder) {
    tip(
      envFolder.addBinding(hooks.envState, 'status', { label: 'Current', readonly: true, interval: 500, index: 1 }),
      'The environment in use.',
    );
    tip(
      envFolder.addButton({ title: 'Load HDRI…', index: 2 }).on('click', () => hooks.onLoadHdri()),
      'Open a Radiance .hdr environment (or drop one onto the window). Free ones: polyhaven.com (1K–4K is plenty).',
    );
  }
  const litFolder = folders.get(FOLDERS.LIT);
  if (litFolder) {
    const at = litFolder.children.findIndex((c) => 'key' in c && c.key === 'matcap');
    follow('matcap', tip(
      litFolder.addButton({ title: 'Load matcap…', index: at >= 0 ? at + 1 : undefined }).on('click', () => hooks.onLoadMatcap()),
      'Open a matcap image (a square picture of a shaded sphere; PNG / JPG) or drop one onto the window.',
    ));
  }

  const renderFolder = folders.get(FOLDERS.RENDER);
  if (renderFolder) {
    tip(
      renderFolder.addBinding(hooks.frameGuide, 'show', { label: 'Show render frame', index: 0 }).on('change', () => hooks.onFrameGuide()),
      'Outline the output frame in the viewport (the view zooms out a little so the whole frame fits). Frame the shot with the camera, then render.',
    );
    tip(renderFolder.addButton({ title: 'Choose folder & render' }).on('click', () => hooks.onRender()), 'Pick an output folder and render the image sequence with the settings above.');
    tip(renderFolder.addButton({ title: 'Cancel render' }).on('click', () => hooks.onCancelRender()), 'Stop the render after the current frame.');
    const startIndex = renderFolder.children.findIndex((c) => 'key' in c && c.key === 'outAudioStart');
    follow('outAudioStart', tip(
      renderFolder
        .addButton({ title: 'Audio start = playback position', index: startIndex >= 0 ? startIndex + 1 : undefined })
        .on('click', () => hooks.onMarkAudioStart()),
      'Set Audio start to where the audio file is playing right now. Turn sync off first so the whole file plays.',
    ));
  }

  const audioFolder = folders.get(FOLDERS.AUDIO);
  if (audioFolder && audio) {
    // Sources and status above the analysis parameters.
    let i = 0;
    tip(audioFolder.addBinding(audio.state, 'status', { label: 'Input', readonly: true, interval: 250, index: i++ }), 'Current audio source.');
    tip(audioFolder.addButton({ title: 'Microphone', index: i++ }).on('click', () => audio.onMicrophone()), 'Listen to the microphone (the browser asks for permission).');
    tip(audioFolder.addButton({ title: 'System / tab audio', index: i++ }).on('click', () => audio.onSystemAudio()), 'Capture system or tab audio: in the share picker, tick "Share system audio" or "Share tab audio".');
    tip(audioFolder.addButton({ title: 'Audio file…', index: i++ }).on('click', () => audio.onFile()), 'Play an audio file in a loop and analyse it. Needed for audio-synced renders.');
    tip(audioFolder.addButton({ title: 'Stop audio', index: i++ }).on('click', () => audio.onStop()), 'Stop the audio input; all signals fall to 0.');
    for (const sig of AUDIO_SIGNALS) {
      const meter = audioFolder.addBinding(audio.features, sig, {
        readonly: true,
        view: 'graph',
        min: 0,
        max: 1,
        interval: 33,
        index: i++,
      });
      tip(meter, SIGNAL_HINTS[sig] ?? '');
    }

    const mod = audioFolder.addFolder({ title: 'Modulation', expanded: true });
    mod.element.title = 'Simple audio → parameter routing. For more control use the node editor.';
    const targetOptions = { '—': '', ...audio.targets };
    const sourceOptions = Object.fromEntries(AUDIO_SIGNALS.map((s) => [s, s]));
    audio.slots.forEach((slot, n) => {
      if (n > 0) mod.addBlade({ view: 'separator' });
      tip(
        mod.addBinding(slot, 'target', { label: `${n + 1} target`, options: targetOptions }).on('change', audio.onSlotChange),
        'Parameter this slot modulates (— = slot off).',
      );
      tip(
        mod.addBinding(slot, 'source', { label: 'source', options: sourceOptions }).on('change', audio.onSlotChange),
        'Audio signal that drives the parameter.',
      );
      tip(
        mod.addBinding(slot, 'amount', { label: 'amount', min: -1, max: 1, step: 0.01 }).on('change', audio.onSlotChange),
        'How far a full signal moves the parameter, as a fraction of its slider range. Negative pushes the other way.',
      );
    });
  }

  // Controls that do nothing with the current settings are hidden (base
  // values, not node-driven ones, so rows don't flicker while modulated).
  const v = registry.values;
  const isMesh = () => v.spawnShape === 5 || v.spawnShape === 6;
  const isAnimated = () => isMesh() && hooks.meshState.animated;
  const caching = () => !!v.cacheExport;
  const shadowsOn = () => !!v.shadows;
  const groundOn = () => v.groundMode !== 0;
  const shownWhen: Record<string, () => boolean> = {
    shells: () => v.spawnShape === 1,
    meshUpAxis: isMesh,
    meshAnimate: isAnimated,
    meshClip: isAnimated,
    meshAnimSpeed: isAnimated,
    meshAnimOffset: isAnimated,
    meshInPlace: isAnimated,
    roughness: () => v.shadingModel === 1,
    metallic: () => v.shadingModel === 1,
    shininess: () => v.shadingModel === 0,
    matcap: () => v.shadingModel === 2,
    matcapTint: () => v.shadingModel === 2,
    envIntensity: () => v.envMode !== 0,
    envRotation: () => v.envMode !== 0,
    envBackground: () => v.envMode !== 0,
    envBlur: () => v.envMode !== 0 && !!v.envBackground,
    taaFeedback: () => v.antialias === 2 || v.antialias === 3,
    fxaaSubpixel: () => v.antialias === 1 || v.antialias === 3,
    sssColor: () => Number(v.sss) > 0,
    sssDepth: () => Number(v.sss) > 0,
    sssForward: () => Number(v.sss) > 0,
    shadowStrength: shadowsOn,
    shadowSoftness: shadowsOn,
    shadowBias: shadowsOn,
    shadowArea: () => shadowsOn() || !!v.gi || !!v.fog,
    shadowRes: shadowsOn,
    emissionMask: () => Number(v.emission) > 0,
    emissionThreshold: () => Number(v.emission) > 0 && v.emissionMask !== 0,
    giIntensity: () => !!v.gi,
    giOcclusion: () => !!v.gi,
    giReflections: () => !!v.gi && v.shadingModel === 1,
    giDensity: () => !!v.gi || !!v.fog,
    giRes: () => !!v.gi || !!v.fog,
    fogDensity: () => !!v.fog,
    fogColor: () => !!v.fog,
    fogAnisotropy: () => !!v.fog,
    fogSize: () => !!v.fog,
    fogGlow: () => !!v.fog,
    groundHeight: groundOn,
    groundColor: () => v.groundMode === 2,
    groundShadow: () => v.groundMode === 1,
    groundFade: groundOn,
    focusDistance: () => !v.autoFocus,
    outAudioStart: () => !!v.outAudioSync,
    cacheFormat: caching,
    cacheStride: caching,
    cacheColor: caching,
    cacheVelocity: caching,
    cacheAgeLayer: caching,
  };
  function syncVisibility() {
    const lit = registry.num('renderMode') === 0;
    const glowFolder = folders.get(FOLDERS.GLOW);
    for (const f of [FOLDERS.LIT, FOLDERS.LIGHTS, FOLDERS.ENV, FOLDERS.SHADOWS, FOLDERS.GI]) {
      const folder = folders.get(f);
      if (folder) folder.hidden = !lit;
    }
    if (glowFolder) glowFolder.hidden = lit;
    for (const [key, shown] of Object.entries(shownWhen)) {
      const hidden = !shown();
      const b = bindings.get(key);
      if (b && b.hidden !== hidden) b.hidden = hidden;
      for (const c of companions.get(key) ?? []) if (c.hidden !== hidden) c.hidden = hidden;
    }
  }
  syncVisibility();

  let driven = new Set<string>();
  return {
    refresh() {
      refreshing = true;
      try {
        pane.refresh();
      } finally {
        refreshing = false;
      }
      syncVisibility();
    },
    setPreset,
    setDriven(keys) {
      if (keys.size === driven.size && [...keys].every((k) => driven.has(k))) return;
      for (const k of new Set([...driven, ...keys])) {
        const b = bindings.get(k);
        const label = registry.def(k)?.label;
        // Like a driven property in Blender: the slider keeps the base value.
        if (b) b.label = keys.has(k) ? `◆ ${label}` : label;
      }
      driven = new Set(keys);
    },
  };
}
