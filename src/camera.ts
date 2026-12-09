import { lookAt, multiply, perspective, type Vec3 } from './math';

export interface CameraView {
  yaw?: number;
  pitch?: number;
  distance?: number;
  target?: Vec3;
}

export interface CameraMatrices {
  view: Float32Array;
  viewProj: Float32Array;
  eye: Vec3;
  projScale: [number, number];
  /** Distance from the eye to the orbit target (autofocus). */
  distance: number;
}

/**
 * Orbit camera.
 *   left drag                       orbit
 *   right / middle / Shift+left drag pan (moves the orbit target)
 *   wheel                           zoom (Shift = fine)
 *   double-click                    reset
 */
export class OrbitCamera {
  yaw = 0.7;
  pitch = 0.25;
  distance = 5.2;
  fovY = (40 * Math.PI) / 180;
  readonly target: Vec3 = [0, 0, 0];
  /**
   * Widens the live view (tangent of the half field of view × this) so the
   * render frame guide can show the whole output frame with a margin. Always 1
   * while rendering: the output uses `fovY` exactly.
   */
  viewScale = 1;
  /** False ignores mouse input (an offline render owns the camera). */
  enabled = true;

  constructor(private readonly el: HTMLElement) {
    let mode: 'orbit' | 'pan' | 'pinch' | null = null;
    let lx = 0;
    let ly = 0;
    /** Touch points on the view: two fingers pinch to zoom and drag to pan. */
    const touches = new Map<number, { x: number; y: number }>();
    const pinch = () => {
      const [a, b] = [...touches.values()];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    };
    let lastPinch = { d: 1, x: 0, y: 0 };
    el.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return;
      if (e.pointerType === 'touch') {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touches.size === 2) {
          mode = 'pinch';
          lastPinch = pinch();
          el.setPointerCapture(e.pointerId);
          return;
        }
        if (touches.size > 2) return;
      }
      mode = e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey) ? 'pan' : e.button === 0 ? 'orbit' : null;
      if (!mode) return;
      e.preventDefault();
      lx = e.clientX;
      ly = e.clientY;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!mode || !this.enabled) return;
      if (mode === 'pinch') {
        if (touches.size < 2) return;
        const p = pinch();
        if (p.d > 0 && lastPinch.d > 0) this.distance = Math.max(0.1, Math.min(80, this.distance * (lastPinch.d / p.d)));
        this.pan(p.x - lastPinch.x, p.y - lastPinch.y);
        lastPinch = p;
        return;
      }
      if (e.pointerType === 'touch' && touches.size > 1) return;
      const dx = e.clientX - lx;
      const dy = e.clientY - ly;
      lx = e.clientX;
      ly = e.clientY;
      if (mode === 'pan') this.pan(dx, dy);
      else {
        this.yaw -= dx * 0.006;
        this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch + dy * 0.006));
      }
    });
    const stop = (e: PointerEvent) => {
      touches.delete(e.pointerId);
      // Lifting one finger of a pinch ends the gesture (no jump into orbit).
      if (mode !== 'pinch' || touches.size === 0) mode = touches.size ? mode : null;
    };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (!this.enabled) return;
        const k = e.shiftKey ? 0.0002 : 0.001;
        // Line / page deltas (Firefox, some mice) are converted to pixels.
        const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
        this.distance = Math.max(0.1, Math.min(80, this.distance * Math.exp(px * k)));
      },
      { passive: false },
    );
    el.addEventListener('dblclick', () => {
      if (this.enabled) this.reset();
    });
  }

  /** Moves the orbit target in the view plane so the scene follows the pointer. */
  pan(dxPx: number, dyPx: number): void {
    const worldPerPx = (2 * this.distance * Math.tan(this.fovY / 2) * this.viewScale) / Math.max(1, this.el.clientHeight);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    // Camera right and up vectors (see lookAt in matrices()).
    const right: Vec3 = [cy, 0, -sy];
    const up: Vec3 = [-sp * sy, cp, -sp * cy];
    for (let i = 0; i < 3; i++) this.target[i] += (-dxPx * right[i] + dyPx * up[i]) * worldPerPx;
  }

  /** Back to the default framing, optionally overridden (presets use this). */
  reset(view: CameraView = {}): void {
    this.yaw = view.yaw ?? 0.7;
    this.pitch = view.pitch ?? 0.25;
    this.distance = view.distance ?? 5.2;
    const t = view.target ?? [0, 0, 0];
    this.target[0] = t[0];
    this.target[1] = t[1];
    this.target[2] = t[2];
  }

  update(dt: number, autoRotate: number): void {
    this.yaw += autoRotate * dt;
  }

  /**
   * `jitter` shifts the image by a fraction of a pixel (x right, y down) at the
   * given output size: offline anti-aliasing averages several shifted samples.
   */
  matrices(aspect: number, jitter?: { x: number; y: number; width: number; height: number }): CameraMatrices {
    const cp = Math.cos(this.pitch);
    const eye: Vec3 = [
      this.target[0] + this.distance * cp * Math.sin(this.yaw),
      this.target[1] + this.distance * Math.sin(this.pitch),
      this.target[2] + this.distance * cp * Math.cos(this.yaw),
    ];
    const view = lookAt(eye, this.target, [0, 1, 0]);
    const fov = this.viewScale === 1 ? this.fovY : 2 * Math.atan(Math.tan(this.fovY / 2) * this.viewScale);
    const proj = perspective(fov, aspect, 0.02, 200);
    if (jitter) {
      // Clip-space translation (w = -z_view): NDC += (2x / width, -2y / height).
      proj[8] = (-2 * jitter.x) / jitter.width;
      proj[9] = (2 * jitter.y) / jitter.height;
    }
    return { view, viewProj: multiply(proj, view), eye, projScale: [proj[0], proj[5]], distance: this.distance };
  }
}
