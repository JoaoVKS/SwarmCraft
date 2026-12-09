import type { OrbitCamera } from '../camera';
import type { CacheOptions, Engine } from '../gpu/engine';
import { OUTPUT_SIZES } from '../params/defs';
import type { ParamRegistry } from '../params/registry';
import { encodeWav } from '../audio/analyzer';
import { encodeExr } from './exr';
import { encodePng } from './png';
import type { OutputSink } from './sink';

/**
 * Offline (non-real-time) rendering: a deterministic, fixed-timestep frame
 * loop. Every run starts from a fresh respawn at t = 0, so the same settings
 * always produce the same frames. Outputs (each optional):
 *
 *   frame_00000.png …            tonemapped image sequence (8-bit sRGB)
 *   frame_00000.exr …            linear HDR sequence (half float, ZIP)
 *   cache/particles_00000.ptc …  particle cache for Blender (see blender/)
 *   cache/cache.json             cache metadata + per-frame camera
 *   render-settings.json         every parameter, for reproducibility
 *   audio.wav                    the audio section a synced render used
 *
 * Frame N+1 is simulated and rendered on the GPU while frame N is encoded and
 * written, so slow encoding/disk work overlaps GPU work.
 *
 * Motion blur: each frame's shutter interval (a fraction of the frame) is
 * split into N sub-frame samples; each sample advances the simulation and the
 * camera and is rendered, and the samples are averaged in linear light. The
 * rest of the frame interval is simulated without rendering.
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
  /**
   * Called before every simulation step with the step's time relative to the
   * first frame (seconds; negative during pre-roll) and its length. Audio sync
   * uses it to set modulated values for exactly that moment.
   */
  beforeStep?(time: number, dt: number): void;
  /** Audio section the render follows: written next to the frames as audio.wav. */
  audio?: { name: string; buffer: AudioBuffer; start: number };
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
    png: reg.num('outImageFormat') !== 1,
    exr: reg.num('outImageFormat') !== 0,
    motionBlur: Math.max(1, Math.round(reg.num('outMotionBlur'))),
    antialias: Math.max(1, Math.round(reg.num('outAA'))),
    shutter: Math.min(1, Math.max(0.05, reg.num('outShutter'))),
    cache: reg.bool('cacheExport'),
    cacheFormat: reg.num('cacheFormat') as CacheOptions['format'],
    cacheStride: Math.max(1, Math.round(reg.num('cacheStride'))),
    cacheColor: reg.bool('cacheColor'),
    cacheVelocity: reg.bool('cacheVelocity'),
    cacheAgeLayer: reg.bool('cacheAgeLayer'),
  };
}

const pad = (n: number) => String(n).padStart(5, '0');

/** Radical inverse of `i` in `base` (low-discrepancy sample positions in [0, 1)). */
function halton(i: number, base: number): number {
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

export async function renderSequence(
  engine: Engine,
  camera: OrbitCamera,
  registry: ParamRegistry,
  canvas: HTMLCanvasElement,
  job: RenderJob,
): Promise<void> {
  const s = renderSettings(registry);
  if (!s.images && !s.cache) throw new Error('Nothing to write: enable image frames and/or the Blender cache.');
  const dt = 1 / s.fps;
  const progress = (p: Omit<RenderProgress, 'frames'>) => job.onProgress({ ...p, frames: s.frames });
  const sink = job.sink;
  /** Time of the next simulation step, relative to frame 0 (see RenderJob.beforeStep). */
  let stepTime = 0;
  /** engine.frame() with the beforeStep hook. */
  const step: typeof engine.frame = (cam, stepDt, opts) => {
    job.beforeStep?.(stepTime, stepDt);
    return engine.frame(cam, stepDt, opts);
  };
  if (job.audio) {
    await sink.write('audio.wav', encodeWav(job.audio.buffer, job.audio.start, s.frames / s.fps));
  }

  await sink.write(
    'render-settings.json',
    JSON.stringify(
      {
        render: s,
        camera: { yaw: camera.yaw, pitch: camera.pitch, distance: camera.distance, target: [...camera.target] },
        params: registry.snapshot(),
        audio: job.audio ? { file: job.audio.name, start: job.audio.start } : undefined,
      },
      null,
      2,
    ),
  );

  // Shutter timing (see the header comment). Without motion blur a frame is
  // one sample covering the whole frame interval, exactly as before.
  const samples = s.images ? s.motionBlur : 1;
  const openDt = samples > 1 ? dt * (1 - s.shutter) : 0;
  const sampleDt = (dt - openDt) / samples;
  const openSubsteps = Math.max(1, Math.round(s.substeps * (1 - s.shutter)));
  const sampleSubsteps = samples > 1 ? Math.max(1, Math.ceil((s.substeps * s.shutter) / samples)) : s.substeps;

  // Trail length is counted in simulation calls. The live preview makes ~60 per
  // second; scale to what the render makes so trails keep their length in seconds.
  const callsPerFrame = samples + (openDt > 0 ? 1 : 0);
  const liveTrailLength = registry.num('trailLength');
  registry.values.trailLength = Math.max(2, Math.round((liveTrailLength * s.fps * callsPerFrame) / 60));
  try {
    await renderFrames();
  } finally {
    registry.values.trailLength = liveTrailLength;
    engine.releaseAccumulation();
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
    stepTime = (i - s.prerollFrames) * dt;
    step(camera.matrices(aspect), dt, { substeps: s.substeps, offline: true, simOnly: true });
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
    const camAt = (t: number, aa = -1) => {
      stepTime = t;
      camera.yaw = yaw0 + autoRotate * t;
      if (aa < 0 || s.antialias <= 1) return camera.matrices(aspect);
      // Sub-pixel offsets from the Halton (2, 3) sequence, centred on the pixel.
      const n = f * samples * s.antialias + aa + 1;
      return camera.matrices(aspect, { x: halton(n, 2) - 0.5, y: halton(n, 3) - 0.5, width: s.width, height: s.height });
    };

    let pixelsP: Promise<Uint8Array> | null = null;
    let halfP: Promise<Uint8Array> | null = null;
    if (!s.images) {
      step(camAt(f * dt), dt, { substeps: s.substeps, offline: true, simOnly: true });
    } else {
      if (openDt > 0) {
        step(camAt(f * dt - (dt - openDt)), openDt, { substeps: openSubsteps, offline: true, simOnly: true });
      }
      // Each motion-blur sample advances the simulation once; the extra
      // anti-aliasing samples re-render that same state with the camera
      // shifted by a fraction of a pixel (no simulation time passes).
      const total = samples * s.antialias;
      for (let k = 0; k < samples; k++) {
        const t = f * dt - (samples - 1 - k) * sampleDt;
        for (let a = 0; a < s.antialias; a++) {
          const index = k * s.antialias + a;
          const last = index === total - 1;
          const r = step(camAt(t, index), a === 0 ? sampleDt : 0, {
            substeps: sampleSubsteps,
            offline: true,
            accumulate: { weight: 1 / total, reset: index === 0 },
            present: last && s.png ? 'accum' : 'none',
            capture: last && s.png,
          });
          if (last) pixelsP = r;
        }
      }
      if (s.exr) halfP = engine.readHalf();
    }
    const cam = camera.matrices(aspect);
    cameraTrack.push({ eye: [...cam.eye], target: [...camera.target] });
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
    const [pixels, halves, cacheBytes] = await Promise.all([pixelsP, halfP, cacheP]);
    if (pendingWrites) await pendingWrites;

    const writes: Promise<unknown>[] = [];
    // `f` keeps counting while encoding runs: bind this frame's name now.
    const name = pad(f);
    if (pixels) {
      writes.push(encodePng(pixels, s.width, s.height).then((png) => sink.write(`frame_${name}.png`, png)));
    }
    if (halves) {
      writes.push(encodeExr(halves, s.width, s.height).then((exr) => sink.write(`frame_${name}.exr`, exr)));
    }
    if (cacheBytes) {
      exportedCount = new DataView(cacheBytes.buffer).getUint32(8, true);
      writes.push(sink.write(`cache/particles_${name}.ptc`, cacheBytes));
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
