import './style.css';
import { OrbitCamera } from './camera';
import { initGpu } from './gpu/device';
import { Engine } from './gpu/engine';
import { PARAM_DEFS } from './params/defs';
import { PRESETS } from './params/presets';
import { ParamRegistry } from './params/registry';
import { renderSequence, renderSettings } from './render/offline';
import { devServerSink, directorySink, type OutputSink } from './render/sink';
import { shaderSources } from './shaders/index';
import { createPanel } from './ui/panel';

const STORAGE_KEY = 'swarmcraft.params.v1';
/** Key used before the rename; read once so saved settings carry over. */
const LEGACY_STORAGE_KEY = 'particles.params.v1';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const statsEl = document.getElementById('stats')!;
const errorsEl = document.getElementById('errors')!;

function showError(text: string | null) {
  errorsEl.hidden = !text;
  errorsEl.textContent = text ?? '';
}

async function boot() {
  const gpu = await initGpu(canvas);
  gpu.device.lost.then((info) => showError(`GPU device lost: ${info.message}`));
  gpu.device.addEventListener('uncapturederror', (e) => {
    const msg = (e as GPUUncapturedErrorEvent).error.message;
    console.error(msg);
    showError(msg);
  });

  const registry = new ParamRegistry(PARAM_DEFS);
  try {
    const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY);
    if (saved) registry.apply(JSON.parse(saved));
  } catch {
    /* ignore corrupt storage */
  }

  const engine = new Engine(gpu, registry);
  showError(await engine.buildPipelines(shaderSources));
  if (!engine.ready) return;

  // Live shader editing: saving a .wgsl file swaps pipelines, state survives.
  if (import.meta.hot) {
    import.meta.hot.accept('./shaders/index', async (mod) => {
      if (!mod) return;
      const err = await engine.buildPipelines(mod.shaderSources as typeof shaderSources);
      showError(err);
      if (!err) console.info('[swarmcraft] shaders reloaded');
    });
  }

  const camera = new OrbitCamera(canvas);

  let saveTimer = 0;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => localStorage.setItem(STORAGE_KEY, JSON.stringify(registry.snapshot())), 300);
  };

  const applyValues = (values: Record<string, unknown>, fromDefaults: boolean) => {
    const changed = fromDefaults ? [...registry.resetToDefaults(), ...registry.apply(values)] : registry.apply(values);
    if (changed.some((k) => registry.def(k)?.respawn)) engine.respawn();
    panel.refresh();
    scheduleSave();
  };

  // ── Benchmark ──
  let benchText = '';
  let benchRunning = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function runBenchmark() {
    if (benchRunning) return;
    benchRunning = true;
    const savedCount = registry.values.count;
    const sizes = [0.5, 1, 2, 5, 10, 20, 30].filter((m) => m * 1e6 <= engine.maxParticles);
    const mode = registry.num('renderMode') === 0 ? 'Lit' : 'Glow';
    const rows: string[] = [];
    for (const m of sizes) {
      registry.values.count = m;
      panel.refresh();
      benchText = `Benchmark (${mode}): ${m}M warming up…`;
      await sleep(1500);
      const samples: number[] = [];
      const t0 = performance.now();
      const f0 = frames;
      benchText = `Benchmark (${mode}): ${m}M measuring…`;
      while (performance.now() - t0 < 2500) {
        await sleep(50);
        if (engine.lastGpuTotal > 0) samples.push(engine.lastGpuTotal);
      }
      const fps = ((frames - f0) * 1000) / (performance.now() - t0);
      const gpuMs = samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : NaN;
      rows.push(`${String(m).padStart(4)}M  gpu ${gpuMs.toFixed(2).padStart(6)} ms  ${fps.toFixed(0).padStart(4)} fps`);
      console.info(`[bench] ${mode} ${m}M  gpu=${gpuMs.toFixed(2)}ms  fps=${fps.toFixed(1)}`);
    }
    registry.values.count = savedCount;
    panel.refresh();
    benchText = `Benchmark (${mode}, ${engine.width}×${engine.height}):\n${rows.join('\n')}`;
    benchRunning = false;
  }

  // ── Offline render ──
  let rendering = false;
  let renderText = '';
  const renderControl = { cancelled: false };
  async function startRender(sink?: OutputSink) {
    if (rendering) return;
    if (!sink) {
      if (window.showDirectoryPicker) {
        try {
          sink = directorySink(await window.showDirectoryPicker({ mode: 'readwrite' }));
        } catch {
          return; // picker dismissed
        }
      } else if (import.meta.env.DEV) {
        // No folder picker (e.g. the Claude app's browser pane): write via the dev server.
        sink = devServerSink(`render-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
      } else {
        showError('Folder output needs the File System Access API (Chrome or Edge).');
        return;
      }
    }
    const out = sink;
    rendering = true;
    renderControl.cancelled = false;
    const s = renderSettings(registry);
    renderText = `Render: starting ${s.label} @ ${s.fps} fps…`;
    try {
      await renderSequence(engine, camera, registry, canvas, {
        sink: out,
        control: renderControl,
        onProgress(p) {
          const eta = ((p.frames - p.frame) * p.msPerFrame) / 1000;
          renderText =
            p.phase === 'pre-roll'
              ? `Render: pre-roll ${p.frame}/${s.prerollFrames}`
              : p.phase === 'rendering'
                ? `Render: frame ${p.frame}/${p.frames} · ${(p.msPerFrame / 1000).toFixed(2)} s/frame · ETA ${eta.toFixed(0)} s`
                : `Render ${p.phase}: ${p.frame} frames · ${(p.msPerFrame / 1000).toFixed(2)} s/frame → ${out.name}`;
        },
      });
    } catch (e) {
      renderText = `Render failed: ${e instanceof Error ? e.message : e}`;
      console.error(e);
    } finally {
      rendering = false;
    }
  }

  /** Applies a built-in preset on top of the defaults, including its camera framing. */
  function loadPreset(name: string) {
    const { camera: view, ...values } = PRESETS[name] ?? {};
    applyValues(values, true);
    camera.reset(view);
    engine.respawn();
  }

  const panel = createPanel(document.getElementById('panel')!, registry, Object.keys(PRESETS), {
    onParamChange(def) {
      if (def.respawn) engine.respawn();
      scheduleSave();
    },
    onPreset: (name) => loadPreset(name),
    onRespawn: () => engine.respawn(),
    onResetDefaults() {
      applyValues({}, true);
      engine.respawn();
    },
    onExport() {
      const blob = new Blob([JSON.stringify(registry.snapshot(), null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `swarmcraft-preset-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    },
    onImport() {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/json,.json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          applyValues(JSON.parse(await file.text()), true);
          engine.respawn();
        } catch (e) {
          showError(`Could not read preset: ${e instanceof Error ? e.message : e}`);
        }
      };
      input.click();
    },
    onBenchmark: () => void runBenchmark(),
    onRender: () => void startRender(),
    onCancelRender: () => {
      renderControl.cancelled = true;
    },
  });

  // Dev-only handle for poking at state from the console, e.g.
  //   __swarmcraft.set({ curlStrength: 0.5 })
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__swarmcraft = {
      registry,
      engine,
      camera,
      set: (values: Record<string, unknown>) => applyValues(values, false),
      preset: (name: string) => loadPreset(name),
      /** Render into the browser's private storage (no folder picker), for testing. */
      renderToOpfs: async (folder = 'render-test') => {
        const root = await navigator.storage.getDirectory();
        await startRender(directorySink(await root.getDirectoryHandle(folder, { create: true })));
        return renderText;
      },
      /** Render into <project>/exports/<folder> through the dev server. */
      renderToDev: async (folder = 'render-test') => {
        await startRender(devServerSink(folder));
        return renderText;
      },
    };
  }

  // ── Main loop ──
  let last = performance.now();
  let frames = 0;
  let fps = 0;
  let cpuMs = 0;
  let statsTimer = 0;

  function tick(now: number) {
    const dt = Math.min((now - last) / 1000, 1 / 20);
    last = now;
    const t0 = performance.now();

    if (rendering) {
      // The offline loop owns the GPU and canvas; just keep the overlay fresh.
      statsEl.textContent = `${(engine.count / 1e6).toFixed(2)}M particles · ${engine.width}×${engine.height}\n${renderText}`;
      requestAnimationFrame(tick);
      return;
    }

    const scale = registry.num('renderScale');
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr * scale));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    engine.setSize(w, h);
    engine.setCount(registry.num('count') * 1e6);

    camera.update(dt, registry.num('autoRotate'));
    engine.frame(camera.matrices(w / h), dt);

    frames++;
    cpuMs += (performance.now() - t0 - cpuMs) * 0.1;
    if (dt > 0) fps += (1 / dt - fps) * 0.05;

    if (now - statsTimer > 250) {
      statsTimer = now;
      const t = engine.timings;
      const gpuLine = gpu.hasTimestamps
        ? `gpu    ${t.total.toFixed(2)} ms  (sim ${t.sim.toFixed(2)} · render ${t.render.toFixed(2)})`
        : 'gpu    n/a (timestamp-query unsupported)';
      statsEl.textContent = [
        `${(engine.count / 1e6).toFixed(2)}M particles · ${engine.width}×${engine.height}`,
        `fps    ${fps.toFixed(0)}   cpu ${cpuMs.toFixed(2)} ms`,
        gpuLine,
        `adapter ${gpu.adapterLabel}`,
        `max    ${(engine.maxParticles / 1e6).toFixed(0)}M particles`,
        benchText,
        renderText,
      ]
        .filter(Boolean)
        .join('\n');
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

boot().catch((e) => {
  console.error(e);
  showError(e instanceof Error ? e.message : String(e));
});
