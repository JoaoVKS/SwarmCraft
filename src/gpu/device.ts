export interface GpuContext {
  device: GPUDevice;
  context: GPUCanvasContext;
  format: GPUTextureFormat;
  adapterLabel: string;
  /** Largest particle count a single vec4 storage buffer can hold. */
  maxParticles: number;
  hasTimestamps: boolean;
}

export async function initGpu(canvas: HTMLCanvasElement): Promise<GpuContext> {
  if (!navigator.gpu) {
    throw new Error('WebGPU is not available in this browser. Use a recent Chrome or Edge.');
  }
  const adapter =
    (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) ??
    (await navigator.gpu.requestAdapter());
  if (!adapter) {
    throw new Error(
      'No WebGPU adapter found: the browser supports WebGPU but has not enabled it for this GPU.\n' +
        'Check chrome://gpu ("WebGPU" line). On blocklisted GPUs you can try chrome://flags → ' +
        '"Unsafe WebGPU Support" → Enabled, then relaunch Chrome (or use Chrome Canary).',
    );
  }

  const hasTimestamps = adapter.features.has('timestamp-query');
  const device = await adapter.requestDevice({
    requiredFeatures: hasTimestamps ? ['timestamp-query'] : [],
    requiredLimits: {
      // Ask for everything the GPU offers: particle buffers get big.
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });

  const info = adapter.info;
  const adapterLabel =
    [info?.vendor, info?.architecture, info?.description].filter((s) => s && s.length).join(' · ') || 'unknown GPU';

  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('Could not get a WebGPU canvas context.');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({
    device,
    format,
    alphaMode: 'opaque',
    // COPY_SRC lets the offline renderer read finished frames back.
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });

  const maxBytes = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
  const maxParticles = Math.floor(maxBytes / 16);

  return { device, context, format, adapterLabel, maxParticles, hasTimestamps };
}
