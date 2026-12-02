import { Pane } from 'tweakpane';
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
}

export interface Panel {
  refresh(): void;
}

/** Builds the Tweakpane UI straight from the parameter definitions. */
export function createPanel(container: HTMLElement, registry: ParamRegistry, presets: string[], hooks: PanelHooks): Panel {
  const pane = new Pane({ container, title: 'Particles' });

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
