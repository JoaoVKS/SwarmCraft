import './style.css';
import { AudioInput, FileAnalyzer, type AnalysisSettings, type AudioFeatures } from './audio/analyzer';
import { applyModulation, loadSlots, modulatable, newSlots } from './audio/modulation';
import { OrbitCamera } from './camera';
import { initGpu } from './gpu/device';
import { Engine } from './gpu/engine';
import { MESH_ACCEPT, MESH_EXTENSIONS, clearMeshFile, loadMesh, loadMeshFile, loadStoredFile, saveMeshFile, saveStoredFile, type MeshAnimation } from './mesh/loader';
import { buildEnvMaps, builtinMatcap, decodeMatcap, parseHdr, skyEnvironment, studioEnvironment, type EnvMaps } from './gpu/environment';
import { NodeEditor } from './nodes/editor';
import { NodeGraph } from './nodes/graph';
import { OUTPUT_SIZES, PARAM_DEFS } from './params/defs';
import { PRESETS } from './params/presets';
import { LIGHT_RIGS } from './params/lightRigs';
import { ParamRegistry } from './params/registry';
import { renderSequence, renderSettings } from './render/offline';
import { devServerSink, directorySink, type OutputSink } from './render/sink';
import { shaderSources } from './shaders/index';
import { ParamHistory } from './ui/history';
import { createPanel, type AudioPanel, type PanelHooks } from './ui/panel';
import { installShortcuts } from './ui/shortcuts';

const STORAGE_KEY = 'swarmcraft.params.v1';
/** Key used before the rename; read once so saved settings carry over. */
const LEGACY_STORAGE_KEY = 'particles.params.v1';
const MODS_KEY = 'swarmcraft.modulation.v1';
const NODES_KEY = 'swarmcraft.nodes.v1';
const FRAME_GUIDE_KEY = 'swarmcraft.frameGuide.v1';
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'webm'];
const SILENT: AudioFeatures = { level: 0, bass: 0, mid: 0, treble: 0, beat: 0 };

const canvas = document.getElementById('view') as HTMLCanvasElement;
const statsEl = document.getElementById('stats')!;
// Click the stats box to fold it to a small tab (and back); remembered.
const STATS_KEY = 'swarmcraft.stats.collapsed';
statsEl.classList.toggle('collapsed', localStorage.getItem(STATS_KEY) === '1');
statsEl.title = 'Click to hide / show the stats';
statsEl.addEventListener('click', () => {
  const collapsed = statsEl.classList.toggle('collapsed');
  localStorage.setItem(STATS_KEY, collapsed ? '1' : '0');
});
const errorsEl = document.getElementById('errors')!;
const panelEl = document.getElementById('panel')!;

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

  // ── Render frame guide ──
  // The live view widens its field of view so the whole output frame fits,
  // and the frame's outline is drawn over it; outside is dimmed.
  const frameGuide = { show: localStorage.getItem(FRAME_GUIDE_KEY) === '1' };
  const frameEl = document.createElement('div');
  frameEl.id = 'frame-guide';
  frameEl.hidden = true;
  const frameLabel = document.createElement('span');
  frameEl.append(frameLabel);
  canvas.after(frameEl);
  let frameLayout = '';
  /** Lays out the frame guide over the canvas and returns the camera's viewScale. */
  function layoutFrameGuide(): number {
    const r = canvas.getBoundingClientRect();
    const [label, ow, oh] = OUTPUT_SIZES[registry.num('outSize')] ?? OUTPUT_SIZES[1];
    // The frame stays centred on the canvas (the render's optical axis), so
    // a tall slider panel on the right narrows the space it may use.
    let availW = r.width;
    const p = panelEl.getBoundingClientRect();
    if (p.width > 0 && p.height > r.height * 0.4 && p.left < r.right) {
      const cx = r.left + r.width / 2;
      availW = 2 * Math.max(60, Math.min(cx - r.left, p.left - 12 - cx));
    }
    const margin = 0.92;
    const fh = Math.max(1, Math.min(margin * r.height, (margin * availW * oh) / ow));
    const fw = (fh * ow) / oh;
    const text = `${label} · ${registry.num('outFps')} fps`;
    const layout = `${r.left + (r.width - fw) / 2}|${r.top + (r.height - fh) / 2}|${fw}|${fh}|${text}`;
    if (layout !== frameLayout) {
      frameLayout = layout;
      Object.assign(frameEl.style, {
        left: `${r.left + (r.width - fw) / 2}px`,
        top: `${r.top + (r.height - fh) / 2}px`,
        width: `${fw}px`,
        height: `${fh}px`,
      });
      frameLabel.textContent = text;
    }
    frameEl.hidden = false;
    return r.height / fh;
  }
  const setFrameGuide = (show: boolean) => {
    frameGuide.show = show;
    localStorage.setItem(FRAME_GUIDE_KEY, show ? '1' : '0');
    if (!show) frameEl.hidden = true;
  };

  // ── Loaded 3D mesh (spawn shapes "Mesh surface" / "Mesh vertices") ──
  const NO_MESH = 'none';
  const meshState = { status: NO_MESH, clip: '', animated: false };
  /** Animation of the loaded file, if it has clips. */
  let meshAnim: MeshAnimation | null = null;
  /** Live animation clock (seconds, follows Time scale and Paused). */
  let meshClock = 0;
  let lastPose = '';
  /**
   * Poses the animated mesh at `clock` seconds of playback (plus the offset)
   * and uploads it. Skipped when nothing changed (held pose, paused).
   */
  function poseMesh(clock: number) {
    const shape = registry.values.spawnShape;
    if (!meshAnim || (shape !== 5 && shape !== 6)) return;
    const clips = meshAnim.clips;
    const ci = Math.max(0, Math.min(clips.length - 1, Math.round(registry.num('meshClip'))));
    const { name, duration } = clips[ci];
    const t = registry.num('meshAnimOffset') + (registry.bool('meshAnimate') ? clock * registry.num('meshAnimSpeed') : 0);
    const wrapped = ((t % duration) + duration) % duration;
    const inPlace = registry.bool('meshInPlace');
    const zUp = registry.num('meshUpAxis') > 0;
    const key = `${ci}|${wrapped}|${inPlace}|${zUp}`;
    if (key !== lastPose) {
      lastPose = key;
      engine.poseMesh(meshAnim.pose(ci, wrapped, inPlace, zUp));
    }
    meshState.clip = `${ci + 1}/${clips.length} ${name} · ${wrapped.toFixed(2)} / ${duration.toFixed(2)} s`;
  }
  /** Bumped per load / clear, so a slow parse never replaces a newer mesh. */
  let meshToken = 0;
  /**
   * Parses and uploads a 3D file. `select` switches the spawn shape to the
   * mesh (not done when restoring the last file on startup).
   */
  async function useMesh(name: string, data: ArrayBuffer, select: boolean) {
    if (select && renderBusy('Loading a mesh')) return;
    const token = ++meshToken;
    meshState.status = `loading ${name}…`;
    try {
      const mesh = await loadMesh(name, data);
      if (token !== meshToken) return;
      engine.setMesh(mesh);
      meshAnim = mesh.anim ?? null;
      lastPose = '';
      meshState.animated = Boolean(meshAnim);
      meshState.clip = '';
      const clipsText = meshAnim ? ` · ${meshAnim.clips.length} clip${meshAnim.clips.length > 1 ? 's' : ''}` : '';
      meshState.status = `${name} · ${mesh.triangleCount.toLocaleString()} tris · ${mesh.vertexCount.toLocaleString()} verts${clipsText}`;
      panel.refresh(); // animation controls show only for animated files
      if (select) {
        // Surface for meshes, vertices for point clouds (switchable afterwards).
        applyValues({ spawnShape: mesh.triangleCount > 0 ? 5 : 6 }, false);
        engine.respawn();
        showError(null);
        await saveMeshFile(name, data).catch((e) => console.warn('[swarmcraft] could not store mesh', e));
      }
    } catch (e) {
      if (token !== meshToken) return;
      meshState.status = 'none (failed to load)';
      showError(`Mesh ${name}: ${e instanceof Error ? e.message : e}`);
      console.error(e);
    }
  }
  function pickMesh() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = MESH_ACCEPT;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (file) await useMesh(file.name, await file.arrayBuffer(), true);
    };
    input.click();
  }
  function clearMesh() {
    if (renderBusy('Clearing the mesh')) return;
    meshToken++;
    engine.setMesh(null);
    meshAnim = null;
    meshState.animated = false;
    meshState.clip = '';
    meshState.status = NO_MESH;
    panel.refresh();
    void clearMeshFile();
  }
  loadMeshFile()
    .then((f) => f && useMesh(f.name, f.data, false))
    .catch(() => {});

  // ── Environment (HDRI) and matcap images ──
  // Built-in maps are made on first use; the loaded HDRI / matcap image are kept
  // in IndexedDB like the mesh. tick() applies envMode / matcap changes however
  // they happen (slider, preset, node graph, script).
  const envState = { status: 'off' };
  const builtinEnv = new Map<number, EnvMaps>();
  let loadedEnv: { name: string; maps: EnvMaps } | null = null;
  let loadedMatcap: { name: string; data: Uint8Array; size: number } | null = null;
  let appliedEnv = -1;
  let appliedMatcap = -1;
  function applyEnvironment() {
    const mode = registry.num('envMode');
    appliedEnv = mode;
    if (mode === 3 && loadedEnv) {
      engine.setEnvironment(loadedEnv.maps);
      envState.status = loadedEnv.name;
      return;
    }
    if (mode === 0) {
      engine.setEnvironment(null);
      envState.status = 'off';
      return;
    }
    // Sky, or Studio (also the stand-in while no HDRI is loaded).
    const kind = mode === 2 ? 2 : 1;
    let maps = builtinEnv.get(kind);
    if (!maps) {
      maps = buildEnvMaps(kind === 2 ? skyEnvironment() : studioEnvironment());
      builtinEnv.set(kind, maps);
    }
    engine.setEnvironment(maps);
    envState.status = mode === 3 ? 'no HDRI loaded (showing Studio)' : kind === 2 ? 'Sky (built-in)' : 'Studio (built-in)';
  }
  function applyMatcap() {
    const kind = registry.num('matcap');
    appliedMatcap = kind;
    if (kind === 4 && loadedMatcap) {
      engine.setMatcap(loadedMatcap.data, loadedMatcap.size);
      return;
    }
    const size = 256;
    engine.setMatcap(builtinMatcap(kind === 4 ? 0 : kind, size), size);
  }
  async function useHdri(name: string, data: ArrayBuffer, select: boolean) {
    if (select && renderBusy('Loading an HDRI')) return;
    envState.status = `loading ${name}…`;
    try {
      loadedEnv = { name, maps: buildEnvMaps(parseHdr(data)) };
      if (select) {
        applyValues({ envMode: 3 }, false);
        showError(null);
        await saveStoredFile('hdri', name, data).catch((e) => console.warn('[swarmcraft] could not store HDRI', e));
      }
      applyEnvironment();
    } catch (e) {
      envState.status = 'failed to load';
      showError(`HDRI ${name}: ${e instanceof Error ? e.message : e}`);
    }
  }
  async function useMatcapImage(name: string, data: ArrayBuffer, select: boolean) {
    if (select && renderBusy('Loading a matcap')) return;
    try {
      loadedMatcap = { name, ...(await decodeMatcap(data)) };
      if (select) {
        applyValues({ matcap: 4, shadingModel: 2 }, false);
        showError(null);
        await saveStoredFile('matcap', name, data).catch((e) => console.warn('[swarmcraft] could not store matcap', e));
      }
      applyMatcap();
    } catch (e) {
      showError(`Matcap ${name}: ${e instanceof Error ? e.message : e}`);
    }
  }
  const pickFile = (accept: string, use: (name: string, data: ArrayBuffer) => Promise<void>) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (file) await use(file.name, await file.arrayBuffer());
    };
    input.click();
  };
  const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
  loadStoredFile('hdri')
    .then((f) => f && useHdri(f.name, f.data, false))
    .catch(() => {});
  loadStoredFile('matcap')
    .then((f) => f && useMatcapImage(f.name, f.data, false))
    .catch(() => {});

  // ── Audio input + modulation slots ──
  const audio = new AudioInput();
  const audioState = { status: audio.status };
  const slots = newSlots();
  const analysisSettings = (): AnalysisSettings => ({
    gain: registry.num('audioGain'),
    attack: registry.num('audioAttack'),
    release: registry.num('audioRelease'),
    beatSensitivity: registry.num('beatSensitivity'),
    beatDecay: registry.num('beatDecay'),
  });
  try {
    loadSlots(slots, JSON.parse(localStorage.getItem(MODS_KEY) ?? '[]'), registry);
  } catch {
    /* ignore corrupt storage */
  }

  // ── Node graph: optional, drives parameters on top of the sliders ──
  const graph = new NodeGraph(registry);
  try {
    graph.load(JSON.parse(localStorage.getItem(NODES_KEY) ?? 'null'));
  } catch {
    /* ignore corrupt storage */
  }
  /** Live clock for the graph's Time / LFO nodes (seconds since load). */
  let graphTime = 0;

  let saveTimer = 0;
  const saveNow = () => {
    clearTimeout(saveTimer);
    saveTimer = 0;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(registry.snapshot()));
      localStorage.setItem(MODS_KEY, JSON.stringify(slots));
      localStorage.setItem(NODES_KEY, JSON.stringify(graph.toJSON()));
    } catch (e) {
      console.warn('[swarmcraft] could not save the session', e);
    }
  };
  /** Set once the undo history exists (edits during startup are not undo steps). */
  let onEdit = () => {};
  const scheduleSave = () => {
    onEdit();
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveNow, 300);
  };
  // An edit made just before closing the tab is not lost to the debounce.
  window.addEventListener('pagehide', () => {
    if (saveTimer) saveNow();
  });

  // ── Offline render state (declared early: the guards below use it) ──
  let rendering = false;
  let renderText = '';
  /** True (and explains why) when `what` would disturb a running render. */
  const renderBusy = (what: string) => {
    if (!rendering) return false;
    showError(`${what}: wait for the render to finish, or cancel it.`);
    return true;
  };

  /**
   * Applies parameter values; `modulation` / `nodes` entries (exported presets)
   * replace the slots / the node graph.
   */
  const applyValues = (values: Record<string, unknown>, fromDefaults: boolean) => {
    if ('modulation' in values) loadSlots(slots, values.modulation, registry);
    if ('nodes' in values) {
      graph.load(values.nodes);
      editor.rebuild();
    }
    const changed = fromDefaults ? [...registry.resetToDefaults(), ...registry.apply(values)] : registry.apply(values);
    if (changed.some((k) => registry.def(k)?.respawn)) engine.respawn();
    panel.refresh();
    // Anything applied outside a preset load is an edit (loadPreset sets the name after).
    if (changed.length) panel.setPreset('');
    scheduleSave();
  };

  // ── Benchmark ──
  let benchText = '';
  let benchRunning = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function runBenchmark() {
    if (benchRunning || renderBusy('Benchmark')) return;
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
  const renderControl = { cancelled: false };
  async function startRender(sink?: OutputSink) {
    if (rendering) return;
    if (benchRunning) {
      showError('Render: wait for the benchmark to finish.');
      return;
    }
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

    // Audio sync: modulation follows the loaded file from "Audio start", analysed
    // at each simulation step's exact time. Otherwise (live audio is not
    // reproducible) audio slots are off and the graph's Audio node is silent.
    // The node graph runs on the render clock (0 = first frame).
    let analyze = (_time: number, _dt: number): AudioFeatures | null => null;
    let audioJob: Pick<Parameters<typeof renderSequence>[4], 'audio'> = {};
    if (registry.bool('outAudioSync')) {
      const file = audio.file;
      if (!file) {
        showError('Sync to audio file: load a file first (Audio → Audio file…).');
        return;
      }
      const start = registry.num('outAudioStart');
      if (start >= file.buffer.duration) {
        showError(`Audio start (${start.toFixed(2)} s) is past the end of ${file.name} (${file.buffer.duration.toFixed(2)} s).`);
        return;
      }
      const analyzer = new FileAnalyzer(file.buffer);
      audioJob = { audio: { name: file.name, buffer: file.buffer, start } };
      analyze = (time, dt) => analyzer.at(start + time, dt, analysisSettings());
    }
    const beforeStep = (time: number, dt: number) => {
      registry.overrides.clear();
      registry.colorOverrides.clear();
      const features = analyze(time, dt);
      if (features) applyModulation(registry, slots, features);
      graph.evaluate({ time, dt, audio: features ?? SILENT });
      // The mesh animation runs on the render clock: frame 0 = Animation offset.
      poseMesh(time * registry.num('timeScale'));
    };
    rendering = true;
    camera.enabled = false;
    camera.viewScale = 1; // the output uses the camera's real field of view
    showError(null);
    registry.overrides.clear();
    registry.colorOverrides.clear();
    graph.reset();
    renderControl.cancelled = false;
    const s = renderSettings(registry);
    renderText = `Render: starting ${s.label} @ ${s.fps} fps…`;
    try {
      await renderSequence(engine, camera, registry, canvas, {
        ...audioJob,
        beforeStep,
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
      camera.enabled = true;
      registry.overrides.clear();
      registry.colorOverrides.clear();
      graph.reset();
    }
  }

  /** Applies a built-in preset on top of the defaults, including its camera framing. */
  function loadPreset(name: string) {
    const preset = PRESETS[name];
    if (!preset) return; // never fall through to a silent "reset to defaults"
    if (renderBusy('Loading a preset')) {
      panel.setPreset('');
      return;
    }
    const { camera: view, ...values } = preset;
    // Presets without a `modulation` entry keep the current slots. The mesh up
    // axis belongs to the loaded file, not to a look, so it is kept too.
    const keep = ['meshUpAxis', 'meshClip', 'meshInPlace'].map((k) => [k, registry.values[k]]);
    applyValues({ ...Object.fromEntries(keep), ...values }, true);
    panel.setPreset(name);
    camera.reset(view);
    engine.respawn();
  }

  const panelHooks: PanelHooks = {
    onParamChange(def) {
      if (def.respawn) engine.respawn();
      scheduleSave();
    },
    onPreset: (name) => loadPreset(name),
    onRespawn() {
      if (!renderBusy('Respawn')) engine.respawn();
    },
    onResetDefaults() {
      if (renderBusy('Reset')) return;
      applyValues({}, true);
      engine.respawn();
    },
    onExport() {
      const preset = { ...registry.snapshot(), modulation: slots, nodes: graph.toJSON() };
      const blob = new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `swarmcraft-preset-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      a.click();
      // Revoking right away can cancel the download in some browsers.
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    },
    onImport() {
      if (renderBusy('Import')) return;
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/json,.json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const data: unknown = JSON.parse(await file.text());
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error(`${file.name} is not a SwarmCraft preset (expected a JSON object).`);
          }
          if (renderBusy('Import')) return;
          applyValues(data as Record<string, unknown>, true);
          engine.respawn();
          showError(null);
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
    onMarkAudioStart() {
      const pos = audio.filePosition;
      if (pos === null) {
        showError('Play an audio file first (Audio → Audio file…), then mark the start while it plays.');
        return;
      }
      applyValues({ outAudioStart: Math.round(pos * 100) / 100 }, false);
    },
    onToggleNodes: () => editor.toggle(),
    onFrameGuide: () => setFrameGuide(frameGuide.show),
    onLoadHdri: () => pickFile('.hdr,.pic', (n, d) => useHdri(n, d, true)),
    onLoadMatcap: () => pickFile('image/*', (n, d) => useMatcapImage(n, d, true)),
    envState,
    onLightRig(name) {
      const rig = LIGHT_RIGS[name];
      if (rig && !renderBusy('Changing the lights')) applyValues(rig, false);
    },
    frameGuide,
    onLoadMesh: pickMesh,
    onClearMesh: clearMesh,
    meshState,
  };
  const audioPanel: AudioPanel = {
    state: audioState,
    features: audio.features,
    slots,
    targets: Object.fromEntries(modulatable(registry).map((d) => [`${d.folder} · ${d.label}`, d.key])),
    onMicrophone: () => void startAudio(() => audio.useMicrophone()),
    onSystemAudio: () => void startAudio(() => audio.useSystemAudio()),
    onFile() {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'audio/*';
      input.onchange = () => {
        const file = input.files?.[0];
        if (file) void startAudio(() => audio.useFile(file));
      };
      input.click();
    },
    onStop() {
      audio.stop();
      audioState.status = audio.status;
    },
    onSlotChange: () => scheduleSave(),
  };
  const panel = createPanel(document.getElementById('panel')!, registry, Object.keys(PRESETS), panelHooks, audioPanel);

  // Undo covers the slider parameters (not the node graph or modulation slots).
  const history = new ParamHistory(
    () => registry.snapshot(),
    (state) => applyValues(state, false),
  );
  onEdit = () => history.touch();
  let flashTimer = 0;
  /** Brief centred message (undo feedback, how to get the UI back). */
  const flash = (text: string) => {
    let el = document.getElementById('flash');
    if (!el) {
      el = document.createElement('div');
      el.id = 'flash';
      document.body.append(el);
    }
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => el!.classList.remove('show'), 1200);
  };
  installShortcuts({
    respawn: panelHooks.onRespawn,
    undo() {
      if (renderBusy('Undo')) return;
      flash(history.undo() ? 'Undo' : 'Nothing to undo');
    },
    toggleUi() {
      const hidden = document.body.classList.toggle('ui-hidden');
      if (hidden) flash('UI hidden — press H to show it');
    },
    fullscreen() {
      if (document.fullscreenElement) void document.exitFullscreen();
      else void document.documentElement.requestFullscreen().catch(() => showError('Fullscreen was refused by the browser.'));
    },
    collapseAll: () => panel.collapseAll(),
  });

  // The node editor reaches the same actions as the panel (nodes-only mode hides the panel).
  const editorActions: Record<string, () => void> = {
    'audio:mic': audioPanel.onMicrophone,
    'audio:system': audioPanel.onSystemAudio,
    'audio:file': audioPanel.onFile,
    'audio:stop': audioPanel.onStop,
    'render:start': panelHooks.onRender,
    'render:cancel': panelHooks.onCancelRender,
    'render:markAudio': panelHooks.onMarkAudioStart,
    'render:frame': () => {
      setFrameGuide(!frameGuide.show);
      panel.refresh();
    },
    respawn: panelHooks.onRespawn,
    reset: panelHooks.onResetDefaults,
    export: panelHooks.onExport,
    import: panelHooks.onImport,
    benchmark: panelHooks.onBenchmark,
    'mesh:load': pickMesh,
    'mesh:clear': clearMesh,
  };
  const editor = new NodeEditor(document.body, graph, registry, {
    onParamEdit(key) {
      if (registry.def(key)?.respawn) engine.respawn();
      panel.refresh();
      panel.setPreset('');
      scheduleSave();
    },
    onChange: () => scheduleSave(),
    action(name) {
      if (name.startsWith('preset:')) loadPreset(name.slice(7));
      else editorActions[name]?.();
    },
    status: (name) => (name === 'audio' ? audio.status : name === 'mesh' ? `Mesh: ${meshState.status}` : renderText || 'Ready'),
    presets: Object.keys(PRESETS),
  });

  // Drop a 3D file (mesh spawn) or an audio file (audio input) onto the window.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if ((MESH_EXTENSIONS as readonly string[]).includes(ext)) await useMesh(file.name, await file.arrayBuffer(), true);
    else if (ext === 'hdr' || ext === 'pic') await useHdri(file.name, await file.arrayBuffer(), true);
    else if (IMAGE_EXTENSIONS.includes(ext)) await useMatcapImage(file.name, await file.arrayBuffer(), true);
    // Some systems report no MIME type for e.g. .flac / .opus: fall back to the extension.
    else if (file.type.startsWith('audio/') || AUDIO_EXTENSIONS.includes(ext)) await startAudio(() => audio.useFile(file));
    else showError(`Can't use ${file.name}: drop a 3D file (${MESH_EXTENSIONS.join(', ')}), an audio file, an .hdr environment or a matcap image.`);
  });

  async function startAudio(start: () => Promise<void>) {
    try {
      await start();
      showError(null);
    } catch (e) {
      // Dismissing a permission or share picker is not an error worth showing.
      if (!(e instanceof DOMException && e.name === 'NotAllowedError')) {
        showError(`Audio: ${e instanceof Error ? e.message : e}`);
      }
    }
    audioState.status = audio.status;
  }

  // Dev-only handle for poking at state from the console, e.g.
  //   __swarmcraft.set({ curlStrength: 0.5 })
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__swarmcraft = {
      registry,
      engine,
      camera,
      set: (values: Record<string, unknown>) => applyValues(values, false),
      preset: (name: string) => loadPreset(name),
      audio,
      slots,
      graph,
      editor,
      /** Load a mesh from a URL (dev testing). */
      mesh: async (url: string) => useMesh(url.split('/').pop()!, await (await fetch(url)).arrayBuffer(), true),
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
    const rawDt = (now - last) / 1000;
    // The simulation step is capped (a hitch must not explode the forces);
    // the fps readout uses the real interval so slow frames show as slow.
    const dt = Math.min(rawDt, 1 / 20);
    last = now;
    const t0 = performance.now();

    if (rendering) {
      // The offline loop owns the GPU and canvas; just keep the overlay fresh.
      statsEl.textContent = `${formatCount(engine.count)} particles · ${engine.width}×${engine.height}\n${renderText}`;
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

    // With audio sync on, file playback loops the section the render will use.
    audio.setSection(
      registry.bool('outAudioSync') ? { start: registry.num('outAudioStart'), duration: registry.num('outSeconds') } : null,
    );
    // Overrides are rebuilt every frame: audio slots first, then the node graph.
    registry.overrides.clear();
    registry.colorOverrides.clear();
    const features = audio.active ? audio.update(dt, analysisSettings()) : SILENT;
    if (audio.active) applyModulation(registry, slots, features);
    graphTime += dt;
    graph.evaluate({ time: graphTime, dt, audio: features });
    panel.setDriven(graph.driven);
    editor.tick(now);
    audioState.status = audio.status;

    if (!registry.bool('paused')) meshClock += dt * registry.num('timeScale');
    poseMesh(meshClock);
    if (registry.num('envMode') !== appliedEnv) applyEnvironment();
    if (registry.num('matcap') !== appliedMatcap) applyMatcap();
    camera.viewScale = frameGuide.show ? layoutFrameGuide() : 1;
    camera.update(dt, registry.num('autoRotate'));
    engine.frame(camera.matrices(w / h), dt);

    frames++;
    cpuMs += (performance.now() - t0 - cpuMs) * 0.1;
    if (rawDt > 0) fps += (1 / rawDt - fps) * 0.05;

    if (now - statsTimer > 250) {
      statsTimer = now;
      const t = engine.timings;
      const gpuLine = gpu.hasTimestamps
        ? `gpu    ${t.total.toFixed(2)} ms  (sim ${t.sim.toFixed(2)} · render ${t.render.toFixed(2)})`
        : 'gpu    n/a (timestamp-query unsupported)';
      statsEl.textContent = [
        `${formatCount(engine.count)} particles · ${engine.width}×${engine.height}`,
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

/** Particle count for the stats box: 1.25M, or 2.0k when small. */
function formatCount(n: number): string {
  return n >= 1e5 ? `${(n / 1e6).toFixed(2)}M` : `${(n / 1e3).toFixed(1)}k`;
}
