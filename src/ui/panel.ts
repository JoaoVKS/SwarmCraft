import { Pane } from 'tweakpane';
import { AUDIO_SIGNALS, type AudioFeatures } from '../audio/analyzer';
import type { ModSlot } from '../audio/modulation';
import { FOLDERS } from '../params/defs';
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
}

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
  const presetState = { preset: presets[0] };
  top
    .addBinding(presetState, 'preset', {
      label: 'Preset',
      options: Object.fromEntries(presets.map((p) => [p, p])),
    })
    .on('change', (ev) => hooks.onPreset(ev.value));
  top.addButton({ title: 'Respawn particles' }).on('click', () => hooks.onRespawn());
  top.addButton({ title: 'Reset to defaults' }).on('click', () => hooks.onResetDefaults());
  top.addButton({ title: 'Export preset JSON' }).on('click', () => hooks.onExport());
  top.addButton({ title: 'Import preset JSON' }).on('click', () => hooks.onImport());
  top.addButton({ title: 'Run benchmark' }).on('click', () => hooks.onBenchmark());

  const folders = new Map<string, ReturnType<typeof pane.addFolder>>();
  for (const def of registry.defs) {
    let folder = folders.get(def.folder);
    if (!folder) {
      const open: string[] = [FOLDERS.SIM, FOLDERS.FORCES, FOLDERS.LOOK, FOLDERS.LIT, FOLDERS.GLOW];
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
    folder.addBinding(registry.values, def.key, opts).on('change', () => {
      hooks.onParamChange(def);
      if (def.key === 'renderMode') syncModeFolders();
    });
  }

  const renderFolder = folders.get(FOLDERS.RENDER);
  if (renderFolder) {
    renderFolder.addButton({ title: 'Choose folder & render' }).on('click', () => hooks.onRender());
    renderFolder.addButton({ title: 'Cancel render' }).on('click', () => hooks.onCancelRender());
    const startIndex = renderFolder.children.findIndex((c) => 'key' in c && c.key === 'outAudioStart');
    renderFolder
      .addButton({ title: 'Audio start = playback position', index: startIndex >= 0 ? startIndex + 1 : undefined })
      .on('click', () => hooks.onMarkAudioStart());
  }

  const audioFolder = folders.get(FOLDERS.AUDIO);
  if (audioFolder && audio) {
    // Sources and status above the analysis parameters.
    let i = 0;
    audioFolder.addBinding(audio.state, 'status', { label: 'Input', readonly: true, interval: 250, index: i++ });
    audioFolder.addButton({ title: 'Microphone', index: i++ }).on('click', () => audio.onMicrophone());
    audioFolder.addButton({ title: 'System / tab audio', index: i++ }).on('click', () => audio.onSystemAudio());
    audioFolder.addButton({ title: 'Audio file…', index: i++ }).on('click', () => audio.onFile());
    audioFolder.addButton({ title: 'Stop audio', index: i++ }).on('click', () => audio.onStop());
    for (const sig of AUDIO_SIGNALS) {
      audioFolder.addBinding(audio.features, sig, {
        readonly: true,
        view: 'graph',
        min: 0,
        max: 1,
        interval: 33,
        index: i++,
      });
    }

    const mod = audioFolder.addFolder({ title: 'Modulation', expanded: true });
    const targetOptions = { '—': '', ...audio.targets };
    const sourceOptions = Object.fromEntries(AUDIO_SIGNALS.map((s) => [s, s]));
    audio.slots.forEach((slot, n) => {
      if (n > 0) mod.addBlade({ view: 'separator' });
      mod.addBinding(slot, 'target', { label: `${n + 1} target`, options: targetOptions }).on('change', audio.onSlotChange);
      mod.addBinding(slot, 'source', { label: 'source', options: sourceOptions }).on('change', audio.onSlotChange);
      mod.addBinding(slot, 'amount', { label: 'amount', min: -1, max: 1, step: 0.01 }).on('change', audio.onSlotChange);
    });
  }

  function syncModeFolders() {
    const lit = registry.num('renderMode') === 0;
    const litFolder = folders.get(FOLDERS.LIT);
    const glowFolder = folders.get(FOLDERS.GLOW);
    if (litFolder) litFolder.hidden = !lit;
    if (glowFolder) glowFolder.hidden = lit;
  }
  syncModeFolders();

  return {
    refresh() {
      pane.refresh();
      syncModeFolders();
    },
  };
}
