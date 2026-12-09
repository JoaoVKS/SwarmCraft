import { ENV_MODES, MATCAPS } from '../gpu/environment';
import type { ParamDef } from './registry';

/**
 * Every tweakable parameter. Add a line here and it automatically appears in
 * the UI, in presets, and as `P.<key>` inside every WGSL shader.
 * Ints, enums and bools reach the GPU as f32.
 */

const SIM = 'Simulation';
const FORCES = 'Forces';
const INTERACT = 'Interaction (neighbours)';
const FIRE = 'Fire & smoke';
const STRUCT = 'Structure (rest shape)';
const LOOK = 'Look';
const LIT = 'Lit shading';
const LIGHTS = 'Lights';
const SHADOWS = 'Shadows & ground';
const ENV = 'Environment (HDRI)';
const GI = 'GI & fog';
const GLOW = 'Glow';
const LIQUID = 'Droplets & liquid';

export const SPAWN_SHAPES = {
  'Sphere surface': 0,
  'Nested shells': 1,
  'Sphere grid': 2,
  'Plane grid': 3,
  'Ball volume': 4,
  'Mesh surface (loaded file)': 5,
  'Mesh vertices (loaded file)': 6,
  'Disc (fire base)': 7,
};

export const RENDER_MODES = { Lit: 0, Glow: 1 };

export const GROUND_MODES = { Off: 0, 'Shadow catcher': 1, Floor: 2 };

export const SHADOW_SIZES = { '1024': 1024, '2048': 2048, '4096': 4096 };

export const VOXEL_SIZES = { '32³': 32, '64³': 64, '96³': 96, '128³': 128 };

export const EMISSION_MASKS = { 'All particles': 0, 'By color ramp': 1, 'Random sparks': 2 };

/** Output resolutions for offline rendering (value = index into OUTPUT_SIZES). */
export const OUTPUT_SIZES: [string, number, number][] = [
  ['1280×720', 1280, 720],
  ['1920×1080', 1920, 1080],
  ['2560×1440', 2560, 1440],
  ['3840×2160 (4K)', 3840, 2160],
  ['1080×1080', 1080, 1080],
  ['2160×2160', 2160, 2160],
  ['1080×1920 (vertical)', 1080, 1920],
  ['2160×3840 (vertical 4K)', 2160, 3840],
];

const RENDER = 'Render';
const AUDIO = 'Audio';
const BLOOM = 'Bloom';
const DOF = 'Depth of field';
const TRAILS = 'Trails';

export const PARAM_DEFS: ParamDef[] = [
  // ── Simulation ────────────────────────────────────────────────────────────
  { key: 'count', label: 'Particles (M)', folder: SIM, kind: 'float', default: 3, min: 0.001, max: 40, step: 0.001, cpu: true, respawn: true },
  { key: 'spawnShape', label: 'Spawn shape', folder: SIM, kind: 'enum', default: 1, options: SPAWN_SHAPES, respawn: true },
  { key: 'shells', label: 'Shells', folder: SIM, kind: 'int', default: 2, min: 1, max: 16, step: 1, respawn: true },
  { key: 'meshUpAxis', label: 'Mesh up axis', folder: SIM, kind: 'enum', default: 0, options: { 'Y up': 0, 'Z up': 1 }, respawn: true },
  { key: 'meshAnimate', label: 'Play animation', folder: SIM, kind: 'bool', default: true, cpu: true },
  { key: 'meshClip', label: 'Animation clip', folder: SIM, kind: 'int', default: 0, min: 0, max: 15, step: 1, cpu: true },
  { key: 'meshAnimSpeed', label: 'Animation speed', folder: SIM, kind: 'float', default: 1, min: 0, max: 4, step: 0.01, cpu: true },
  { key: 'meshAnimOffset', label: 'Animation offset (s)', folder: SIM, kind: 'float', default: 0, min: 0, max: 60, step: 0.01, cpu: true },
  { key: 'meshInPlace', label: 'Keep in place', folder: SIM, kind: 'bool', default: true, cpu: true },
  { key: 'spawnRadius', label: 'Spawn radius', folder: SIM, kind: 'float', default: 1, min: 0.02, max: 3, step: 0.01, respawn: true },
  { key: 'timeScale', label: 'Time scale', folder: SIM, kind: 'float', default: 1, min: 0, max: 4, step: 0.01, cpu: true },
  { key: 'substeps', label: 'Substeps', folder: SIM, kind: 'int', default: 2, min: 1, max: 8, step: 1, cpu: true },
  { key: 'paused', label: 'Paused', folder: SIM, kind: 'bool', default: false, cpu: true },
  { key: 'lifetime', label: 'Lifetime (0 = ∞)', folder: SIM, kind: 'float', default: 0, min: 0, max: 30, step: 0.05 },
  { key: 'lifeJitter', label: 'Lifetime jitter', folder: SIM, kind: 'float', default: 0.5, min: 0, max: 1, step: 0.01 },

  // ── Forces ────────────────────────────────────────────────────────────────
  { key: 'curlStrength', label: 'Curl strength', folder: FORCES, kind: 'float', default: 0.15, min: 0, max: 8, step: 0.01 },
  { key: 'curlFreq', label: 'Curl frequency', folder: FORCES, kind: 'float', default: 2.5, min: 0.05, max: 6, step: 0.01 },
  { key: 'curlOctaves', label: 'Curl octaves', folder: FORCES, kind: 'int', default: 1, min: 1, max: 5, step: 1 },
  { key: 'curlEvolve', label: 'Curl evolve', folder: FORCES, kind: 'float', default: 0.15, min: 0, max: 2, step: 0.01 },
  { key: 'sheetStrength', label: 'Fold (sheet pull)', folder: FORCES, kind: 'float', default: 0, min: 0, max: 10, step: 0.01 },
  { key: 'sheetFreq', label: 'Fold frequency', folder: FORCES, kind: 'float', default: 1.3, min: 0.05, max: 6, step: 0.01 },
  { key: 'sheetEvolve', label: 'Fold evolve', folder: FORCES, kind: 'float', default: 0.08, min: 0, max: 2, step: 0.01 },
  { key: 'vortexStrength', label: 'Vortex (Y axis)', folder: FORCES, kind: 'float', default: 0, min: -5, max: 5, step: 0.01 },
  { key: 'radialForce', label: 'Radial push', folder: FORCES, kind: 'float', default: 0, min: -10, max: 10, step: 0.01 },
  { key: 'containRadius', label: 'Contain radius', folder: FORCES, kind: 'float', default: 1.5, min: 0.1, max: 6, step: 0.01 },
  { key: 'containStrength', label: 'Contain strength', folder: FORCES, kind: 'float', default: 4, min: 0, max: 30, step: 0.1 },
  { key: 'drag', label: 'Drag', folder: FORCES, kind: 'float', default: 6, min: 0, max: 20, step: 0.01 },
  { key: 'maxSpeed', label: 'Max speed', folder: FORCES, kind: 'float', default: 4, min: 0.05, max: 20, step: 0.01 },

  // ── Interaction: particles feel each other through a density grid (density.wgsl) ──
  { key: 'interactCohesion', label: 'Clumping', folder: INTERACT, kind: 'float', default: 0, min: 0, max: 20, step: 0.01 },
  { key: 'interactSeparation', label: 'Separation', folder: INTERACT, kind: 'float', default: 0, min: 0, max: 20, step: 0.01 },
  { key: 'interactTarget', label: 'Target density', folder: INTERACT, kind: 'float', default: 3, min: 0.1, max: 30, step: 0.01 },
  { key: 'interactRange', label: 'Range', folder: INTERACT, kind: 'float', default: 0.06, min: 0.02, max: 0.4, step: 0.001, cpu: true },

  // ── Fire & smoke: heat from age (common.wgsl heatOf), buoyancy, flame colors, smoke volume ──
  { key: 'fireColors', label: 'Fire colors', folder: FIRE, kind: 'bool', default: false },
  { key: 'fireBurnTime', label: 'Burn time (s)', folder: FIRE, kind: 'float', default: 0.7, min: 0.05, max: 5, step: 0.01 },
  { key: 'fireBuoyancy', label: 'Buoyancy', folder: FIRE, kind: 'float', default: 0, min: -5, max: 20, step: 0.01 },
  { key: 'fireFlicker', label: 'Flicker', folder: FIRE, kind: 'float', default: 0.6, min: 0, max: 1.5, step: 0.01 },
  { key: 'fireTaper', label: 'Flame taper', folder: FIRE, kind: 'float', default: 0, min: 0, max: 10, step: 0.01 },
  { key: 'flameSize', label: 'Flame sprite size', folder: FIRE, kind: 'float', default: 8, min: 1, max: 40, step: 0.1 },
  { key: 'smokeRise', label: 'Smoke rise', folder: FIRE, kind: 'float', default: 0.3, min: 0, max: 1, step: 0.01 },
  { key: 'fireBrightness', label: 'Flame brightness', folder: FIRE, kind: 'float', default: 8, min: 0, max: 40, step: 0.1 },
  { key: 'smokeColor', label: 'Smoke color', folder: FIRE, kind: 'color', default: { r: 0.1, g: 0.1, b: 0.11 } },
  { key: 'smokeVolume', label: 'Smoke volume', folder: FIRE, kind: 'float', default: 0, min: 0, max: 10, step: 0.01 },
  { key: 'smokeSoftness', label: 'Volume softness', folder: FIRE, kind: 'float', default: 1, min: 0, max: 3, step: 0.01 },

  // ── Structure: spring back to (optionally displaced) spawn position ──────
  { key: 'restStrength', label: 'Rest spring', folder: STRUCT, kind: 'float', default: 25, min: 0, max: 80, step: 0.1 },
  { key: 'warpStrength', label: 'Warp amount', folder: STRUCT, kind: 'float', default: 0.85, min: 0, max: 3, step: 0.01 },
  { key: 'warpFreq', label: 'Warp frequency', folder: STRUCT, kind: 'float', default: 0.42, min: 0.05, max: 6, step: 0.01 },
  { key: 'warpTwist', label: 'Warp twist (domain warp)', folder: STRUCT, kind: 'float', default: 0.8, min: 0, max: 3, step: 0.01 },
  { key: 'warpDetail', label: 'Warp detail', folder: STRUCT, kind: 'float', default: 0.04, min: 0, max: 1, step: 0.01 },
  { key: 'warpEvolve', label: 'Warp evolve', folder: STRUCT, kind: 'float', default: 0.06, min: 0, max: 2, step: 0.005 },
  { key: 'restDisplace', label: 'Displace amount', folder: STRUCT, kind: 'float', default: 0, min: 0, max: 2, step: 0.01 },
  { key: 'restDisplaceFreq', label: 'Displace frequency', folder: STRUCT, kind: 'float', default: 1.5, min: 0.05, max: 8, step: 0.01 },
  { key: 'restDisplaceEvolve', label: 'Displace evolve', folder: STRUCT, kind: 'float', default: 0.2, min: 0, max: 3, step: 0.01 },

  // ── Look ─────────────────────────────────────────────────────────────────
  { key: 'renderMode', label: 'Render mode', folder: LOOK, kind: 'enum', default: 0, options: RENDER_MODES, cpu: true },
  { key: 'renderScale', label: 'Render scale', folder: LOOK, kind: 'float', default: 1, min: 0.25, max: 2, step: 0.05, cpu: true },
  { key: 'autoRotate', label: 'Auto-rotate', folder: LOOK, kind: 'float', default: 0.06, min: -1, max: 1, step: 0.01, cpu: true },
  { key: 'colorBy', label: 'Color by', folder: LOOK, kind: 'enum', default: 0, options: { Displacement: 0, Speed: 1, Layer: 2, Height: 3, Age: 4 } },
  { key: 'colorScale', label: 'Color scale', folder: LOOK, kind: 'float', default: 1.1, min: -10, max: 10, step: 0.01 },
  { key: 'colorOffset', label: 'Color offset', folder: LOOK, kind: 'float', default: -0.05, min: -1, max: 1, step: 0.01 },
  { key: 'colorJitter', label: 'Color jitter', folder: LOOK, kind: 'float', default: 0.3, min: 0, max: 1, step: 0.01 },
  { key: 'colorA', label: 'Ramp low', folder: LOOK, kind: 'color', default: { r: 0.42, g: 0.2, b: 0.13 } },
  { key: 'colorB', label: 'Ramp mid', folder: LOOK, kind: 'color', default: { r: 0.86, g: 0.56, b: 0.4 } },
  { key: 'colorC', label: 'Ramp high', folder: LOOK, kind: 'color', default: { r: 0.98, g: 0.92, b: 0.82 } },
  { key: 'background', label: 'Background', folder: LOOK, kind: 'color', default: { r: 0.17, g: 0.21, b: 0.22 } },
  { key: 'exposure', label: 'Exposure', folder: LOOK, kind: 'float', default: 1.3, min: 0, max: 10, step: 0.01 },
  { key: 'antialias', label: 'Anti-aliasing', folder: LOOK, kind: 'enum', default: 1, options: { Off: 0, FXAA: 1, TAA: 2, 'TAA + FXAA': 3 } },
  { key: 'taaFeedback', label: 'TAA history', folder: LOOK, kind: 'float', default: 0.88, min: 0.5, max: 0.97, step: 0.01 },
  { key: 'fxaaSubpixel', label: 'FXAA sub-pixel', folder: LOOK, kind: 'float', default: 0.75, min: 0, max: 1, step: 0.01 },
  { key: 'sharpen', label: 'Sharpen', folder: LOOK, kind: 'float', default: 0, min: 0, max: 1, step: 0.01 },
  { key: 'contrast', label: 'Contrast', folder: LOOK, kind: 'float', default: 1.05, min: 0.4, max: 2.5, step: 0.01 },

  // ── Lit shading (surface) ────────────────────────────────────────────────
  { key: 'pointSize', label: 'Point size (px@1080)', folder: LIT, kind: 'float', default: 2.2, min: 0.5, max: 40, step: 0.05 },
  { key: 'shadingModel', label: 'Shading model', folder: LIT, kind: 'enum', default: 0, options: { Classic: 0, PBR: 1, Matcap: 2 } },
  { key: 'roughness', label: 'Roughness', folder: LIT, kind: 'float', default: 0.45, min: 0.03, max: 1, step: 0.01 },
  { key: 'metallic', label: 'Metallic', folder: LIT, kind: 'float', default: 0, min: 0, max: 1, step: 0.01 },
  { key: 'matcap', label: 'Matcap', folder: LIT, kind: 'enum', default: 0, options: MATCAPS, cpu: true },
  { key: 'matcapTint', label: 'Matcap tint', folder: LIT, kind: 'float', default: 0.7, min: 0, max: 1, step: 0.01 },
  { key: 'wrap', label: 'Light wrap', folder: LIT, kind: 'float', default: 0.35, min: 0, max: 1, step: 0.01 },
  { key: 'specular', label: 'Specular', folder: LIT, kind: 'float', default: 0.35, min: 0, max: 4, step: 0.01 },
  { key: 'shininess', label: 'Shininess', folder: LIT, kind: 'float', default: 40, min: 2, max: 256, step: 1 },
  { key: 'rim', label: 'Rim', folder: LIT, kind: 'float', default: 0.25, min: 0, max: 3, step: 0.01 },
  { key: 'normalRadius', label: 'Normal smoothing (px)', folder: LIT, kind: 'float', default: 4, min: 1, max: 24, step: 0.5 },
  { key: 'aoRadius', label: 'AO radius', folder: LIT, kind: 'float', default: 0.08, min: 0, max: 0.5, step: 0.005 },
  { key: 'aoStrength', label: 'AO strength', folder: LIT, kind: 'float', default: 1.3, min: 0, max: 4, step: 0.01 },
  { key: 'sss', label: 'Translucency (SSS)', folder: LIT, kind: 'float', default: 0, min: 0, max: 4, step: 0.01 },
  { key: 'sssColor', label: 'Scatter color', folder: LIT, kind: 'color', default: { r: 1, g: 0.45, b: 0.3 } },
  { key: 'sssDepth', label: 'Scatter distance', folder: LIT, kind: 'float', default: 0.25, min: 0.01, max: 2, step: 0.005 },
  { key: 'sssForward', label: 'Forward scatter', folder: LIT, kind: 'float', default: 0.5, min: 0, max: 1, step: 0.01 },
  { key: 'emission', label: 'Emission', folder: LIT, kind: 'float', default: 0, min: 0, max: 20, step: 0.05 },
  { key: 'emissionMask', label: 'Emitting particles', folder: LIT, kind: 'enum', default: 0, options: EMISSION_MASKS },
  { key: 'emissionThreshold', label: 'Emission threshold', folder: LIT, kind: 'float', default: 0.6, min: 0, max: 1, step: 0.01 },

  // ── Droplets & liquid: sphere impostors, screen-space fluid, transparency ──
  { key: 'droplets', label: 'Sphere droplets', folder: LIQUID, kind: 'bool', default: false },
  { key: 'liquidSmoothing', label: 'Liquid smoothing (px)', folder: LIQUID, kind: 'float', default: 0, min: 0, max: 32, step: 0.5 },
  { key: 'transmission', label: 'Transparency', folder: LIQUID, kind: 'float', default: 0, min: 0, max: 1, step: 0.01 },
  { key: 'ior', label: 'Refraction (IOR)', folder: LIQUID, kind: 'float', default: 1.33, min: 1, max: 2.4, step: 0.01 },

  // ── Lights (directions are turned into vectors on the CPU, see Engine.writeFrame) ──
  { key: 'lightsFollowCamera', label: 'Lights follow camera', folder: LIGHTS, kind: 'bool', default: false, cpu: true },
  { key: 'lightAzimuth', label: 'Key azimuth', folder: LIGHTS, kind: 'float', default: 50, min: 0, max: 360, step: 1 },
  { key: 'lightElevation', label: 'Key elevation', folder: LIGHTS, kind: 'float', default: 40, min: -90, max: 90, step: 1 },
  { key: 'lightIntensity', label: 'Key intensity', folder: LIGHTS, kind: 'float', default: 1.8, min: 0, max: 8, step: 0.01 },
  { key: 'lightColor', label: 'Key color', folder: LIGHTS, kind: 'color', default: { r: 1, g: 1, b: 1 } },
  { key: 'fillAzimuth', label: 'Fill azimuth', folder: LIGHTS, kind: 'float', default: 160, min: 0, max: 360, step: 1 },
  { key: 'fillElevation', label: 'Fill elevation', folder: LIGHTS, kind: 'float', default: 10, min: -90, max: 90, step: 1 },
  { key: 'fillIntensity', label: 'Fill intensity', folder: LIGHTS, kind: 'float', default: 0, min: 0, max: 8, step: 0.01 },
  { key: 'fillColor', label: 'Fill color', folder: LIGHTS, kind: 'color', default: { r: 0.8, g: 0.88, b: 1 } },
  { key: 'backAzimuth', label: 'Back azimuth', folder: LIGHTS, kind: 'float', default: 250, min: 0, max: 360, step: 1 },
  { key: 'backElevation', label: 'Back elevation', folder: LIGHTS, kind: 'float', default: 35, min: -90, max: 90, step: 1 },
  { key: 'backIntensity', label: 'Back intensity', folder: LIGHTS, kind: 'float', default: 0, min: 0, max: 8, step: 0.01 },
  { key: 'backColor', label: 'Back color', folder: LIGHTS, kind: 'color', default: { r: 1, g: 1, b: 1 } },
  { key: 'ambient', label: 'Ambient', folder: LIGHTS, kind: 'float', default: 0.45, min: 0, max: 3, step: 0.01 },
  { key: 'ambientSky', label: 'Ambient from above', folder: LIGHTS, kind: 'color', default: { r: 1, g: 1, b: 1 } },
  { key: 'ambientGround', label: 'Ambient from below', folder: LIGHTS, kind: 'color', default: { r: 1, g: 1, b: 1 } },

  // ── Environment (image-based lighting; maps are built in gpu/environment.ts) ──
  { key: 'envMode', label: 'Environment', folder: ENV, kind: 'enum', default: 0, options: ENV_MODES, cpu: true },
  { key: 'envIntensity', label: 'Intensity', folder: ENV, kind: 'float', default: 1, min: 0, max: 6, step: 0.01 },
  { key: 'envRotation', label: 'Rotation', folder: ENV, kind: 'float', default: 0, min: 0, max: 360, step: 1 },
  { key: 'envBackground', label: 'Show as background', folder: ENV, kind: 'bool', default: false },
  { key: 'envBlur', label: 'Background blur', folder: ENV, kind: 'float', default: 0.25, min: 0, max: 1, step: 0.01 },

  // ── Shadows & ground ─────────────────────────────────────────────────────
  { key: 'shadows', label: 'Key light shadows', folder: SHADOWS, kind: 'bool', default: true },
  { key: 'shadowStrength', label: 'Shadow strength', folder: SHADOWS, kind: 'float', default: 0.85, min: 0, max: 1, step: 0.01 },
  { key: 'shadowSoftness', label: 'Softness (light size °)', folder: SHADOWS, kind: 'float', default: 3, min: 0, max: 20, step: 0.1 },
  { key: 'shadowBias', label: 'Shadow bias', folder: SHADOWS, kind: 'float', default: 1.5, min: 0, max: 8, step: 0.05 },
  { key: 'shadowArea', label: 'Scene area (radius)', folder: SHADOWS, kind: 'float', default: 2.2, min: 0.5, max: 12, step: 0.05, cpu: true },
  { key: 'shadowRes', label: 'Shadow map size', folder: SHADOWS, kind: 'enum', default: 2048, options: SHADOW_SIZES, cpu: true },
  { key: 'groundMode', label: 'Ground', folder: SHADOWS, kind: 'enum', default: 0, options: GROUND_MODES },
  { key: 'groundHeight', label: 'Ground height', folder: SHADOWS, kind: 'float', default: -1.1, min: -6, max: 3, step: 0.01 },
  { key: 'groundColor', label: 'Floor color', folder: SHADOWS, kind: 'color', default: { r: 0.55, g: 0.55, b: 0.55 } },
  { key: 'groundShadow', label: 'Ground shadow darkness', folder: SHADOWS, kind: 'float', default: 0.75, min: 0, max: 1, step: 0.01 },
  { key: 'groundFade', label: 'Ground fade distance', folder: SHADOWS, kind: 'float', default: 6, min: 0.5, max: 40, step: 0.1 },

  // ── Global illumination (voxel grid, see voxel.wgsl) and volumetric fog ──
  { key: 'gi', label: 'Voxel GI', folder: GI, kind: 'bool', default: false },
  { key: 'giIntensity', label: 'Bounce light', folder: GI, kind: 'float', default: 1, min: 0, max: 6, step: 0.01 },
  { key: 'giOcclusion', label: 'GI occlusion', folder: GI, kind: 'float', default: 0.6, min: 0, max: 1, step: 0.01 },
  { key: 'giReflections', label: 'Reflect the swarm (PBR)', folder: GI, kind: 'bool', default: true },
  { key: 'giDensity', label: 'Particle opacity', folder: GI, kind: 'float', default: 1, min: 0.02, max: 8, step: 0.01 },
  { key: 'giRes', label: 'Voxel resolution', folder: GI, kind: 'enum', default: 64, options: VOXEL_SIZES, cpu: true },
  { key: 'fog', label: 'Volumetric fog', folder: GI, kind: 'bool', default: false },
  { key: 'fogDensity', label: 'Fog density', folder: GI, kind: 'float', default: 0.04, min: 0, max: 2, step: 0.005 },
  { key: 'fogColor', label: 'Fog color', folder: GI, kind: 'color', default: { r: 1, g: 1, b: 1 } },
  { key: 'fogAnisotropy', label: 'Fog forward scatter', folder: GI, kind: 'float', default: 0.3, min: -0.9, max: 0.95, step: 0.01 },
  { key: 'fogSize', label: 'Fog extent (× scene area)', folder: GI, kind: 'float', default: 1.6, min: 0.5, max: 4, step: 0.01 },
  { key: 'fogGlow', label: 'Fog lit by particles', folder: GI, kind: 'float', default: 1, min: 0, max: 10, step: 0.01 },

  // ── Glow ─────────────────────────────────────────────────────────────────
  { key: 'glowGain', label: 'Gain per particle', folder: GLOW, kind: 'float', default: 0.15, min: 0, max: 4, step: 0.005 },

  // ── Bloom ────────────────────────────────────────────────────────────────
  { key: 'bloomStrength', label: 'Bloom strength', folder: BLOOM, kind: 'float', default: 0.05, min: 0, max: 2, step: 0.005 },
  { key: 'bloomThreshold', label: 'Bloom threshold', folder: BLOOM, kind: 'float', default: 0.8, min: 0, max: 8, step: 0.01 },
  { key: 'bloomRadius', label: 'Bloom radius', folder: BLOOM, kind: 'float', default: 0.85, min: 0, max: 1.5, step: 0.01 },

  // ── Depth of field ───────────────────────────────────────────────────────
  { key: 'dof', label: 'Enabled', folder: DOF, kind: 'bool', default: false, cpu: true },
  { key: 'autoFocus', label: 'Focus on orbit target', folder: DOF, kind: 'bool', default: true, cpu: true },
  { key: 'focusDistance', label: 'Focus distance', folder: DOF, kind: 'float', default: 5, min: 0.1, max: 40, step: 0.01, cpu: true },
  { key: 'bokehSize', label: 'Blur at infinity (px@1080)', folder: DOF, kind: 'float', default: 14, min: 0, max: 100, step: 0.1 },
  { key: 'maxCoc', label: 'Max blur (px@1080)', folder: DOF, kind: 'float', default: 40, min: 1, max: 150, step: 1 },
  { key: 'bokehShape', label: 'Bokeh shape', folder: DOF, kind: 'enum', default: 1, options: { Disc: 0, Hexagon: 1 } },
  { key: 'bokehRim', label: 'Bokeh rim', folder: DOF, kind: 'float', default: 0.3, min: 0, max: 1, step: 0.01 },
  { key: 'dofSamples', label: 'Lit blur samples', folder: DOF, kind: 'int', default: 64, min: 8, max: 256, step: 1 },

  // ── Trails ───────────────────────────────────────────────────────────────
  { key: 'trailCount', label: 'Particles with trails', folder: TRAILS, kind: 'int', default: 0, min: 0, max: 200000, step: 1000 },
  { key: 'trailLength', label: 'Length (frames)', folder: TRAILS, kind: 'int', default: 24, min: 2, max: 128, step: 1 },
  { key: 'trailWidth', label: 'Width (px@1080)', folder: TRAILS, kind: 'float', default: 1.2, min: 0.3, max: 10, step: 0.05 },
  { key: 'trailIntensity', label: 'Intensity', folder: TRAILS, kind: 'float', default: 0.8, min: 0, max: 5, step: 0.01 },
  { key: 'trailFade', label: 'Fade curve', folder: TRAILS, kind: 'float', default: 1.5, min: 0.2, max: 5, step: 0.01 },

  // ── Audio analysis (CPU only; sources and modulation slots live in the panel) ──
  { key: 'audioGain', label: 'Gain', folder: AUDIO, kind: 'float', default: 1, min: 0, max: 4, step: 0.05, cpu: true },
  { key: 'audioAttack', label: 'Attack (s)', folder: AUDIO, kind: 'float', default: 0.02, min: 0.001, max: 0.5, step: 0.001, cpu: true },
  { key: 'audioRelease', label: 'Release (s)', folder: AUDIO, kind: 'float', default: 0.25, min: 0.01, max: 2, step: 0.01, cpu: true },
  { key: 'beatSensitivity', label: 'Beat sensitivity', folder: AUDIO, kind: 'float', default: 0.5, min: 0, max: 1, step: 0.01, cpu: true },
  { key: 'beatDecay', label: 'Beat decay (s)', folder: AUDIO, kind: 'float', default: 0.2, min: 0.02, max: 1, step: 0.01, cpu: true },

  // ── Offline render (CPU only) ────────────────────────────────────────────
  { key: 'outSize', label: 'Resolution', folder: RENDER, kind: 'enum', default: 1, cpu: true, options: Object.fromEntries(OUTPUT_SIZES.map(([name], i) => [name, i])) },
  { key: 'outFps', label: 'FPS', folder: RENDER, kind: 'enum', default: 30, cpu: true, options: { '24': 24, '25': 25, '30': 30, '50': 50, '60': 60 } },
  { key: 'outSeconds', label: 'Duration (s)', folder: RENDER, kind: 'float', default: 10, min: 0.1, max: 600, step: 0.1, cpu: true },
  { key: 'outSubsteps', label: 'Substeps / frame', folder: RENDER, kind: 'int', default: 4, min: 1, max: 32, step: 1, cpu: true },
  { key: 'outPreroll', label: 'Pre-roll (s)', folder: RENDER, kind: 'float', default: 2, min: 0, max: 60, step: 0.1, cpu: true },
  { key: 'outImages', label: 'Write image frames', folder: RENDER, kind: 'bool', default: true, cpu: true },
  { key: 'outImageFormat', label: 'Image format', folder: RENDER, kind: 'enum', default: 0, cpu: true, options: { 'PNG (8-bit, tonemapped)': 0, 'EXR (16-bit linear)': 1, 'PNG + EXR': 2 } },
  { key: 'outMotionBlur', label: 'Motion blur samples', folder: RENDER, kind: 'int', default: 1, min: 1, max: 64, step: 1, cpu: true },
  { key: 'outAA', label: 'Anti-aliasing samples', folder: RENDER, kind: 'int', default: 1, min: 1, max: 16, step: 1, cpu: true },
  { key: 'outShutter', label: 'Shutter (frame fraction)', folder: RENDER, kind: 'float', default: 0.5, min: 0.05, max: 1, step: 0.05, cpu: true },
  { key: 'outAudioSync', label: 'Sync to audio file', folder: RENDER, kind: 'bool', default: false, cpu: true },
  { key: 'outAudioStart', label: 'Audio start (s)', folder: RENDER, kind: 'float', default: 0, min: 0, max: 3600, step: 0.01, cpu: true },
  { key: 'cacheExport', label: 'Write Blender cache', folder: RENDER, kind: 'bool', default: false, cpu: true },
  { key: 'cacheFormat', label: 'Cache position format', folder: RENDER, kind: 'enum', default: 1, cpu: true, options: { '16-bit quantized': 1, float32: 0, float16: 2 } },
  { key: 'cacheStride', label: 'Every Nth particle', folder: RENDER, kind: 'int', default: 1, min: 1, max: 64, step: 1, cpu: true },
  { key: 'cacheColor', label: 'Cache: color', folder: RENDER, kind: 'bool', default: true, cpu: true },
  { key: 'cacheVelocity', label: 'Cache: velocity', folder: RENDER, kind: 'bool', default: false, cpu: true },
  { key: 'cacheAgeLayer', label: 'Cache: age + layer', folder: RENDER, kind: 'bool', default: false, cpu: true },
];

export const FOLDERS = { LIQUID, SIM, FORCES, INTERACT, FIRE, STRUCT, LOOK, LIT, LIGHTS, ENV, SHADOWS, GI, GLOW, BLOOM, DOF, TRAILS, AUDIO, RENDER };
