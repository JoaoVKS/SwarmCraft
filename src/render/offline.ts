import type { OrbitCamera } from '../camera';
import type { CacheOptions, Engine } from '../gpu/engine';
import { OUTPUT_SIZES } from '../params/defs';
import type { ParamRegistry } from '../params/registry';
import { encodePng } from './png';
import type { OutputSink } from './sink';

/**
 * Offline (non-real-time) rendering: a deterministic, fixed-timestep frame
 * loop. Every run starts from a fresh respawn at t = 0, so the same settings
 * always produce the same frames. Outputs (each optional):
 *
 *   frame_00000.png …            tonemapped image sequence
 *   cache/particles_00000.ptc …  particle cache for Blender (see blender/)
 *   cache/cache.json             cache metadata + per-frame camera
 *   render-settings.json         every parameter, for reproducibility
 *
 * Frame N+1 is simulated and rendered on the GPU while frame N is encoded and
 * written, so slow encoding/disk work overlaps GPU work.
 */

export interface RenderProgress {
  phase: 'pre-roll' | 'rendering' | 'done' | 'cancelled';
  frame: number;
  frames: number;
  msPerFrame: number;
}

export interface RenderJob {
  sink: OutputSink;
  onProgress(p: RenderProgress): void;
  /** Set `cancelled = true` to stop after the current frame. */
  control: { cancelled: boolean };
}

export function renderSettings(reg: ParamRegistry) {
  const [label, width, height] = OUTPUT_SIZES[reg.num('outSize')] ?? OUTPUT_SIZES[1];
  const fps = reg.num('outFps');
  return {
    label,
    width,
    height,
    fps,
    frames: Math.max(1, Math.round(reg.num('outSeconds') * fps)),
    substeps: Math.max(1, Math.round(reg.num('outSubsteps'))),
    prerollFrames: Math.round(reg.num('outPreroll') * fps),
    images: reg.bool('outImages'),
    cache: reg.bool('cacheExport'),
    cacheFormat: reg.num('cacheFormat') as CacheOptions['format'],
    cacheStride: Math.max(1, Math.round(reg.num('cacheStride'))),
    cacheColor: reg.bool('cacheColor'),
    cacheVelocity: reg.bool('cacheVelocity'),
    cacheAgeLayer: reg.bool('cacheAgeLayer'),
  };
}

const pad = (n: number) => String(n).padStart(5, '0');

export async function renderSequence(
  engine: Engine,
  camera: OrbitCamera,
  registry: ParamRegistry,
  canvas: HTMLCanvasElement,
  job: RenderJob,
): Promise<void> {
  const s = renderSettings(registry);
  if (!s.images && !s.cache) throw new Error('Nothing to write: enable PNG frames and/or the Blender cache.');
  const dt = 1 / s.fps;
  const progress = (p: Omit<RenderProgress, 'frames'>) => job.onProgress({ ...p, frames: s.frames });
  const sink = job.sink;

  await sink.write(
    'render-settings.json',
    JSON.stringify(
      { render: s, camera: { yaw: camera.yaw, pitch: camera.pitch, distance: camera.distance }, params: registry.snapshot() },
      null,
      2,
    ),
  );

  // Trail length is counted in frames. The live preview runs at ~60 fps, so scale
  // it to the output fps to keep trails the same length in seconds.
  const liveTrailLength = registry.num('trailLength');
  registry.values.trailLength = Math.max(2, Math.round((liveTrailLength * s.fps) / 60));
  try {
    await renderFrames();
  } finally {
    registry.values.trailLength = liveTrailLength;
  }

  async function renderFrames() {
  canvas.width = s.width;
  canvas.height = s.height;
  engine.setSize(s.width, s.height);
  engine.setCount(registry.num('count') * 1e6);
  engine.resetTime();
  engine.respawn();

  const yaw0 = camera.yaw;
  const autoRotate = registry.num('autoRotate');
  const aspect = s.width / s.height;

  // Pre-roll: let the system settle without rendering anything.
  for (let i = 0; i < s.prerollFrames; i++) {
    if (job.control.cancelled) break;
    engine.frame(camera.matrices(aspect), dt, { substeps: s.substeps, offline: true, simOnly: true });
    if (i % 20 === 19) {
      await engine.device.queue.onSubmittedWorkDone();
      progress({ phase: 'pre-roll', frame: i + 1, msPerFrame: 0 });
    }
  }

  const cameraTrack: { eye: number[]; target: number[] }[] = [];
  let exportedCount = 0;
  let pendingWrites: Promise<unknown> | null = null;
  const t0 = performance.now();
  let f = 0;
  for (; f < s.frames; f++) {
    if (job.control.cancelled) break;
    camera.yaw = yaw0 + autoRotate * f * dt;
    const cam = camera.matrices(aspect);
    cameraTrack.push({ eye: [...cam.eye], target: [...camera.target] });

    const pixelsP = engine.frame(cam, dt, {
      substeps: s.substeps,
      offline: true,
      capture: s.images,
      simOnly: !s.images,
    });
    // Submitted before the next frame(), so it sees exactly this frame's state.
    const cacheP = s.cache
      ? engine.exportCache({
          format: s.cacheFormat,
          stride: s.cacheStride,
          color: s.cacheColor,
          velocity: s.cacheVelocity,
          ageLayer: s.cacheAgeLayer,
          frame: f,
          time: engine.simTime,
        })
      : null;
    const [pixels, cacheBytes] = await Promise.all([pixelsP, cacheP]);
    if (pendingWrites) await pendingWrites;

    const writes: Promise<unknown>[] = [];
    if (pixels) {
      writes.push(encodePng(pixels, s.width, s.height).then((png) => sink.write(`frame_${pad(f)}.png`, png)));
    }
    if (cacheBytes) {
      exportedCount = new DataView(cacheBytes.buffer).getUint32(8, true);
      writes.push(sink.write(`cache/particles_${pad(f)}.ptc`, cacheBytes));
    }
    pendingWrites = Promise.all(writes);
    progress({ phase: 'rendering', frame: f + 1, msPerFrame: (performance.now() - t0) / (f + 1) });
  }
  if (pendingWrites) await pendingWrites;
  camera.yaw = yaw0;

  if (s.cache && f > 0) {
    await sink.write(
      'cache/cache.json',
      JSON.stringify(
        {
          format: 'particles-ptc',
          version: 1,
          frames: f,
          fps: s.fps,
          width: s.width,
          height: s.height,
          count: exportedCount,
          positionFormat: ['float32', 'uint16-quantized', 'float16'][s.cacheFormat],
          attributes: { color: s.cacheColor, velocity: s.cacheVelocity, ageLayer: s.cacheAgeLayer },
          stride: s.cacheStride,
          upAxis: 'Y',
          camera: { fovYDegrees: (camera.fovY * 180) / Math.PI, frames: cameraTrack.slice(0, f) },
        },
        null,
        1,
      ),
    );
  }

  progress({
    phase: job.control.cancelled ? 'cancelled' : 'done',
    frame: f,
    msPerFrame: (performance.now() - t0) / Math.max(1, f),
  });
  }
}
