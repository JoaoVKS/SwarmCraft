import type { CameraMatrices } from '../camera';
import { lookAt, multiply, type Vec3 } from '../math';
import type { EnvMaps } from './environment';
import type { ParamRegistry } from '../params/registry';
import type { ShaderSources } from '../shaders/index';
import type { GpuContext } from './device';

/**
 * Owns every GPU resource and records one frame:
 *
 *   sim pass      init (on respawn) + (interaction) density grid + N × simulate
 *                 + trail record                                     [timestamps 0,1]
 *   Lit mode:     particle discs -> key light shadow map (render, optional)
 *                 (GI / fog) particles -> voxel grid -> 3D texture + mips (compute)
 *                 particle discs (+ ground quad) -> G-buffer (render) [2,3]
 *                   … or, for small points, rasterized in compute (pointRaster.wgsl)
 *                 (fog) half-resolution fog march (compute)
 *                 screen-space shading -> hdrA (compute)             [4,5]
 *   Glow mode:    splat into u32 accumulation (compute)              [2,3]
 *                 resolve accumulation -> hdrA (compute)             [4,5]
 *     … or with depth of field: CoC-sized bokeh sprites -> hdrA (render, additive)
 *   Lit + fire    burning particles as additive flame sprites into hdrA (render)
 *   trails        ribbons, additive into hdrA (render)
 *   Lit + DoF     gather blur hdrA -> hdrB (compute)
 *   bloom         downsample / upsample chain from the current HDR (compute)
 *   present       bloom + tonemap -> LDR texture (render)            [6,7]
 *   taa           (TAA, live only) blend with reprojected history -> history (render)
 *   fxaa          FXAA / sharpen (or a plain copy) -> canvas (render)
 *
 * Offline renders can instead composite each sub-frame sample (linear,
 * exposure applied) into a float accumulation buffer, present from that
 * buffer (motion blur), and read it back as half floats (EXR).
 */

const WORKGROUP = 256;
const FRAME_BYTES = 464;
/** Largest neighbour density grid (cells per edge). */
const DENS_MAX_RES = 128;
/** Most flame sprites drawn (flameDraw.wgsl FLAME_MAX_SPRITES). */
const FLAME_MAX_SPRITES = 400_000;
/** Most particles the shadow pass and the voxel splat take; past this they use a sample. */
const SHADOW_MAX_PARTICLES = 1_000_000;
const VOXEL_MAX_PARTICLES = 1_000_000;
/** Points up to this size (px) are rasterized in compute; bigger ones as triangles. */
const COMPUTE_RASTER_MAX_PX = 3.5;
const ENV_BYTES = 160;
const BLOOM_MAX_LEVELS = 6;
const TS_COUNT = 8;
/** Tonemapped image before anti-aliasing. */
const LDR_FORMAT: GPUTextureFormat = 'rgba8unorm';

export interface FrameOptions {
  /** Overrides the live "Substeps" parameter. */
  substeps?: number;
  /** Offline rendering: ignore the Paused toggle. */
  offline?: boolean;
  /** Only advance the simulation; skip all rendering. */
  simOnly?: boolean;
  /** Read the final image back to the CPU. */
  capture?: boolean;
  /**
   * Add this frame (linear, after bloom and exposure) into the accumulation
   * buffer with `weight`; `reset` overwrites instead of adding.
   */
  accumulate?: { weight: number; reset: boolean };
  /** 'live' (default) tonemaps the current HDR image, 'accum' tonemaps the
   * accumulation buffer, 'none' skips presenting (intermediate samples). */
  present?: 'live' | 'accum' | 'none';
}

export interface GpuTimings {
  sim: number;
  render: number;
  total: number;
}

/** Options for one particle-cache frame (see export.wgsl and the Blender add-on). */
export interface CacheOptions {
  /** 0 float32, 1 16-bit quantized to the bounding box, 2 float16 */
  format: 0 | 1 | 2;
  stride: number;
  color: boolean;
  velocity: boolean;
  ageLayer: boolean;
  frame: number;
  time: number;
}

const CACHE_FLAG_COLOR = 1;
const CACHE_FLAG_VELOCITY = 2;
const CACHE_FLAG_AGE_LAYER = 4;
const CACHE_HEADER_BYTES = 64;

/** Radical inverse of `i` in `base` (TAA jitter positions in [0, 1)). */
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

interface Pipelines {
  bounds: GPUComputePipeline;
  packPos: GPUComputePipeline;
  packColor: GPUComputePipeline;
  packVel: GPUComputePipeline;
  packAge: GPUComputePipeline;
  init: GPUComputePipeline;
  /** Animated meshes: anchor particles, then follow the posed mesh. */
  bind: GPUComputePipeline;
  deform: GPUComputePipeline;
  deformSnap: GPUComputePipeline;
  simulate: GPUComputePipeline;
  lit: GPURenderPipeline;
  /** Particle discs into the key light's depth map. */
  shadow: GPURenderPipeline;
  /** Ground quad into the G-buffer. */
  ground: GPURenderPipeline;
  shade: GPUComputePipeline;
  /** Half-resolution volumetric fog (shade.wgsl fogHalf). */
  fog: GPUComputePipeline;
  splat: GPUComputePipeline;
  resolve: GPUComputePipeline;
  present: GPURenderPipeline;
  bokeh: GPURenderPipeline;
  trailRecord: GPUComputePipeline;
  trailDraw: GPURenderPipeline;
  flameDraw: GPURenderPipeline;
  litSphere: GPURenderPipeline;
  liquidH: GPUComputePipeline;
  liquidV: GPUComputePipeline;
  dof: GPUComputePipeline;
  bloomDownFirst: GPUComputePipeline;
  bloomDown: GPUComputePipeline;
  bloomUp: GPUComputePipeline;
  composite: GPUComputePipeline;
  packHalf: GPUComputePipeline;
  presentAccum: GPURenderPipeline;
  fxaa: GPURenderPipeline;
  taa: GPURenderPipeline;
  voxSplat: GPUComputePipeline;
  voxResolve: GPUComputePipeline;
  voxDown: GPUComputePipeline;
  densSplat: GPUComputePipeline;
  densResolve: GPUComputePipeline;
  pointDepth: GPUComputePipeline;
  pointColor: GPUComputePipeline;
  pointResolve: GPUComputePipeline;
}

interface AccumGroups {
  /** Index 0 reads hdrA, index 1 reads hdrB. */
  composite: [GPUBindGroup, GPUBindGroup];
  present: GPUBindGroup;
  pack?: GPUBindGroup;
}

interface BindGroups {
  sim: GPUBindGroup;
  draw: GPUBindGroup;
  splat: GPUBindGroup;
  resolve: GPUBindGroup;
  shade: GPUBindGroup;
  fog: GPUBindGroup;
  trailRW: GPUBindGroup;
  trailRO: GPUBindGroup;
  dof: GPUBindGroup;
  /** Index 0 reads hdrA, index 1 reads hdrB. */
  present: [GPUBindGroup, GPUBindGroup];
  fxaa: GPUBindGroup;
  /** FXAA reading TAA history i. */
  fxaaHist: [GPUBindGroup, GPUBindGroup];
  /** TAA writing history i (reads the other one). */
  taa: [GPUBindGroup, GPUBindGroup];
  bloomFirst: [GPUBindGroup, GPUBindGroup];
  bloomDown: GPUBindGroup[]; // level i (>= 1)
  bloomUp: GPUBindGroup[]; // level i (< levels-1)
  /** Voxel grid (null while it is not allocated). */
  voxSplat: GPUBindGroup | null;
  voxResolve: GPUBindGroup | null;
  voxDown: GPUBindGroup[]; // mip i (>= 1)
  dens: GPUBindGroup | null;
  densRead: GPUBindGroup;
  flame: GPUBindGroup;
  liquidH: GPUBindGroup; // viewDepth -> liquidTmp
  liquidV: GPUBindGroup; // liquidTmp -> viewDepth
  pointRaster: GPUBindGroup;
}

export class Engine {
  readonly device: GPUDevice;
  readonly maxParticles: number;
  count = 0;
  width = 0;
  height = 0;
  simTime = 0;
  frameIndex = 0;
  /** Smoothed GPU timings in ms (0 when timestamp queries are unavailable). */
  readonly timings: GpuTimings = { sim: 0, render: 0, total: 0 };
  /** Most recent unsmoothed GPU total, for benchmarking. */
  lastGpuTotal = 0;

  private readonly ctx: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly paramsBuf: GPUBuffer;
  private readonly paramsData: Float32Array;
  private readonly frameBuf: GPUBuffer;
  private readonly frameData = new ArrayBuffer(FRAME_BYTES);
  private readonly frameF32 = new Float32Array(this.frameData);
  private readonly frameU32 = new Uint32Array(this.frameData);

  private readonly bgl: Record<
    | 'sim' | 'draw' | 'splat' | 'resolve' | 'shade' | 'present' | 'export' | 'trailRW' | 'trailRO' | 'dof' | 'bloom'
    | 'voxSplat' | 'voxResolve' | 'voxDown' | 'pointRaster' | 'fog' | 'dens' | 'densRead' | 'flame' | 'liquid'
    | 'composite' | 'pack' | 'presentAccum' | 'mesh' | 'anim' | 'fxaa' | 'taa',
    GPUBindGroupLayout
  >;
  private readonly linearSampler: GPUSampler;
  private readonly shadowSampler: GPUSampler;
  /** Key light shadow map (depth32float, square), reallocated when "Shadow map size" changes. */
  private shadowTex?: GPUTexture;
  private shadowView?: GPUTextureView;
  private hdrB?: GPUTexture;
  /** Volumetric fog at half resolution (rgb in-scatter, a transmittance). */
  private fogTex?: GPUTexture;
  /** Liquid smoothing: depth after the horizontal blur. */
  private liquidTmp?: GPUTexture;
  private bloomDown: GPUTexture[] = [];
  private bloomUp: GPUTexture[] = [];
  private trails?: GPUBuffer;
  private trailCount = -1;
  private trailLength = -1;
  private trailHead = 0;
  private trailFill = true;
  private readonly exportParams: GPUBuffer;
  private readonly bboxBuf: GPUBuffer;
  private exportOut?: GPUBuffer;
  /** Offline compositing: linear float accumulation (vec4f per pixel), lazily allocated. */
  private acc?: GPUBuffer;
  private halfOut?: GPUBuffer;
  private readonly compositeBuf: GPUBuffer;
  private accGroups: AccumGroups | null = null;
  private pipes: Pipelines | null = null;
  private groups: BindGroups | null = null;

  private pos?: GPUBuffer;
  private vel?: GPUBuffer;
  private rest?: GPUBuffer;
  private restNrm?: GPUBuffer;
  private albedo?: GPUTexture;
  private viewDepth?: GPUTexture;
  private depth?: GPUTexture;
  private hdr?: GPUTexture;
  private ldr?: GPUTexture;
  /** TAA history ping-pong (LDR), and which one holds the latest result. */
  private taaHist: GPUTexture[] = [];
  private taaIndex = 0;
  private taaValid = false;
  /** Last frame's un-jittered view-projection (TAA reprojection). */
  private prevViewProj = new Float32Array(16);
  /** This frame's TAA jitter in pixels (0 when TAA is off). */
  private taaJitter: [number, number] = [0, 0];
  /** Environment map (mip chain), its SH / info uniform, and the matcap image. */
  private envTex: GPUTexture;
  private readonly envBuf: GPUBuffer;
  private readonly envSampler: GPUSampler;
  private matcapTex: GPUTexture;
  /** Voxel grid for GI and fog: atomic accumulation + 3D texture with mips. */
  private voxAccum?: GPUBuffer;
  private voxTex?: GPUTexture;
  private voxRes = 0;
  private voxOn = false;
  private readonly voxDummy: GPUTexture;
  /** Neighbour density grid: particle counts (atomic) and the smoothed field the sim reads. */
  private densCounts?: GPUBuffer;
  private densField?: GPUBuffer;
  private readonly densDummy: GPUBuffer;
  private densRes = 0;
  /** Min corner and edge of the density grid (world), set by ensureDensity. */
  private densBox: [number, number, number, number] = [0, 0, 0, 1];
  private readonly voxSampler: GPUSampler;
  private accum?: GPUBuffer;
  /** Attachment views, made once per resize instead of every frame. */
  private views: {
    hdr: GPUTextureView;
    albedo: GPUTextureView;
    viewDepth: GPUTextureView;
    depth: GPUTextureView;
    ldr: GPUTextureView;
  } | null = null;
  private needInit = true;

  private readonly querySet?: GPUQuerySet;
  private readonly tsResolve?: GPUBuffer;
  private readonly tsRead?: GPUBuffer;
  private tsBusy = false;

  constructor(gpu: GpuContext, private readonly registry: ParamRegistry) {
    this.device = gpu.device;
    this.ctx = gpu.context;
    this.format = gpu.format;
    this.maxParticles = gpu.maxParticles;
    const d = this.device;

    this.paramsData = new Float32Array(registry.byteSize / 4);
    this.paramsBuf = d.createBuffer({
      label: 'params',
      size: registry.byteSize,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.frameBuf = d.createBuffer({
      label: 'frame',
      size: FRAME_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const C = GPUShaderStage.COMPUTE;
    const V = GPUShaderStage.VERTEX;
    const Fr = GPUShaderStage.FRAGMENT;
    const uniform = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility,
      buffer: { type: 'uniform' },
    });
    const storage = (binding: number, visibility: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility,
      buffer: { type },
    });
    const hdrStore = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: C,
      storageTexture: { access: 'write-only', format: 'rgba16float' },
    });

    // Inputs shared by the shading pass and the half-resolution fog pass (shade.wgsl).
    const shadeInputs: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: C, texture: { sampleType: 'depth' } },
      { binding: 4, visibility: C, sampler: { type: 'comparison' } },
      { binding: 5, visibility: C, texture: { sampleType: 'float' } },
      { binding: 6, visibility: C, sampler: { type: 'filtering' } },
      uniform(7, C),
      { binding: 8, visibility: C, texture: { sampleType: 'float' } },
      { binding: 9, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 10, visibility: C, sampler: { type: 'filtering' } },
    ];

    this.bgl = {
      sim: d.createBindGroupLayout({
        label: 'sim',
        entries: [
          uniform(0, C),
          uniform(1, C),
          storage(2, C, 'storage'),
          storage(3, C, 'storage'),
          storage(4, C, 'storage'),
          storage(5, C, 'storage'),
        ],
      }),
      // Separate group so init (sim + mesh layouts) stays within 8 storage buffers.
      densRead: d.createBindGroupLayout({ label: 'densRead', entries: [storage(0, C, 'read-only-storage')] }),
      liquid: d.createBindGroupLayout({
        label: 'liquid',
        entries: [
          { binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } },
          { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
          { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } },
        ],
      }),
      flame: d.createBindGroupLayout({
        label: 'flame',
        entries: [{ binding: 0, visibility: Fr, texture: { sampleType: 'unfilterable-float' } }],
      }),
      dens: d.createBindGroupLayout({
        label: 'dens',
        entries: [storage(0, C, 'storage'), storage(1, C, 'storage')],
      }),
      mesh: d.createBindGroupLayout({
        label: 'mesh',
        entries: [
          storage(0, C, 'read-only-storage'),
          storage(1, C, 'read-only-storage'),
          storage(2, C, 'read-only-storage'),
          uniform(3, C),
          storage(4, C, 'read-only-storage'),
        ],
      }),
      anim: d.createBindGroupLayout({
        label: 'anim',
        entries: [
          storage(0, C, 'storage'),
          storage(1, C, 'read-only-storage'),
          storage(2, C, 'read-only-storage'),
          storage(3, C, 'read-only-storage'),
          uniform(4, C),
        ],
      }),
      draw: d.createBindGroupLayout({
        label: 'draw',
        entries: [
          uniform(0, C | V | Fr),
          uniform(1, C | V | Fr),
          storage(2, C | V, 'read-only-storage'),
          storage(3, C | V, 'read-only-storage'),
          storage(4, C | V, 'read-only-storage'),
        ],
      }),
      splat: d.createBindGroupLayout({ label: 'splat', entries: [storage(0, C, 'storage')] }),
      resolve: d.createBindGroupLayout({
        label: 'resolve',
        entries: [storage(0, C, 'read-only-storage'), hdrStore(1)],
      }),
      shade: d.createBindGroupLayout({
        label: 'shade',
        entries: [...shadeInputs, hdrStore(2), { binding: 12, visibility: C, texture: { sampleType: 'unfilterable-float' } }],
      }),
      fog: d.createBindGroupLayout({ label: 'fog', entries: [...shadeInputs, hdrStore(11)] }),
      voxSplat: d.createBindGroupLayout({
        label: 'voxSplat',
        entries: [
          storage(0, C, 'storage'),
          { binding: 1, visibility: C, texture: { sampleType: 'depth' } },
          uniform(2, C),
        ],
      }),
      voxResolve: d.createBindGroupLayout({
        label: 'voxResolve',
        entries: [
          storage(0, C, 'storage'),
          { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
        ],
      }),
      pointRaster: d.createBindGroupLayout({
        label: 'pointRaster',
        entries: [
          storage(0, C, 'storage'),
          { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
          { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } },
        ],
      }),
      voxDown: d.createBindGroupLayout({
        label: 'voxDown',
        entries: [
          { binding: 4, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 5, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
        ],
      }),
      present: d.createBindGroupLayout({
        label: 'present',
        entries: [
          { binding: 0, visibility: Fr, texture: { sampleType: 'unfilterable-float' } },
          { binding: 1, visibility: Fr, texture: { sampleType: 'float' } },
          { binding: 2, visibility: Fr, sampler: { type: 'filtering' } },
        ],
      }),
      trailRW: d.createBindGroupLayout({ label: 'trailRW', entries: [storage(0, C, 'storage')] }),
      trailRO: d.createBindGroupLayout({ label: 'trailRO', entries: [storage(0, V, 'read-only-storage')] }),
      dof: d.createBindGroupLayout({
        label: 'dof',
        entries: [
          { binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } },
          { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
          hdrStore(2),
        ],
      }),
      bloom: d.createBindGroupLayout({
        label: 'bloom',
        entries: [
          { binding: 0, visibility: C, texture: { sampleType: 'float' } },
          { binding: 1, visibility: C, texture: { sampleType: 'float' } },
          hdrStore(2),
          { binding: 3, visibility: C, sampler: { type: 'filtering' } },
        ],
      }),
      export: d.createBindGroupLayout({
        label: 'export',
        entries: [uniform(0, C), storage(1, C, 'storage'), storage(2, C, 'storage')],
      }),
      composite: d.createBindGroupLayout({
        label: 'composite',
        entries: [
          { binding: 0, visibility: C, texture: { sampleType: 'unfilterable-float' } },
          { binding: 1, visibility: C, texture: { sampleType: 'float' } },
          { binding: 2, visibility: C, sampler: { type: 'filtering' } },
          storage(3, C, 'storage'),
          uniform(4, C),
        ],
      }),
      pack: d.createBindGroupLayout({
        label: 'pack',
        entries: [storage(3, C, 'storage'), uniform(4, C), storage(5, C, 'storage')],
      }),
      taa: d.createBindGroupLayout({
        label: 'taa',
        entries: [
          { binding: 0, visibility: Fr, texture: { sampleType: 'float' } },
          { binding: 1, visibility: Fr, texture: { sampleType: 'float' } },
          { binding: 2, visibility: Fr, texture: { sampleType: 'unfilterable-float' } },
          { binding: 3, visibility: Fr, sampler: { type: 'filtering' } },
        ],
      }),
      fxaa: d.createBindGroupLayout({
        label: 'fxaa',
        entries: [
          { binding: 0, visibility: Fr, texture: { sampleType: 'float' } },
          { binding: 1, visibility: Fr, sampler: { type: 'filtering' } },
        ],
      }),
      presentAccum: d.createBindGroupLayout({
        label: 'presentAccum',
        entries: [storage(3, Fr, 'read-only-storage')],
      }),
    };
    this.compositeBuf = d.createBuffer({
      label: 'composite',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.shadowSampler = d.createSampler({
      compare: 'less',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    this.envSampler = d.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
    });
    this.envBuf = d.createBuffer({ label: 'env', size: ENV_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.envTex = d.createTexture({ label: 'env', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.matcapTex = d.createTexture({ label: 'matcap', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.densDummy = d.createBuffer({ label: 'densDummy', size: 16, usage: GPUBufferUsage.STORAGE });
    this.voxDummy = d.createTexture({ label: 'voxDummy', size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.voxSampler = d.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });

    this.linearSampler = d.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    this.exportParams = d.createBuffer({
      label: 'exportParams',
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.bboxBuf = d.createBuffer({
      label: 'bbox',
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });

    if (gpu.hasTimestamps) {
      this.querySet = d.createQuerySet({ type: 'timestamp', count: TS_COUNT });
      this.tsResolve = d.createBuffer({
        size: TS_COUNT * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      this.tsRead = d.createBuffer({
        size: TS_COUNT * 8,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
    }
  }

  /**
   * (Re)compiles every pipeline. On any error the previous pipelines stay
   * active and the error text is returned, so a typo while live-editing a
   * shader never kills the running simulation.
   */
  async buildPipelines(src: ShaderSources): Promise<string | null> {
    const d = this.device;
    const prelude = this.registry.wgslStruct() + src.common;
    const errors: string[] = [];

    const moduleFor = async (name: string, body: string) => {
      const code = prelude + '\n' + body;
      const module = d.createShaderModule({ label: name, code });
      const info = await module.getCompilationInfo();
      const preludeLines = prelude.split('\n').length;
      for (const m of info.messages) {
        if (m.type !== 'error') continue;
        const inBody = m.lineNum > preludeLines;
        const where = inBody ? `${name}.wgsl:${m.lineNum - preludeLines}` : `common.wgsl/params:${m.lineNum}`;
        errors.push(`${where}:${m.linePos}  ${m.message}`);
      }
      return module;
    };

    const layout = (...groups: GPUBindGroupLayout[]) => d.createPipelineLayout({ bindGroupLayouts: groups });
    const compute = async (name: string, body: string, pl: GPUPipelineLayout, entryPoint = 'main') =>
      d.createComputePipelineAsync({
        label: name,
        layout: pl,
        compute: { module: await moduleFor(name, body), entryPoint },
      });

    try {
      const b = this.bgl;
      const litModule = await moduleFor('litDraw', src.litDraw);
      const presentModule = await moduleFor('present', src.present);
      const exportModule = await moduleFor('export', src.exportCache);
      const exportLayout = layout(b.draw, b.export);
      const exportEntry = (entryPoint: string) =>
        d.createComputePipelineAsync({
          label: `export.${entryPoint}`,
          layout: exportLayout,
          compute: { module: exportModule, entryPoint },
        });
      const [bounds, packPos, packColor, packVel, packAge] = await Promise.all([
        exportEntry('bounds'),
        exportEntry('packPos'),
        exportEntry('packColor'),
        exportEntry('packVel'),
        exportEntry('packAge'),
      ]);
      const deformModule = await moduleFor('deform', src.deform);
      const deformLayout = layout(b.sim, b.anim);
      const deformEntry = (entryPoint: string) =>
        d.createComputePipelineAsync({ label: `deform.${entryPoint}`, layout: deformLayout, compute: { module: deformModule, entryPoint } });
      const [bind, deform, deformSnap] = await Promise.all([deformEntry('bind'), deformEntry('deform'), deformEntry('deformSnap')]);
      const shadeModule = await moduleFor('shade', src.shade);
      const [init, simulate, shade, fog, splat, resolve, lit, present, shadow, ground] = await Promise.all([
        compute('init', src.init, layout(b.sim, b.mesh)),
        compute('simulate', src.simulate, layout(b.sim, b.densRead)),
        d.createComputePipelineAsync({ label: 'shade', layout: layout(b.draw, b.shade), compute: { module: shadeModule, entryPoint: 'main' } }),
        d.createComputePipelineAsync({ label: 'fog', layout: layout(b.draw, b.fog), compute: { module: shadeModule, entryPoint: 'fogHalf' } }),
        compute('splat', src.splat, layout(b.draw, b.splat)),
        compute('resolve', src.resolve, layout(b.draw, b.resolve)),
        d.createRenderPipelineAsync({
          label: 'lit',
          layout: layout(b.draw),
          vertex: { module: litModule, entryPoint: 'vs' },
          fragment: {
            module: litModule,
            entryPoint: 'fs',
            targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
          },
          primitive: { topology: 'triangle-strip' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        }),
        d.createRenderPipelineAsync({
          label: 'present',
          layout: layout(b.draw, b.present),
          vertex: { module: presentModule, entryPoint: 'vs' },
          fragment: { module: presentModule, entryPoint: 'fs', targets: [{ format: LDR_FORMAT }] },
          primitive: { topology: 'triangle-list' },
        }),
        d.createRenderPipelineAsync({
          label: 'shadow',
          layout: layout(b.draw),
          vertex: { module: litModule, entryPoint: 'vsShadow' },
          fragment: { module: litModule, entryPoint: 'fsShadow', targets: [] },
          primitive: { topology: 'triangle-strip' },
          depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
        }),
        d.createRenderPipelineAsync({
          label: 'ground',
          layout: layout(b.draw),
          vertex: { module: litModule, entryPoint: 'vsGround' },
          fragment: {
            module: litModule,
            entryPoint: 'fsGround',
            targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
          },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        }),
      ]);
      const additive: GPUBlendState = {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      };
      const flameModule = await moduleFor('flameDraw', src.flameDraw);
      const flameDraw = await d.createRenderPipelineAsync({
        label: 'flameDraw',
        layout: layout(b.draw, b.flame),
        vertex: { module: flameModule, entryPoint: 'vs' },
        fragment: { module: flameModule, entryPoint: 'fs', targets: [{ format: 'rgba16float', blend: additive }] },
        primitive: { topology: 'triangle-strip' },
      });
      const [litSphere, liquidH, liquidV] = await Promise.all([
        d.createRenderPipelineAsync({
          label: 'litSphere',
          layout: layout(b.draw),
          vertex: { module: litModule, entryPoint: 'vs' },
          fragment: {
            module: litModule,
            entryPoint: 'fsSphere',
            targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
          },
          primitive: { topology: 'triangle-strip' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        }),
        compute('liquid', src.liquid, layout(b.draw, b.liquid), 'blurH'),
        compute('liquid', src.liquid, layout(b.draw, b.liquid), 'blurV'),
      ]);
      const bokehModule = await moduleFor('bokeh', src.bokeh);
      const trailDrawModule = await moduleFor('trailDraw', src.trailDraw);
      const bloomModule = await moduleFor('bloom', src.bloom);
      const compositeModule = await moduleFor('composite', src.composite);
      const bloomLayout = layout(b.draw, b.bloom);
      const bloomEntry = (entryPoint: string) =>
        d.createComputePipelineAsync({
          label: `bloom.${entryPoint}`,
          layout: bloomLayout,
          compute: { module: bloomModule, entryPoint },
        });
      const [bokeh, trailDraw, trailRecord, dof, bloomDownFirst, bloomDown, bloomUp] = await Promise.all([
        d.createRenderPipelineAsync({
          label: 'bokeh',
          layout: layout(b.draw),
          vertex: { module: bokehModule, entryPoint: 'vs' },
          fragment: { module: bokehModule, entryPoint: 'fs', targets: [{ format: 'rgba16float', blend: additive }] },
          primitive: { topology: 'triangle-list' },
        }),
        d.createRenderPipelineAsync({
          label: 'trailDraw',
          layout: layout(b.draw, b.trailRO),
          vertex: { module: trailDrawModule, entryPoint: 'vs' },
          fragment: { module: trailDrawModule, entryPoint: 'fs', targets: [{ format: 'rgba16float', blend: additive }] },
          primitive: { topology: 'triangle-list' },
        }),
        compute('trailRecord', src.trailRecord, layout(b.draw, b.trailRW)),
        compute('dof', src.dof, layout(b.draw, b.dof)),
        bloomEntry('downFirst'),
        bloomEntry('downRest'),
        bloomEntry('up'),
      ]);
      const [composite, packHalf, presentAccum] = await Promise.all([
        d.createComputePipelineAsync({
          label: 'composite',
          layout: layout(b.draw, b.composite),
          compute: { module: compositeModule, entryPoint: 'composite' },
        }),
        d.createComputePipelineAsync({
          label: 'packHalf',
          layout: layout(b.draw, b.pack),
          compute: { module: compositeModule, entryPoint: 'packHalf' },
        }),
        d.createRenderPipelineAsync({
          label: 'presentAccum',
          layout: layout(b.draw, b.presentAccum),
          vertex: { module: presentModule, entryPoint: 'vs' },
          fragment: { module: presentModule, entryPoint: 'fsAccum', targets: [{ format: LDR_FORMAT }] },
          primitive: { topology: 'triangle-list' },
        }),
      ]);
      const taaModule = await moduleFor('taa', src.taa);
      const taa = await d.createRenderPipelineAsync({
        label: 'taa',
        layout: layout(b.draw, b.taa),
        vertex: { module: taaModule, entryPoint: 'vs' },
        fragment: { module: taaModule, entryPoint: 'fs', targets: [{ format: LDR_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      });
      const fxaaModule = await moduleFor('fxaa', src.fxaa);
      const fxaa = await d.createRenderPipelineAsync({
        label: 'fxaa',
        layout: layout(b.draw, b.fxaa),
        vertex: { module: fxaaModule, entryPoint: 'vs' },
        fragment: { module: fxaaModule, entryPoint: 'fs', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
      });

      const voxelModule = await moduleFor('voxel', src.voxel);
      const voxelEntry = (entryPoint: string, bgl: GPUBindGroupLayout) =>
        d.createComputePipelineAsync({ label: `voxel.${entryPoint}`, layout: layout(b.draw, bgl), compute: { module: voxelModule, entryPoint } });
      const [voxSplat, voxResolve, voxDown] = await Promise.all([
        voxelEntry('splat', b.voxSplat),
        voxelEntry('resolve', b.voxResolve),
        voxelEntry('downsample', b.voxDown),
      ]);
      const densModule = await moduleFor('density', src.density);
      const densEntry = (entryPoint: string) =>
        d.createComputePipelineAsync({ label: `density.${entryPoint}`, layout: layout(b.draw, b.dens), compute: { module: densModule, entryPoint } });
      const [densSplat, densResolve] = await Promise.all([densEntry('splat'), densEntry('resolve')]);
      const pointModule = await moduleFor('pointRaster', src.pointRaster);
      const pointEntry = (entryPoint: string) =>
        d.createComputePipelineAsync({ label: `pointRaster.${entryPoint}`, layout: layout(b.draw, b.pointRaster), compute: { module: pointModule, entryPoint } });
      const [pointDepth, pointColor, pointResolve] = await Promise.all([pointEntry('depth'), pointEntry('color'), pointEntry('resolve')]);

      if (errors.length) return errors.join('\n');
      this.pipes = {
        init, bind, deform, deformSnap, simulate, shade, fog, splat, resolve, lit, shadow, ground, present, bounds, packPos, packColor, packVel, packAge,
        bokeh, trailDraw, flameDraw, litSphere, liquidH, liquidV, trailRecord, dof, bloomDownFirst, bloomDown, bloomUp, composite, packHalf, presentAccum, fxaa, taa,
        voxSplat, voxResolve, voxDown, densSplat, densResolve, pointDepth, pointColor, pointResolve,
      };
      return null;
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      return errors.join('\n');
    }
  }

  get ready(): boolean {
    return this.pipes !== null;
  }

  respawn(): void {
    this.needInit = true;
  }

  // ── Loaded mesh for the mesh spawn shapes ──
  private meshBufs: GPUBuffer[] = [];
  private meshBind: GPUBindGroup | null = null;
  /** Animated mesh: posed vertices (xyz + packed normal) and triangle indices. */
  private meshAnimated = false;
  private meshPosed = false;
  private animVerts?: GPUBuffer;
  private animSources?: { cdf: GPUBuffer; idx: GPUBuffer; info: GPUBuffer };
  private anchors?: GPUBuffer;
  private anchorsCount = 0;
  private anchorsValid = false;
  private animBind: GPUBindGroup | null = null;

  /** Uploads a loaded mesh (or clears it with null) and respawns. */
  setMesh(
    mesh: {
      triangles: Float32Array;
      cdf: Float32Array;
      vertices: Float32Array;
      triangleNormals: Uint32Array;
      vertexNormals: Uint32Array;
      indices: Uint32Array;
      triangleCount: number;
      vertexCount: number;
      anim?: unknown;
    } | null,
  ): void {
    for (const b of this.meshBufs) b.destroy();
    this.meshBufs = [];
    this.meshBind = null;
    const d = this.device;
    const upload = (label: string, data: ArrayBufferView, usage: number) => {
      // Never empty: bindings need at least one element.
      const size = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
      const buf = d.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
      if (data.byteLength) d.queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
      this.meshBufs.push(buf);
      return buf;
    };
    const S = GPUBufferUsage.STORAGE;
    const tris = upload('meshTris', mesh?.triangles ?? new Float32Array(0), S);
    const cdf = upload('meshCdf', mesh?.cdf ?? new Float32Array(0), S);
    const verts = upload('meshVerts', mesh?.vertices ?? new Float32Array(0), S);
    const info = upload('meshInfo', new Uint32Array([mesh?.triangleCount ?? 0, mesh?.vertexCount ?? 0, 0, 0]), GPUBufferUsage.UNIFORM);
    // Triangle-corner normals, then vertex normals (init.wgsl indexes from triangles * 3).
    const tc = mesh?.triangleCount ?? 0;
    const normals = new Uint32Array(tc * 3 + (mesh?.vertexCount ?? 0));
    if (mesh) {
      normals.set(mesh.triangleNormals.subarray(0, tc * 3));
      normals.set(mesh.vertexNormals, tc * 3);
    }
    const nrm = upload('meshNrm', normals, S);
    this.meshBind = d.createBindGroup({
      label: 'mesh',
      layout: this.bgl.mesh,
      entries: [tris, cdf, verts, info, nrm].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    this.meshAnimated = Boolean(mesh?.anim);
    this.meshPosed = false;
    this.animBind = null;
    this.anchorsValid = false;
    if (this.meshAnimated && mesh) {
      const idx = upload('meshIdx', mesh.indices, S);
      this.animVerts = upload('animVerts', new Float32Array(mesh.vertexCount * 4), S);
      this.animSources = { cdf, idx, info };
    } else {
      this.animVerts = undefined;
      this.animSources = undefined;
      this.anchors?.destroy();
      this.anchors = undefined;
      this.anchorsCount = 0;
    }
    this.respawn();
  }

  /** Uploads a pose from MeshAnimation.pose() (animated meshes only). */
  poseMesh(vertices: ArrayBuffer): void {
    if (!this.animVerts || vertices.byteLength !== this.animVerts.size) return;
    this.device.queue.writeBuffer(this.animVerts, 0, vertices);
    this.meshPosed = true;
  }

  /** Bind group for the deform passes, with an anchor buffer sized to the particle count. */
  private animGroup(): GPUBindGroup | null {
    if (!this.animVerts || !this.animSources) return null;
    if (!this.anchors || this.anchorsCount !== this.count) {
      this.anchors?.destroy();
      this.anchors = this.device.createBuffer({ label: 'anchors', size: Math.max(16, this.count * 8), usage: GPUBufferUsage.STORAGE });
      this.anchorsCount = this.count;
      this.anchorsValid = false;
      this.animBind = null;
    }
    const s = this.animSources;
    this.animBind ??= this.device.createBindGroup({
      label: 'anim',
      layout: this.bgl.anim,
      entries: [this.anchors, s.cdf, this.animVerts, s.idx, s.info].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    return this.animBind;
  }

  private meshGroup(): GPUBindGroup {
    if (!this.meshBind) this.setMesh(null);
    return this.meshBind!;
  }

  /** Allocates particle buffers for `n` particles (clamped to the GPU limit). */
  setCount(n: number): void {
    n = Math.max(1, Math.min(Math.round(n), this.maxParticles));
    if (n === this.count) return;
    this.pos?.destroy();
    this.vel?.destroy();
    this.rest?.destroy();
    this.restNrm?.destroy();
    const mk = (label: string) =>
      this.device.createBuffer({ label, size: n * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.pos = mk('pos');
    this.vel = mk('vel');
    this.rest = mk('rest');
    // Packed rest-surface normal per particle (mesh spawn shapes), 4 bytes each.
    this.restNrm = this.device.createBuffer({ label: 'restNrm', size: n * 4, usage: GPUBufferUsage.STORAGE });
    this.count = n;
    this.needInit = true;
    this.groups = null;
  }

  /** Debug: reads the first `n` particles back to the CPU. */
  async readParticles(n = 1024): Promise<{ pos: Float32Array; vel: Float32Array; rest: Float32Array }> {
    n = Math.min(n, this.count);
    const bytes = n * 16;
    const d = this.device;
    const read = (src: GPUBuffer) => {
      const dst = d.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = d.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, dst, 0, bytes);
      d.queue.submit([enc.finish()]);
      return dst.mapAsync(GPUMapMode.READ).then(() => {
        const out = new Float32Array(dst.getMappedRange().slice(0));
        dst.destroy();
        return out;
      });
    };
    const [pos, vel, rest] = await Promise.all([read(this.pos!), read(this.vel!), read(this.rest!)]);
    return { pos, vel, rest };
  }

  /** Allocates screen-sized targets. */
  setSize(w: number, h: number): void {
    w = Math.max(1, Math.floor(w));
    h = Math.max(1, Math.floor(h));
    if (w === this.width && h === this.height) return;
    for (const t of [this.albedo, this.viewDepth, this.liquidTmp, this.depth, this.hdr, this.hdrB, this.fogTex, this.ldr, ...this.taaHist, ...this.bloomDown, ...this.bloomUp]) {
      t?.destroy();
    }
    this.accum?.destroy();
    this.releaseAccumulation();
    const d = this.device;
    const size = { width: w, height: h };
    const RA = GPUTextureUsage.RENDER_ATTACHMENT;
    const TB = GPUTextureUsage.TEXTURE_BINDING;
    const SB = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC; // COPY_SRC: debug readback
    const ST = GPUTextureUsage.STORAGE_BINDING; // written by the compute point rasterizer
    this.albedo = d.createTexture({ label: 'albedo', size, format: 'rgba16float', usage: RA | TB | ST });
    this.viewDepth = d.createTexture({ label: 'viewDepth', size, format: 'r32float', usage: RA | TB | ST });
    this.liquidTmp = d.createTexture({ label: 'liquidTmp', size, format: 'r32float', usage: TB | ST });
    this.depth = d.createTexture({ label: 'depth', size, format: 'depth24plus', usage: RA });
    this.hdr = d.createTexture({ label: 'hdrA', size, format: 'rgba16float', usage: SB | TB | RA });
    this.hdrB = d.createTexture({ label: 'hdrB', size, format: 'rgba16float', usage: SB | TB | RA });
    this.fogTex = d.createTexture({
      label: 'fogHalf',
      size: { width: Math.ceil(w / 2), height: Math.ceil(h / 2) },
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | TB,
    });
    this.ldr = d.createTexture({ label: 'ldr', size, format: LDR_FORMAT, usage: RA | TB });
    this.taaHist = [0, 1].map((i) => d.createTexture({ label: `taaHistory${i}`, size, format: LDR_FORMAT, usage: RA | TB }));
    this.taaValid = false;
    this.views = {
      hdr: this.hdr.createView(),
      albedo: this.albedo.createView(),
      viewDepth: this.viewDepth.createView(),
      depth: this.depth.createView(),
      ldr: this.ldr.createView(),
    };

    // Bloom mip chain: level i is (w, h) / 2^(i+1).
    const levels = Math.max(1, Math.min(BLOOM_MAX_LEVELS, Math.floor(Math.log2(Math.min(w, h))) - 2));
    const mk = (label: string, i: number) =>
      d.createTexture({
        label: `${label}${i}`,
        size: { width: Math.max(1, Math.ceil(w / 2 ** (i + 1))), height: Math.max(1, Math.ceil(h / 2 ** (i + 1))) },
        format: 'rgba16float',
        usage: SB | TB,
      });
    this.bloomDown = Array.from({ length: levels }, (_, i) => mk('bloomDown', i));
    this.bloomUp = Array.from({ length: Math.max(0, levels - 1) }, (_, i) => mk('bloomUp', i));
    this.accum = d.createBuffer({
      label: 'accum',
      size: w * h * 12,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.width = w;
    this.height = h;
    this.groups = null;
  }

  private buildGroups(): BindGroups {
    if (!this.trails) this.ensureTrails();
    const d = this.device;
    const buf = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    const tex = (binding: number, t: GPUTexture): GPUBindGroupEntry => ({ binding, resource: t.createView() });
    const samp = (binding: number): GPUBindGroupEntry => ({ binding, resource: this.linearSampler });
    const particles = [buf(0, this.paramsBuf), buf(1, this.frameBuf), buf(2, this.pos!), buf(3, this.vel!), buf(4, this.rest!)];
    const hdrs = [this.hdr!, this.hdrB!] as const;
    const down = this.bloomDown;
    const upT = this.bloomUp;
    const bloomOut = upT[0] ?? down[0];
    const bloomGroup = (src: GPUTexture, add: GPUTexture, dst: GPUTexture) =>
      d.createBindGroup({ layout: this.bgl.bloom, entries: [tex(0, src), tex(1, add), tex(2, dst), samp(3)] });
    const trails = this.trails!;
    return {
      sim: d.createBindGroup({ layout: this.bgl.sim, entries: [...particles, buf(5, this.restNrm!)] }),
      densRead: d.createBindGroup({ layout: this.bgl.densRead, entries: [buf(0, this.densField ?? this.densDummy)] }),
      flame: d.createBindGroup({ layout: this.bgl.flame, entries: [tex(0, this.viewDepth!)] }),
      liquidH: d.createBindGroup({
        layout: this.bgl.liquid,
        entries: [tex(0, this.albedo!), tex(1, this.viewDepth!), tex(2, this.liquidTmp!)],
      }),
      liquidV: d.createBindGroup({
        layout: this.bgl.liquid,
        entries: [tex(0, this.albedo!), tex(1, this.liquidTmp!), tex(2, this.viewDepth!)],
      }),
      dens:
        this.densCounts && this.densField
          ? d.createBindGroup({ layout: this.bgl.dens, entries: [buf(0, this.densCounts), buf(1, this.densField)] })
          : null,
      draw: d.createBindGroup({ layout: this.bgl.draw, entries: particles }),
      splat: d.createBindGroup({ layout: this.bgl.splat, entries: [buf(0, this.accum!)] }),
      resolve: d.createBindGroup({ layout: this.bgl.resolve, entries: [buf(0, this.accum!), tex(1, this.hdr!)] }),
      shade: d.createBindGroup({
        layout: this.bgl.shade,
        entries: [
          tex(0, this.albedo!),
          tex(1, this.viewDepth!),
          tex(2, this.hdr!),
          { binding: 3, resource: this.ensureShadowMap() },
          { binding: 4, resource: this.shadowSampler },
          { binding: 5, resource: this.envTex.createView() },
          { binding: 6, resource: this.envSampler },
          buf(7, this.envBuf),
          { binding: 8, resource: this.matcapTex.createView() },
          { binding: 9, resource: (this.voxTex ?? this.voxDummy).createView() },
          { binding: 10, resource: this.voxSampler },
          tex(12, this.fogTex!),
        ],
      }),
      fog: d.createBindGroup({
        layout: this.bgl.fog,
        entries: [
          tex(0, this.albedo!),
          tex(1, this.viewDepth!),
          { binding: 3, resource: this.ensureShadowMap() },
          { binding: 4, resource: this.shadowSampler },
          { binding: 5, resource: this.envTex.createView() },
          { binding: 6, resource: this.envSampler },
          buf(7, this.envBuf),
          { binding: 8, resource: this.matcapTex.createView() },
          { binding: 9, resource: (this.voxTex ?? this.voxDummy).createView() },
          { binding: 10, resource: this.voxSampler },
          tex(11, this.fogTex!),
        ],
      }),
      // Per-pixel depth keys share the Glow accumulation buffer (unused in Lit).
      pointRaster: d.createBindGroup({
        layout: this.bgl.pointRaster,
        entries: [buf(0, this.accum!), tex(1, this.albedo!), tex(2, this.viewDepth!)],
      }),
      voxSplat: this.voxAccum
        ? d.createBindGroup({
            layout: this.bgl.voxSplat,
            entries: [buf(0, this.voxAccum), { binding: 1, resource: this.ensureShadowMap() }, buf(2, this.envBuf)],
          })
        : null,
      voxResolve: this.voxAccum && this.voxTex
        ? d.createBindGroup({
            layout: this.bgl.voxResolve,
            entries: [buf(0, this.voxAccum), { binding: 3, resource: this.voxTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) }],
          })
        : null,
      voxDown: this.voxTex
        ? Array.from({ length: this.voxTex.mipLevelCount }, (_, i) =>
            i === 0
              ? null!
              : d.createBindGroup({
                  layout: this.bgl.voxDown,
                  entries: [
                    { binding: 4, resource: this.voxTex!.createView({ baseMipLevel: i - 1, mipLevelCount: 1 }) },
                    { binding: 5, resource: this.voxTex!.createView({ baseMipLevel: i, mipLevelCount: 1 }) },
                  ],
                }),
          )
        : [],
      trailRW: d.createBindGroup({ layout: this.bgl.trailRW, entries: [buf(0, trails)] }),
      trailRO: d.createBindGroup({ layout: this.bgl.trailRO, entries: [buf(0, trails)] }),
      dof: d.createBindGroup({
        layout: this.bgl.dof,
        entries: [tex(0, this.hdr!), tex(1, this.viewDepth!), tex(2, this.hdrB!)],
      }),
      present: [0, 1].map((i) =>
        d.createBindGroup({ layout: this.bgl.present, entries: [tex(0, hdrs[i]), tex(1, bloomOut), samp(2)] }),
      ) as [GPUBindGroup, GPUBindGroup],
      fxaa: d.createBindGroup({ layout: this.bgl.fxaa, entries: [tex(0, this.ldr!), samp(1)] }),
      fxaaHist: [0, 1].map((i) =>
        d.createBindGroup({ layout: this.bgl.fxaa, entries: [tex(0, this.taaHist[i]), samp(1)] }),
      ) as [GPUBindGroup, GPUBindGroup],
      taa: [0, 1].map((i) =>
        d.createBindGroup({
          layout: this.bgl.taa,
          entries: [tex(0, this.ldr!), tex(1, this.taaHist[1 - i]), tex(2, this.viewDepth!), samp(3)],
        }),
      ) as [GPUBindGroup, GPUBindGroup],
      bloomFirst: [0, 1].map((i) => bloomGroup(hdrs[i], hdrs[i], down[0])) as [GPUBindGroup, GPUBindGroup],
      bloomDown: down.map((t, i) => (i === 0 ? null! : bloomGroup(down[i - 1], down[i - 1], t))),
      bloomUp: upT.map((t, i) => bloomGroup(i === upT.length - 1 ? down[i + 1] : upT[i + 1], down[i], t)),
    };
  }

  /** (Re)allocates the trail ring buffers when the trail settings change. */
  private ensureTrails(): void {
    const n = Math.max(0, Math.round(this.registry.num('trailCount')));
    const len = Math.max(2, Math.round(this.registry.num('trailLength')));
    if (n === this.trailCount && len === this.trailLength && this.trails) return;
    this.trails?.destroy();
    this.trails = this.device.createBuffer({
      label: 'trails',
      size: Math.max(1, n * len) * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    this.trailCount = n;
    this.trailLength = len;
    this.trailHead = 0;
    this.trailFill = true;
    this.groups = null;
  }

  /** Uploads an environment (or turns image-based lighting off with null). */
  setEnvironment(maps: EnvMaps | null): void {
    const d = this.device;
    const info = new Float32Array(ENV_BYTES / 4);
    if (maps) {
      const base = maps.levels[0];
      const tex = d.createTexture({
        label: 'env',
        size: [base.width, base.height],
        mipLevelCount: maps.levels.length,
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      maps.levels.forEach((l, mip) => {
        d.queue.writeTexture({ texture: tex, mipLevel: mip }, l.data, { bytesPerRow: l.width * 8 }, [l.width, l.height]);
      });
      this.envTex.destroy();
      this.envTex = tex;
      for (let k = 0; k < 9; k++) info.set(maps.sh.subarray(k * 3, k * 3 + 3), k * 4);
      info[36] = 1;
      info[37] = maps.levels.length;
    }
    d.queue.writeBuffer(this.envBuf, 0, info);
    this.groups = null;
  }

  /** Uploads a square RGBA8 (sRGB-encoded) matcap image. */
  setMatcap(data: Uint8Array, size: number): void {
    const tex = this.device.createTexture({
      label: 'matcap',
      size: [size, size],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: size * 4 }, [size, size]);
    this.matcapTex.destroy();
    this.matcapTex = tex;
    this.groups = null;
  }

  /**
   * Allocates (or frees) the voxel grid: needed in Lit mode with voxel GI, or
   * fog lit by particles, at the "Voxel resolution" setting. Returns whether it is in use.
   */
  private ensureVoxels(): boolean {
    const reg = this.registry;
    const want =
      reg.num('renderMode') === 0 &&
      (reg.bool('gi') || (reg.bool('fog') && reg.num('fogGlow') > 0) || reg.num('smokeVolume') > 0);
    const res = want ? Math.max(16, Math.round(reg.num('giRes')) || 64) : 0;
    if (res !== this.voxRes) {
      this.voxAccum?.destroy();
      this.voxTex?.destroy();
      this.voxAccum = undefined;
      this.voxTex = undefined;
      if (res > 0) {
        const d = this.device;
        this.voxAccum = d.createBuffer({ label: 'voxAccum', size: res ** 3 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.voxTex = d.createTexture({
          label: 'voxels',
          size: [res, res, res],
          dimension: '3d',
          mipLevelCount: Math.max(1, Math.floor(Math.log2(res)) - 1), // down to ~4³
          format: 'rgba16float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
      }
      this.voxRes = res;
      this.groups = null;
    }
    this.voxOn = res > 0;
    return this.voxOn;
  }

  /**
   * Allocates (or frees) the neighbour density grid: on while Clumping or
   * Separation is above 0. The grid is a cube around the origin covering the
   * contain sphere and the spawn shape, with cells "Range" wide.
   */
  private ensureDensity(): boolean {
    const reg = this.registry;
    const on = reg.num('interactCohesion') > 0 || reg.num('interactSeparation') > 0;
    const half = Math.max(reg.num('containRadius'), reg.num('spawnRadius')) * 1.3;
    const range = Math.max(0.005, reg.num('interactRange'));
    const res = on ? Math.max(16, Math.min(DENS_MAX_RES, Math.round((2 * half) / range))) : 0;
    this.densBox = [-half, -half, -half, 2 * half];
    if (res !== this.densRes) {
      this.densCounts?.destroy();
      this.densField?.destroy();
      this.densCounts = undefined;
      this.densField = undefined;
      if (res > 0) {
        const d = this.device;
        this.densCounts = d.createBuffer({ label: 'densCounts', size: res ** 3 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        this.densField = d.createBuffer({ label: 'densField', size: res ** 3 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      }
      this.densRes = res;
      this.groups = null;
    }
    return res > 0;
  }

  /** (Re)allocates the key light shadow map for the "Shadow map size" setting. */
  private ensureShadowMap(): GPUTextureView {
    const res = Math.max(256, Math.round(this.registry.num('shadowRes')) || 2048);
    if (this.shadowTex?.width !== res || !this.shadowView) {
      this.shadowTex?.destroy();
      this.shadowTex = this.device.createTexture({
        label: 'shadowMap',
        size: { width: res, height: res },
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.shadowView = this.shadowTex.createView();
      this.groups = null;
    }
    return this.shadowView;
  }

  /**
   * World-space direction toward a light from its azimuth / elevation (degrees).
   * With "Lights follow camera" the angles are read in the camera's frame
   * (x = right, y = up, z = toward the viewer) instead of the world's.
   */
  private lightDir(az: number, el: number, cam: CameraMatrices): Vec3 {
    const a = (az * Math.PI) / 180;
    const e = (el * Math.PI) / 180;
    const x = Math.cos(e) * Math.cos(a);
    const y = Math.sin(e);
    const z = Math.cos(e) * Math.sin(a);
    if (!this.registry.bool('lightsFollowCamera')) return [x, y, z];
    const v = cam.view;
    // Rows of the view rotation: camera right, up and back in world space.
    return [x * v[0] + y * v[1] + z * v[2], x * v[4] + y * v[5] + z * v[6], x * v[8] + y * v[9] + z * v[10]];
  }

  private shadowStride(): number {
    return Math.max(1, Math.ceil(this.count / SHADOW_MAX_PARTICLES));
  }

  private voxelStride(): number {
    return Math.max(1, Math.ceil(this.count / VOXEL_MAX_PARTICLES));
  }

  private focusDistance(cam: CameraMatrices): number {
    return this.registry.bool('autoFocus') ? cam.distance : this.registry.num('focusDistance');
  }

  private writeFrame(cam: CameraMatrices, dt: number): void {
    const f = this.frameF32;
    const u = this.frameU32;
    f.set(cam.viewProj, 0);
    f.set(cam.view, 16);
    f[32] = cam.eye[0];
    f[33] = cam.eye[1];
    f[34] = cam.eye[2];
    f[35] = this.simTime;
    f[36] = this.width;
    f[37] = this.height;
    f[38] = dt;
    u[39] = this.count;
    f[40] = cam.projScale[0];
    f[41] = cam.projScale[1];
    u[42] = this.frameIndex;
    u[43] = 0;
    f[44] = this.focusDistance(cam);
    u[45] = this.trailHead;
    u[46] = this.trailFill ? 1 : 0;
    u[47] = this.shadowStride();

    // Lights, and the key light's orthographic shadow projection around the orbit target.
    const reg = this.registry;
    const key = this.lightDir(reg.num('lightAzimuth'), reg.num('lightElevation'), cam);
    const fill = this.lightDir(reg.num('fillAzimuth'), reg.num('fillElevation'), cam);
    const back = this.lightDir(reg.num('backAzimuth'), reg.num('backElevation'), cam);
    const area = Math.max(0.05, reg.num('shadowArea'));
    const res = this.shadowTex?.width ?? 2048;
    const v = cam.view;
    const backV: Vec3 = [v[2], v[6], v[10]];
    const center: Vec3 = [0, 1, 2].map((k) => cam.eye[k] - backV[k] * cam.distance) as Vec3;
    const depthRange = area * 6;
    const lightEye: Vec3 = [0, 1, 2].map((k) => center[k] + key[k] * area * 3) as Vec3;
    const up: Vec3 = Math.abs(key[1]) > 0.99 ? [0, 0, 1] : [0, 1, 0];
    const ortho = new Float32Array(16);
    ortho[0] = 1 / area;
    ortho[5] = 1 / area;
    ortho[10] = -1 / depthRange; // view z in [-range, 0] -> depth [1, 0]
    ortho[15] = 1;
    f.set(multiply(ortho, lookAt(lightEye, center, up)), 48);
    f.set([...key, (2 * area) / res], 64);
    f.set([...fill, 0], 68);
    f.set([...back, 0], 72);
    f.set([depthRange, res, area, 0], 76);
    f.set(this.prevViewProj, 80);
    f.set([this.taaJitter[0], this.taaJitter[1], this.taaValid ? 0 : 1, reg.num('renderMode') === 0 ? 1 : 0], 96);
    // Voxel grid: a cube a little larger than the shadow area, snapped to
    // whole cells so panning the target doesn't make the lighting crawl.
    const voxRes = this.voxRes || 64;
    const edge = area * 2.3;
    const cell = edge / voxRes;
    f.set([...center.map((c) => Math.round(c / cell) * cell - edge / 2), edge], 100);
    f.set([voxRes, this.voxTex?.mipLevelCount ?? 1, this.voxOn ? 1 : 0, this.voxelStride()], 104);
    // Neighbour density grid. Density 1 = all particles spread evenly over the
    // space they roam (the contain sphere, or the spawn shape if larger).
    const densRes = this.densRes || 16;
    const cellVol = (this.densBox[3] / densRes) ** 3;
    const r = Math.max(0.05, this.registry.num('spawnRadius'), this.registry.num('containRadius'));
    const perCell = Math.max(1e-6, (this.count * cellVol) / ((4 / 3) * Math.PI * r ** 3));
    f.set(this.densBox, 108);
    f.set([densRes, this.voxelStride(), perCell, this.densRes > 0 ? 1 : 0], 112);
    this.device.queue.writeBuffer(this.frameBuf, 0, this.frameData);
  }

  private dispatchParticles(pass: GPUComputePassEncoder): void {
    this.dispatchThreads(pass, this.count);
  }

  /** 1D dispatch of `n` threads, folded into 2D past the per-dimension limit. */
  private dispatchThreads(pass: GPUComputePassEncoder, n: number): void {
    const groups = Math.max(1, Math.ceil(n / WORKGROUP));
    const x = Math.min(groups, this.device.limits.maxComputeWorkgroupsPerDimension);
    pass.dispatchWorkgroups(x, Math.ceil(groups / x));
  }

  /**
   * Packs the current particle state into one .ptc cache file (header + payload).
   * Call right after `frame()` so it captures that frame's state.
   *
   * Layout (little-endian), every section padded to 4 bytes:
   *   0  'PTC1'  | 4 version u32 | 8 count u32 | 12 posFormat u32 | 16 flags u32
   *   20 frame u32 | 24 stride u32 | 28 reserved | 32 bboxMin 3×f32 | 44 bboxMax 3×f32
   *   56 time f32 | 60 reserved
   *   64 positions: f32×3 | u16×3 (quantized to bbox) | f16×3
   *      [flags&1] color u8×3 (sRGB)   [flags&2] velocity f16×3
   *      [flags&4] (age seconds, layer 0..1) f16×2
   */
  async exportCache(o: CacheOptions): Promise<Uint8Array> {
    if (!this.pipes || !this.pos) throw new Error('Engine is not ready');
    const d = this.device;
    const stride = Math.max(1, Math.floor(o.stride));
    const n = Math.ceil(this.count / stride);
    const n3 = n * 3;

    // Section sizes in u32 words.
    const posWords = o.format === 0 ? n3 : Math.ceil(n3 / 2);
    const colorWords = o.color ? Math.ceil(n3 / 4) : 0;
    const velWords = o.velocity ? Math.ceil(n3 / 2) : 0;
    const ageWords = o.ageLayer ? n : 0;
    const posOffset = 0;
    const colorOffset = posOffset + posWords;
    const velOffset = colorOffset + colorWords;
    const ageOffset = velOffset + velWords;
    const totalWords = ageOffset + ageWords;
    const payloadBytes = totalWords * 4;

    if (!this.exportOut || this.exportOut.size < payloadBytes) {
      this.exportOut?.destroy();
      this.exportOut = d.createBuffer({
        label: 'exportOut',
        size: payloadBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
    }
    d.queue.writeBuffer(
      this.exportParams,
      0,
      new Uint32Array([n, stride, o.format, posOffset, colorOffset, velOffset, ageOffset, 0]),
    );
    d.queue.writeBuffer(this.bboxBuf, 0, new Uint32Array([0xffffffff, 0xffffffff, 0xffffffff, 0, 0, 0, 0, 0]));

    const groups = this.groups ?? (this.groups = this.buildGroups());
    const exportGroup = d.createBindGroup({
      layout: this.bgl.export,
      entries: [
        { binding: 0, resource: { buffer: this.exportParams } },
        { binding: 1, resource: { buffer: this.exportOut, size: payloadBytes } },
        { binding: 2, resource: { buffer: this.bboxBuf } },
      ],
    });

    const enc = d.createCommandEncoder({ label: 'export' });
    const pass = enc.beginComputePass({ label: 'export' });
    pass.setBindGroup(0, groups.draw);
    pass.setBindGroup(1, exportGroup);
    pass.setPipeline(this.pipes.bounds);
    this.dispatchThreads(pass, n);
    pass.setPipeline(this.pipes.packPos);
    this.dispatchThreads(pass, posWords);
    if (o.color) {
      pass.setPipeline(this.pipes.packColor);
      this.dispatchThreads(pass, colorWords);
    }
    if (o.velocity) {
      pass.setPipeline(this.pipes.packVel);
      this.dispatchThreads(pass, velWords);
    }
    if (o.ageLayer) {
      pass.setPipeline(this.pipes.packAge);
      this.dispatchThreads(pass, ageWords);
    }
    pass.end();

    const read = d.createBuffer({ size: 32 + payloadBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyBufferToBuffer(this.bboxBuf, 0, read, 0, 32);
    enc.copyBufferToBuffer(this.exportOut, 0, read, 32, payloadBytes);
    d.queue.submit([enc.finish()]);

    await read.mapAsync(GPUMapMode.READ);
    const mapped = read.getMappedRange();
    const keys = new Uint32Array(mapped, 0, 6);
    const keyToFloat = (k: number) => {
      const u = k & 0x80000000 ? k & 0x7fffffff : ~k >>> 0;
      return new Float32Array(new Uint32Array([u]).buffer)[0];
    };
    const bbox = Array.from(keys, keyToFloat);

    const file = new Uint8Array(CACHE_HEADER_BYTES + payloadBytes);
    file.set(new Uint8Array(mapped, 32, payloadBytes), CACHE_HEADER_BYTES);
    read.unmap();
    read.destroy();

    const h = new DataView(file.buffer);
    file.set([0x50, 0x54, 0x43, 0x31], 0); // 'PTC1'
    h.setUint32(4, 1, true);
    h.setUint32(8, n, true);
    h.setUint32(12, o.format, true);
    h.setUint32(
      16,
      (o.color ? CACHE_FLAG_COLOR : 0) | (o.velocity ? CACHE_FLAG_VELOCITY : 0) | (o.ageLayer ? CACHE_FLAG_AGE_LAYER : 0),
      true,
    );
    h.setUint32(20, o.frame, true);
    h.setUint32(24, stride, true);
    for (let i = 0; i < 6; i++) h.setFloat32(32 + i * 4, bbox[i], true);
    h.setFloat32(56, o.time, true);
    return file;
  }

  /** Frees the offline compositing buffers (they are large at 4K). */
  releaseAccumulation(): void {
    this.acc?.destroy();
    this.halfOut?.destroy();
    this.acc = undefined;
    this.halfOut = undefined;
    this.accGroups = null;
  }

  private ensureAccumulation(): AccumGroups {
    if (this.accGroups && this.acc) return this.accGroups;
    const d = this.device;
    this.acc?.destroy();
    this.acc = d.createBuffer({
      label: 'compositeAcc',
      size: this.width * this.height * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    const bloomOut = this.bloomUp[0] ?? this.bloomDown[0];
    const composite = [this.hdr!, this.hdrB!].map((h) =>
      d.createBindGroup({
        layout: this.bgl.composite,
        entries: [
          { binding: 0, resource: h.createView() },
          { binding: 1, resource: bloomOut.createView() },
          { binding: 2, resource: this.linearSampler },
          { binding: 3, resource: { buffer: this.acc! } },
          { binding: 4, resource: { buffer: this.compositeBuf } },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup];
    const present = d.createBindGroup({
      layout: this.bgl.presentAccum,
      entries: [{ binding: 3, resource: { buffer: this.acc } }],
    });
    this.accGroups = { composite, present };
    return this.accGroups;
  }

  private writeComposite(weight: number, reset: boolean): void {
    const data = new ArrayBuffer(16);
    new Float32Array(data, 0, 1)[0] = weight;
    new Uint32Array(data, 4, 3).set([reset ? 1 : 0, this.width, this.height]);
    this.device.queue.writeBuffer(this.compositeBuf, 0, data);
  }

  /**
   * Reads the accumulation buffer back as half floats in uncompressed-EXR
   * scanline order (per line: all B, all G, all R). Call after a frame() that
   * accumulated; queue order makes it see that frame.
   */
  async readHalf(): Promise<Uint8Array> {
    if (!this.pipes || !this.acc) throw new Error('Nothing accumulated yet');
    const d = this.device;
    const groups = (this.groups ??= this.buildGroups());
    const accG = this.ensureAccumulation();
    const halves = 3 * this.width * this.height;
    const bytes = Math.ceil(halves / 2) * 4;
    if (!this.halfOut || this.halfOut.size < bytes) {
      this.halfOut?.destroy();
      this.halfOut = d.createBuffer({ label: 'halfOut', size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      accG.pack = undefined;
    }
    accG.pack ??= d.createBindGroup({
      layout: this.bgl.pack,
      entries: [
        { binding: 3, resource: { buffer: this.acc } },
        { binding: 4, resource: { buffer: this.compositeBuf } },
        { binding: 5, resource: { buffer: this.halfOut } },
      ],
    });
    const enc = d.createCommandEncoder({ label: 'packHalf' });
    const pass = enc.beginComputePass({ label: 'packHalf' });
    pass.setPipeline(this.pipes.packHalf);
    pass.setBindGroup(0, groups.draw);
    pass.setBindGroup(1, accG.pack);
    this.dispatchThreads(pass, bytes / 4);
    pass.end();
    const read = d.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyBufferToBuffer(this.halfOut, 0, read, 0, bytes);
    d.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const out = new Uint8Array(read.getMappedRange().slice(0, halves * 2));
    read.unmap();
    read.destroy();
    return out;
  }

  private tsWrites(begin: number) {
    return this.querySet
      ? { querySet: this.querySet, beginningOfPassWriteIndex: begin, endOfPassWriteIndex: begin + 1 }
      : undefined;
  }

  resetTime(): void {
    this.simTime = 0;
  }

  /**
   * Records and submits one frame. `dt` is seconds since the last frame.
   * Returns the frame's pixels (tightly packed RGBA8) when `opts.capture` is set.
   */
  frame(cam: CameraMatrices, dt: number, opts: FrameOptions = {}): Promise<Uint8Array> | null {
    if (!this.pipes || !this.pos || !this.hdr || !this.views) return null;
    const pipes = this.pipes;
    const views = this.views;
    this.ensureTrails();
    this.ensureShadowMap();
    this.ensureVoxels();
    const densOn = this.ensureDensity();
    const groups = (this.groups ??= this.buildGroups());
    const reg = this.registry;
    const d = this.device;

    const paused = reg.bool('paused') && !opts.offline;
    const substeps = Math.max(1, Math.round(opts.substeps ?? reg.num('substeps')));
    const simDt = paused ? 0 : dt * reg.num('timeScale');
    const stepDt = simDt / substeps;

    // Trails: refill after a respawn, otherwise advance the ring buffer while time moves.
    const trailsOn = this.trailCount > 0;
    if (this.needInit) this.trailFill = true;
    const recordTrails = trailsOn && (simDt > 0 || this.trailFill);
    if (recordTrails && !this.trailFill) this.trailHead = (this.trailHead + 1) % this.trailLength;

    reg.pack(this.paramsData);
    d.queue.writeBuffer(this.paramsBuf, 0, this.paramsData);

    // TAA (live view): shift the projection by a sub-pixel offset that cycles
    // through 8 Halton (2, 3) positions; the history pass blends them.
    const aaMode = reg.num('antialias');
    const taaOn = !opts.offline && !opts.simOnly && (opts.present ?? 'live') === 'live' && (aaMode === 2 || aaMode === 3);
    const unjittered = cam.viewProj;
    if (taaOn) {
      const n = (this.frameIndex % 8) + 1;
      const jx = halton(n, 2) - 0.5;
      const jy = halton(n, 3) - 0.5;
      this.taaJitter = [jx, jy];
      const vp = new Float32Array(cam.viewProj);
      const ox = (2 * jx) / this.width;
      const oy = (-2 * jy) / this.height;
      // clip.xy += offset * clip.w  (row 3 of the matrix gives w)
      for (let c = 0; c < 4; c++) {
        vp[c * 4] += ox * vp[c * 4 + 3];
        vp[c * 4 + 1] += oy * vp[c * 4 + 3];
      }
      cam = { ...cam, viewProj: vp };
    } else {
      this.taaJitter = [0, 0];
      this.taaValid = false;
    }
    this.writeFrame(cam, stepDt);
    this.prevViewProj.set(unjittered);

    const enc = d.createCommandEncoder();

    // ── Simulation ──
    {
      const interact = densOn && simDt > 0 && groups.dens;
      if (interact) enc.clearBuffer(this.densCounts!);
      const pass = enc.beginComputePass({ label: 'sim', timestampWrites: this.tsWrites(0) });
      pass.setBindGroup(0, groups.sim);
      if (this.needInit) {
        pass.setPipeline(pipes.init);
        pass.setBindGroup(1, this.meshGroup());
        this.dispatchParticles(pass);
        this.needInit = false;
        this.anchorsValid = false;
      }
      // Animated mesh: rest positions follow the current pose (uploaded by poseMesh).
      const shape = reg.num('spawnShape');
      const animGroup = this.meshAnimated && this.meshPosed && (shape === 5 || shape === 6) ? this.animGroup() : null;
      if (animGroup) {
        pass.setBindGroup(1, animGroup);
        if (!this.anchorsValid) {
          pass.setPipeline(pipes.bind);
          this.dispatchParticles(pass);
          pass.setPipeline(pipes.deformSnap);
          this.anchorsValid = true;
        } else {
          pass.setPipeline(pipes.deform);
        }
        this.dispatchParticles(pass);
      }
      if (interact) {
        // Density of last frame's positions: counts -> smoothed field (once per frame, not per substep).
        pass.setBindGroup(0, groups.draw);
        pass.setBindGroup(1, groups.dens!);
        pass.setPipeline(pipes.densSplat);
        this.dispatchThreads(pass, Math.ceil(this.count / this.voxelStride()));
        pass.setPipeline(pipes.densResolve);
        const n = Math.ceil(this.densRes / 4);
        pass.dispatchWorkgroups(n, n, n);
        pass.setBindGroup(0, groups.sim);
      }
      if (simDt > 0) {
        pass.setBindGroup(1, groups.densRead);
        pass.setPipeline(pipes.simulate);
        for (let s = 0; s < substeps; s++) this.dispatchParticles(pass);
      }
      if (recordTrails) {
        pass.setPipeline(pipes.trailRecord);
        pass.setBindGroup(0, groups.draw);
        pass.setBindGroup(1, groups.trailRW);
        this.dispatchThreads(pass, this.trailCount);
        this.trailFill = false;
      }
      pass.end();
    }

    if (opts.simOnly) {
      d.queue.submit([enc.finish()]);
      this.simTime += simDt;
      this.frameIndex++;
      return null;
    }

    const tilesX = Math.ceil(this.width / 8);
    const tilesY = Math.ceil(this.height / 8);
    const lit = reg.num('renderMode') === 0;
    const dof = reg.bool('dof');

    if (!lit && dof) {
      // ── Glow with depth of field: CoC-sized additive bokeh sprites ──
      const bg = reg.color('background');
      const lin = (c: number) => Math.max(c, 0) ** 2.2;
      const pass = enc.beginRenderPass({
        label: 'bokeh',
        colorAttachments: [
          {
            view: views.hdr,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [lin(bg.r), lin(bg.g), lin(bg.b), 1],
          },
        ],
        timestampWrites: this.tsWrites(2),
      });
      pass.setPipeline(pipes.bokeh);
      pass.setBindGroup(0, groups.draw);
      pass.draw(6, this.count);
      pass.end();
    } else if (lit) {
      // ── Lit ──
      if (reg.bool('shadows')) {
        const shadow = enc.beginRenderPass({
          label: 'shadow',
          colorAttachments: [],
          depthStencilAttachment: {
            view: this.shadowView!,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
            depthClearValue: 1,
          },
        });
        shadow.setPipeline(pipes.shadow);
        shadow.setBindGroup(0, groups.draw);
        shadow.draw(4, Math.ceil(this.count / this.shadowStride()));
        shadow.end();
      }
      if (this.voxOn && groups.voxSplat && groups.voxResolve) {
        // ── Voxel grid: particles (lit by the shadow map) -> cells -> mips ──
        enc.clearBuffer(this.voxAccum!);
        const vox = enc.beginComputePass({ label: 'voxels' });
        vox.setBindGroup(0, groups.draw);
        vox.setPipeline(pipes.voxSplat);
        vox.setBindGroup(1, groups.voxSplat);
        this.dispatchThreads(vox, Math.ceil(this.count / this.voxelStride()));
        vox.setPipeline(pipes.voxResolve);
        vox.setBindGroup(1, groups.voxResolve);
        const n = Math.ceil(this.voxRes / 4);
        vox.dispatchWorkgroups(n, n, n);
        vox.setPipeline(pipes.voxDown);
        for (let i = 1; i < groups.voxDown.length; i++) {
          const m = Math.ceil(Math.max(1, this.voxRes >> i) / 4);
          vox.setBindGroup(1, groups.voxDown[i]);
          vox.dispatchWorkgroups(m, m, m);
        }
        vox.end();
      }
      const sizePx = Math.max((reg.num('pointSize') * this.height) / 1080, 1);
      const droplets = reg.bool('droplets');
      if (sizePx <= COMPUTE_RASTER_MAX_PX && !droplets) {
        // Small points: compute rasterizer (no triangle-rate limit).
        enc.clearBuffer(this.accum!, 0, this.width * this.height * 4);
        const pass = enc.beginComputePass({ label: 'lit-gbuffer-compute', timestampWrites: this.tsWrites(2) });
        pass.setBindGroup(0, groups.draw);
        pass.setBindGroup(1, groups.pointRaster);
        pass.setPipeline(pipes.pointDepth);
        this.dispatchParticles(pass);
        pass.setPipeline(pipes.pointColor);
        this.dispatchParticles(pass);
        pass.setPipeline(pipes.pointResolve);
        pass.dispatchWorkgroups(tilesX, tilesY);
        pass.end();
      } else {
        const pass = enc.beginRenderPass({
          label: 'lit-gbuffer',
          colorAttachments: [
            { view: views.albedo, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
            { view: views.viewDepth, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          ],
          depthStencilAttachment: {
            view: views.depth,
            depthLoadOp: 'clear',
            depthStoreOp: 'discard',
            depthClearValue: 1,
          },
          timestampWrites: this.tsWrites(2),
        });
        pass.setPipeline(droplets ? pipes.litSphere : pipes.lit);
        pass.setBindGroup(0, groups.draw);
        pass.draw(4, this.count);
        // Ground plane (not seen from below: it would hide everything above it).
        if (reg.num('groundMode') > 0 && cam.eye[1] > reg.num('groundHeight')) {
          pass.setPipeline(pipes.ground);
          pass.draw(6);
        }
        pass.end();
      }

      if (reg.num('liquidSmoothing') > 0) {
        const liq = enc.beginComputePass({ label: 'liquid' });
        liq.setBindGroup(0, groups.draw);
        liq.setPipeline(pipes.liquidH);
        liq.setBindGroup(1, groups.liquidH);
        liq.dispatchWorkgroups(tilesX, tilesY);
        liq.setPipeline(pipes.liquidV);
        liq.setBindGroup(1, groups.liquidV);
        liq.dispatchWorkgroups(tilesX, tilesY);
        liq.end();
      }

      if ((reg.bool('fog') && reg.num('fogDensity') > 0) || (this.voxOn && reg.num('smokeVolume') > 0)) {
        const fog = enc.beginComputePass({ label: 'fog' });
        fog.setPipeline(pipes.fog);
        fog.setBindGroup(0, groups.draw);
        fog.setBindGroup(1, groups.fog);
        fog.dispatchWorkgroups(Math.ceil(this.width / 16), Math.ceil(this.height / 16));
        fog.end();
      }
      const shade = enc.beginComputePass({ label: 'shade', timestampWrites: this.tsWrites(4) });
      shade.setPipeline(pipes.shade);
      shade.setBindGroup(0, groups.draw);
      shade.setBindGroup(1, groups.shade);
      shade.dispatchWorkgroups(tilesX, tilesY);
      shade.end();
    } else {
      // ── Glow ──
      enc.clearBuffer(this.accum!);
      const splat = enc.beginComputePass({ label: 'splat', timestampWrites: this.tsWrites(2) });
      splat.setPipeline(pipes.splat);
      splat.setBindGroup(0, groups.draw);
      splat.setBindGroup(1, groups.splat);
      this.dispatchParticles(splat);
      splat.end();

      const resolve = enc.beginComputePass({ label: 'resolve', timestampWrites: this.tsWrites(4) });
      resolve.setPipeline(pipes.resolve);
      resolve.setBindGroup(0, groups.draw);
      resolve.setBindGroup(1, groups.resolve);
      resolve.dispatchWorkgroups(tilesX, tilesY);
      resolve.end();
    }

    // ── Lit fire: burning particles as additive flame sprites ──
    if (lit && reg.bool('fireColors')) {
      const pass = enc.beginRenderPass({
        label: 'flames',
        colorAttachments: [{ view: views.hdr, loadOp: 'load', storeOp: 'store' }],
      });
      pass.setPipeline(pipes.flameDraw);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, groups.flame);
      pass.draw(4, Math.min(this.count, FLAME_MAX_SPRITES));
      pass.end();
    }

    // ── Trails (additive ribbons on top of the image) ──
    if (trailsOn) {
      const pass = enc.beginRenderPass({
        label: 'trails',
        colorAttachments: [{ view: views.hdr, loadOp: 'load', storeOp: 'store' }],
      });
      pass.setPipeline(pipes.trailDraw);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, groups.trailRO);
      pass.draw((this.trailLength - 1) * 6, this.trailCount);
      pass.end();
    }

    // ── Lit depth of field: hdrA -> hdrB ──
    let current = 0; // 0 = hdrA, 1 = hdrB
    if (lit && dof) {
      const pass = enc.beginComputePass({ label: 'dof' });
      pass.setPipeline(pipes.dof);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, groups.dof);
      pass.dispatchWorkgroups(tilesX, tilesY);
      pass.end();
      current = 1;
    }

    // ── Bloom ──
    if (reg.num('bloomStrength') > 0) {
      const pass = enc.beginComputePass({ label: 'bloom' });
      pass.setBindGroup(0, groups.draw);
      const run = (pipe: GPUComputePipeline, group: GPUBindGroup, t: GPUTexture) => {
        pass.setPipeline(pipe);
        pass.setBindGroup(1, group);
        pass.dispatchWorkgroups(Math.ceil(t.width / 8), Math.ceil(t.height / 8));
      };
      run(pipes.bloomDownFirst, groups.bloomFirst[current], this.bloomDown[0]);
      for (let i = 1; i < this.bloomDown.length; i++) run(pipes.bloomDown, groups.bloomDown[i], this.bloomDown[i]);
      for (let i = this.bloomUp.length - 1; i >= 0; i--) run(pipes.bloomUp, groups.bloomUp[i], this.bloomUp[i]);
      pass.end();
    }

    // ── Offline compositing (motion-blur samples / EXR source) ──
    if (opts.accumulate) {
      const accG = this.ensureAccumulation();
      this.writeComposite(opts.accumulate.weight, opts.accumulate.reset);
      const pass = enc.beginComputePass({ label: 'composite' });
      pass.setPipeline(pipes.composite);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, accG.composite[current]);
      pass.dispatchWorkgroups(tilesX, tilesY);
      pass.end();
    }

    // ── Present ──
    const presentMode = opts.present ?? 'live';
    if (presentMode === 'none') {
      d.queue.submit([enc.finish()]);
      this.simTime += simDt;
      this.frameIndex++;
      return null;
    }
    const canvasTex = this.ctx.getCurrentTexture();
    {
      const pass = enc.beginRenderPass({
        label: 'present',
        colorAttachments: [{ view: views.ldr, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        timestampWrites: this.tsWrites(6),
      });
      pass.setBindGroup(0, groups.draw);
      if (presentMode === 'accum') {
        pass.setPipeline(pipes.presentAccum);
        pass.setBindGroup(1, this.ensureAccumulation().present);
      } else {
        pass.setPipeline(pipes.present);
        pass.setBindGroup(1, groups.present[current]);
      }
      pass.draw(3);
      pass.end();
    }
    let finalGroup = groups.fxaa;
    if (taaOn) {
      const i = 1 - this.taaIndex;
      const pass = enc.beginRenderPass({
        label: 'taa',
        colorAttachments: [{ view: this.taaHist[i].createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      });
      pass.setPipeline(pipes.taa);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, groups.taa[i]);
      pass.draw(3);
      pass.end();
      this.taaIndex = i;
      this.taaValid = true;
      finalGroup = groups.fxaaHist[i];
    }
    {
      const pass = enc.beginRenderPass({
        label: 'fxaa',
        colorAttachments: [
          { view: canvasTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
      });
      pass.setPipeline(pipes.fxaa);
      pass.setBindGroup(0, groups.draw);
      pass.setBindGroup(1, finalGroup);
      pass.draw(3);
      pass.end();
    }

    // ── Capture (offline render) ──
    let capture: { buf: GPUBuffer; bytesPerRow: number; w: number; h: number } | null = null;
    if (opts.capture) {
      const w = canvasTex.width;
      const h = canvasTex.height;
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
      const buf = d.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      enc.copyTextureToBuffer({ texture: canvasTex }, { buffer: buf, bytesPerRow }, { width: w, height: h });
      capture = { buf, bytesPerRow, w, h };
    }

    let readTimestamps = false;
    if (this.querySet && this.tsResolve && this.tsRead) {
      enc.resolveQuerySet(this.querySet, 0, TS_COUNT, this.tsResolve, 0);
      if (!this.tsBusy) {
        enc.copyBufferToBuffer(this.tsResolve, 0, this.tsRead, 0, TS_COUNT * 8);
        readTimestamps = true;
      }
    }

    d.queue.submit([enc.finish()]);
    this.simTime += simDt;
    this.frameIndex++;

    if (readTimestamps) this.readTimestamps();
    return capture ? this.unpackCapture(capture) : null;
  }

  /** Maps a captured frame and converts it to tightly packed RGBA8. */
  private async unpackCapture(c: { buf: GPUBuffer; bytesPerRow: number; w: number; h: number }): Promise<Uint8Array> {
    await c.buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(c.buf.getMappedRange());
    const out = new Uint8Array(c.w * c.h * 4);
    const bgra = this.format === 'bgra8unorm';
    for (let y = 0; y < c.h; y++) {
      const row = src.subarray(y * c.bytesPerRow, y * c.bytesPerRow + c.w * 4);
      const o = y * c.w * 4;
      if (bgra) {
        for (let x = 0; x < row.length; x += 4) {
          out[o + x] = row[x + 2];
          out[o + x + 1] = row[x + 1];
          out[o + x + 2] = row[x];
          out[o + x + 3] = 255;
        }
      } else {
        out.set(row, o);
      }
    }
    c.buf.unmap();
    c.buf.destroy();
    return out;
  }

  private readTimestamps(): void {
    const buf = this.tsRead!;
    this.tsBusy = true;
    buf
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        const t = new BigUint64Array(buf.getMappedRange().slice(0));
        buf.unmap();
        const ms = (a: number, b: number) => {
          const v = Number(t[b] - t[a]) / 1e6;
          return v > 0 && v < 10_000 ? v : 0;
        };
        const sim = ms(0, 1);
        const render = ms(2, 7);
        const total = ms(0, 7);
        const k = 0.1;
        this.timings.sim += (sim - this.timings.sim) * k;
        this.timings.render += (render - this.timings.render) * k;
        this.timings.total += (total - this.timings.total) * k;
        this.lastGpuTotal = total;
      })
      .catch(() => {})
      .finally(() => {
        this.tsBusy = false;
      });
  }
}
