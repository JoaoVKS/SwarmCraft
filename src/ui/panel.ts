import type { BindingApi } from '@tweakpane/core';
import { Pane, type FolderApi } from 'tweakpane';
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
  /** Closes every open folder. */
  collapseAll(): void;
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

/**
 * Tabs of the panel and the parameter folders each one holds. Inside a tab
 * only one folder is open at a time (accordion), so the panel stays short.
 */
const TABS: { title: string; folders: string[] }[] = [
  { title: 'Scene', folders: [FOLDERS.SIM, FOLDERS.FORCES, FOLDERS.INTERACT, FOLDERS.FIRE, FOLDERS.STRUCT] },
  { title: 'Look', folders: [FOLDERS.LOOK, FOLDERS.LIT, FOLDERS.LIQUID, FOLDERS.GLOW, FOLDERS.BLOOM, FOLDERS.DOF, FOLDERS.TRAILS] },
  { title: 'Light', folders: [FOLDERS.LIGHTS, FOLDERS.ENV, FOLDERS.SHADOWS, FOLDERS.GI] },
  { title: 'Audio', folders: [FOLDERS.AUDIO] },
  { title: 'Render', folders: [FOLDERS.RENDER] },
];
/** Remembers the selected tab and each tab's open folder across reloads. */
const UI_STATE_KEY = 'swarmcraft.panel.v1';

/** Builds the Tweakpane UI straight from the parameter definitions. */
export function createPanel(
  container: HTMLElement,
  registry: ParamRegistry,
  presets: string[],
  hooks: PanelHooks,
  audio?: AudioPanel,
): Panel {
  const pane = new Pane({ container, title: 'SwarmCraft' });
  // Folding the whole pane (its title bar): on phones the panel then docks to
  // the bottom edge and the viewport takes the screen (style.css).
  const syncPaneFold = () => document.body.classList.toggle('panel-collapsed', !pane.expanded);
  pane.on('fold', (ev) => {
    if (ev.target === pane) syncPaneFold();
  });
  const uiState: { tab: number; open: Record<string, string> } = (() => {
    try {
      return { tab: 0, open: {}, ...JSON.parse(localStorage.getItem(UI_STATE_KEY) ?? '{}') };
    } catch {
      return { tab: 0, open: {} };
    }
  })();
  const saveUiState = () => localStorage.setItem(UI_STATE_KEY, JSON.stringify(uiState));

  // Shows the preset last loaded, or "—" once anything was edited (or at
  // startup: the saved session is not necessarily a built-in look). Going back
  // to "—" is what lets the same preset be picked again to reapply it.
  const presetState = { preset: '' };
  let syncingPreset = false;
  const presetApi = pane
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

  // Session actions: one compact row of small buttons under the preset.
  const toolbar = document.createElement('div');
  toolbar.className = 'sc-toolbar';
  const action = (label: string, hint: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = hint;
    b.addEventListener('click', run);
    toolbar.append(b);
  };
  action('Nodes', 'Open the node editor: drive parameters with nodes (LFOs, audio, math…). The sliders keep working.', () => hooks.onToggleNodes());
  action('Respawn', 'Send every particle back to its spawn position.', () => hooks.onRespawn());
  action('Reset', 'Set every parameter back to its default (the node graph is kept).', () => hooks.onResetDefaults());
  action('Export', 'Download the current parameters, modulation slots and node graph as a preset JSON file.', () => hooks.onExport());
  action('Import', 'Load a preset JSON exported earlier.', () => hooks.onImport());
  action('Bench', 'Run benchmark: measure GPU time from 0.5M to 30M particles in the current render mode (takes ~30 s).', () => hooks.onBenchmark());

  const tabApi = pane.addTab({ pages: TABS.map((t) => ({ title: t.title })) });
  // After the tab exists: Tweakpane places blades itself, so anchor on the tab.
  tabApi.element.before(toolbar);
  const tabIndex = Math.min(Math.max(0, Math.floor(uiState.tab) || 0), TABS.length - 1);
  tabApi.pages[tabIndex].selected = true;
  tabApi.on('select', (ev) => {
    uiState.tab = ev.index;
    saveUiState();
  });
  const pageOf = (folderName: string) => {
    const i = TABS.findIndex((t) => t.folders.includes(folderName));
    return i >= 0 ? i : 0;
  };
  /** Folders of each tab, for the accordion. */
  const pageFolders = TABS.map(() => [] as FolderApi[]);

  /** True while pane.refresh() pushes values in (not a user edit). */
  let refreshing = false;
  const folders = new Map<string, FolderApi>();
  const bindings = new Map<string, BindingApi>();
  /** Extra blades (buttons, readouts) that follow a parameter's visibility. */
  const companions = new Map<string, { hidden: boolean }[]>();
  const follow = (key: string, blade: { hidden: boolean }) => {
    companions.set(key, [...(companions.get(key) ?? []), blade]);
    return blade;
  };
  for (const def of registry.defs) {
    let folder = folders.get(def.folder);
    if (!folder) {
      const page = pageOf(def.folder);
      const tab = TABS[page];
      // Open: the folder remembered for this tab, else the tab's first one.
      const open = uiState.open[tab.title] ?? tab.folders[0];
      const created = tabApi.pages[page].addFolder({ title: def.folder, expanded: def.folder === open });
      folder = created;
      folders.set(def.folder, created);
      pageFolders[page].push(created);
      created.on('fold', (ev) => {
        // Only this folder (fold events bubble up from nested folders).
        if (!ev.expanded || ev.target !== created) return;
        // Accordion: opening a folder closes the others in its tab.
        for (const other of pageFolders[page]) if (other !== created && other.expanded) other.expanded = false;
        uiState.open[tab.title] = def.folder;
        saveUiState();
      });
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

  // Light tab in Glow mode: its folders are hidden, so say why instead of an empty page.
  const lightPage = tabApi.pages[TABS.findIndex((t) => t.title === 'Light')];
  const litNote = tip(
    lightPage.addButton({ title: 'Lighting is for Lit mode: switch to Lit', index: 0 }).on('click', () => {
      const def = registry.def('renderMode');
      if (!def) return;
      registry.values.renderMode = 0;
      setPreset('');
      hooks.onParamChange(def);
      pane.refresh();
      syncVisibility();
    }),
    'Lights, environment, shadows, GI and fog only apply to the Lit render mode. Glow mode is lit by the particles themselves.',
  );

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
    shadowArea: () => shadowsOn() || !!v.gi || !!v.fog || Number(v.smokeVolume) > 0,
    shadowRes: shadowsOn,
    emissionMask: () => Number(v.emission) > 0,
    emissionThreshold: () => Number(v.emission) > 0 && v.emissionMask !== 0,
    giIntensity: () => !!v.gi,
    giOcclusion: () => !!v.gi,
    giReflections: () => !!v.gi && v.shadingModel === 1,
    giDensity: () => !!v.gi || !!v.fog || Number(v.smokeVolume) > 0,
    giRes: () => !!v.gi || !!v.fog || Number(v.smokeVolume) > 0,
    fireBurnTime: () => !!v.fireColors || Number(v.fireBuoyancy) !== 0,
    smokeRise: () => Number(v.fireBuoyancy) !== 0,
    fireBrightness: () => !!v.fireColors,
    ior: () => Number(v.transmission) > 0,
    fireFlicker: () => !!v.fireColors || Number(v.fireBuoyancy) !== 0,
    fireTaper: () => Number(v.fireBuoyancy) !== 0 || !!v.fireColors,
    flameSize: () => !!v.fireColors && v.renderMode === 0,
    smokeColor: () => !!v.fireColors,
    smokeSoftness: () => Number(v.smokeVolume) > 0,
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
    interactTarget: () => Number(v.interactCohesion) > 0 || Number(v.interactSeparation) > 0,
    interactRange: () => Number(v.interactCohesion) > 0 || Number(v.interactSeparation) > 0,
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
    for (const f of [FOLDERS.LIT, FOLDERS.LIQUID, FOLDERS.LIGHTS, FOLDERS.ENV, FOLDERS.SHADOWS, FOLDERS.GI]) {
      const folder = folders.get(f);
      if (folder) folder.hidden = !lit;
    }
    if (glowFolder) glowFolder.hidden = lit;
    litNote.hidden = lit;
    for (const [key, shown] of Object.entries(shownWhen)) {
      const hidden = !shown();
      const b = bindings.get(key);
      if (b && b.hidden !== hidden) b.hidden = hidden;
      for (const c of companions.get(key) ?? []) if (c.hidden !== hidden) c.hidden = hidden;
    }
  }
  syncVisibility();
  installFineSliders(container, registry, bindings);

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
    collapseAll() {
      const close = (f: FolderApi) => {
        for (const c of f.children) if ('expanded' in c) close(c as FolderApi);
        f.expanded = false;
      };
      for (const page of tabApi.pages) for (const c of page.children) if ('expanded' in c) close(c as FolderApi);
    },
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

/** The bound value behind a binding (Tweakpane's controller; setting it emits 'change'). */
function rawValueOf(b: BindingApi): { rawValue: number } {
  return (b.controller as unknown as { value: { rawValue: number } }).value;
}

/** How much slower a slider moves while Shift is held. */
const FINE_SCALE = 0.1;

/**
 * Shift while dragging a slider = 10× finer. From the moment Shift is pressed
 * (or from the click, when Shift is already down) the slider moves relative
 * to the pointer instead of jumping to it, so switching modes never jumps the
 * value. Tweakpane's own drag is suppressed meanwhile; at release it gets a
 * synthetic mouseup over the final value so its drag state closes cleanly.
 */
function installFineSliders(root: HTMLElement, registry: ParamRegistry, bindings: Map<string, BindingApi>): void {
  let drag: {
    key: string;
    track: HTMLElement;
    anchorX: number;
    anchorValue: number;
    fine: boolean;
    /** Relative mode (ours) instead of Tweakpane's absolute drag. */
    relative: boolean;
    /** Tweakpane saw the mousedown and is tracking the drag too. */
    native: boolean;
  } | null = null;

  const valueOf = (key: string) => Number(registry.values[key]);
  const setValue = (key: string, raw: number) => {
    const def = registry.def(key);
    if (!def || (def.kind !== 'float' && def.kind !== 'int')) return;
    const step = def.kind === 'int' ? 1 : (def.step ?? 0.001);
    const v = Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, Math.round(raw / step) * step));
    if (v === valueOf(key)) return;
    // Through the binding's value: same path as a Tweakpane edit (change event, refresh).
    rawValueOf(bindings.get(key)!).rawValue = v;
  };
  const sliderAt = (target: EventTarget | null) => {
    const slider = target instanceof Element ? target.closest('.tp-sldv') : null;
    if (!slider) return null;
    for (const [key, b] of bindings) {
      if (b.element.contains(slider)) return { key, track: (slider.querySelector('.tp-sldv_t') ?? slider) as HTMLElement };
    }
    return null;
  };

  root.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 0) return;
      const hit = sliderAt(e.target);
      if (!hit) return;
      drag = { ...hit, anchorX: e.clientX, anchorValue: valueOf(hit.key), fine: e.shiftKey, relative: e.shiftKey, native: !e.shiftKey };
      if (e.shiftKey) {
        // Don't let the slider jump to the click: fine drag starts from the current value.
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true,
  );

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!drag) return;
      if (e.shiftKey !== drag.fine) {
        // Mode switch: continue from here, relative to the pointer.
        drag.fine = e.shiftKey;
        drag.relative = true;
        drag.anchorX = e.clientX;
        drag.anchorValue = valueOf(drag.key);
      }
      if (!drag.relative) return;
      e.stopImmediatePropagation();
      const def = registry.def(drag.key);
      const width = drag.track.getBoundingClientRect().width;
      if (!def || width <= 0) return;
      const range = (def.max ?? 1) - (def.min ?? 0);
      const scale = drag.fine ? FINE_SCALE : 1;
      setValue(drag.key, drag.anchorValue + ((e.clientX - drag.anchorX) / width) * range * scale);
    },
    true,
  );

  window.addEventListener(
    'mouseup',
    (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (!d.relative || !d.native) return;
      // Tweakpane would set the value under the pointer on release: hand it a
      // mouseup over the current value instead, then restore the exact value.
      e.stopImmediatePropagation();
      const value = valueOf(d.key);
      const def = registry.def(d.key);
      const r = d.track.getBoundingClientRect();
      const t = def ? (value - (def.min ?? 0)) / ((def.max ?? 1) - (def.min ?? 0)) : 0;
      document.dispatchEvent(new MouseEvent('mouseup', { clientX: r.left + t * r.width, clientY: r.top + r.height / 2, bubbles: true }));
      // Tweakpane rounded it to the pixel: put the exact value back.
      if (valueOf(d.key) !== value) rawValueOf(bindings.get(d.key)!).rawValue = value;
    },
    true,
  );
}
