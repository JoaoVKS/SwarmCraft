import { lookAt, multiply, perspective, type Vec3 } from './math';

export interface CameraView {
  yaw?: number;
  pitch?: number;
  distance?: number;
}

export interface CameraMatrices {
  view: Float32Array;
  viewProj: Float32Array;
  eye: Vec3;
  projScale: [number, number];
  /** Distance from the eye to the orbit target (autofocus). */
  distance: number;
}

/** Orbit camera: drag to rotate, wheel to zoom, double-click to reset. */
export class OrbitCamera {
  yaw = 0.7;
  pitch = 0.25;
  distance = 5.2;
  fovY = (40 * Math.PI) / 180;
  readonly target: Vec3 = [0, 0, 0];

  constructor(el: HTMLElement) {
    let dragging = false;
    let lx = 0;
    let ly = 0;
    el.addEventListener('pointerdown', (e) => {
      dragging = true;
      lx = e.clientX;
      ly = e.clientY;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.yaw -= (e.clientX - lx) * 0.006;
      this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch + (e.clientY - ly) * 0.006));
      lx = e.clientX;
      ly = e.clientY;
    });
    const stop = () => (dragging = false);
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.distance = Math.max(0.3, Math.min(40, this.distance * Math.exp(e.deltaY * 0.001)));
      },
      { passive: false },
    );
    el.addEventListener('dblclick', () => this.reset());
  }

  /** Back to the default framing, optionally overridden (presets use this). */
  reset(view: CameraView = {}): void {
    this.yaw = view.yaw ?? 0.7;
    this.pitch = view.pitch ?? 0.25;
    this.distance = view.distance ?? 5.2;
  }

  update(dt: number, autoRotate: number): void {
    this.yaw += autoRotate * dt;
  }

  matrices(aspect: number): CameraMatrices {
    const cp = Math.cos(this.pitch);
    const eye: Vec3 = [
      this.target[0] + this.distance * cp * Math.sin(this.yaw),
      this.target[1] + this.distance * Math.sin(this.pitch),
      this.target[2] + this.distance * cp * Math.cos(this.yaw),
    ];
    const view = lookAt(eye, this.target, [0, 1, 0]);
    const proj = perspective(this.fovY, aspect, 0.02, 200);
    return { view, viewProj: multiply(proj, view), eye, projScale: [proj[0], proj[5]], distance: this.distance };
  }
}
