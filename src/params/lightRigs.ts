import type { ParamValue } from './registry';

/**
 * Lighting setups for the Lit mode ("Lights" folder → Rig). Applying one sets
 * only these lighting values; the look, the swarm and the ground are kept.
 *
 * All but "Classic" turn on "Lights follow camera", so azimuths are relative to
 * the view: 0 = from the right, 90 = from the camera, 180 = from the left,
 * 270 = from behind the subject.
 */
const white = { r: 1, g: 1, b: 1 };

export const LIGHT_RIGS: Record<string, Record<string, ParamValue>> = {
  'Studio 3-point': {
    lightsFollowCamera: true,
    lightAzimuth: 50, lightElevation: 35, lightIntensity: 2.1, lightColor: { r: 1, g: 0.96, b: 0.9 },
    fillAzimuth: 150, fillElevation: 10, fillIntensity: 0.55, fillColor: { r: 0.82, g: 0.9, b: 1 },
    backAzimuth: 255, backElevation: 40, backIntensity: 1.6, backColor: white,
    ambient: 0.22, ambientSky: white, ambientGround: { r: 0.55, g: 0.55, b: 0.55 },
    shadows: true, shadowStrength: 0.85, shadowSoftness: 4,
  },
  'Soft box': {
    lightsFollowCamera: true,
    lightAzimuth: 65, lightElevation: 45, lightIntensity: 1.7, lightColor: white,
    fillAzimuth: 165, fillElevation: 0, fillIntensity: 0.75, fillColor: white,
    backAzimuth: 270, backElevation: 30, backIntensity: 0.6, backColor: white,
    ambient: 0.38, ambientSky: white, ambientGround: { r: 0.7, g: 0.7, b: 0.7 },
    shadows: true, shadowStrength: 0.7, shadowSoftness: 14,
  },
  'Dramatic (low key)': {
    lightsFollowCamera: true,
    lightAzimuth: 15, lightElevation: 40, lightIntensity: 2.8, lightColor: { r: 1, g: 0.93, b: 0.82 },
    fillAzimuth: 160, fillElevation: 10, fillIntensity: 0, fillColor: white,
    backAzimuth: 225, backElevation: 25, backIntensity: 1.3, backColor: { r: 0.85, g: 0.92, b: 1 },
    ambient: 0.06, ambientSky: white, ambientGround: white,
    shadows: true, shadowStrength: 1, shadowSoftness: 2,
  },
  Sunset: {
    lightsFollowCamera: true,
    lightAzimuth: 10, lightElevation: 8, lightIntensity: 2.5, lightColor: { r: 1, g: 0.62, b: 0.32 },
    fillAzimuth: 170, fillElevation: 20, fillIntensity: 0.6, fillColor: { r: 0.45, g: 0.58, b: 1 },
    backAzimuth: 260, backElevation: 10, backIntensity: 1.4, backColor: { r: 1, g: 0.5, b: 0.25 },
    ambient: 0.22, ambientSky: { r: 0.55, g: 0.65, b: 1 }, ambientGround: { r: 0.65, g: 0.38, b: 0.22 },
    shadows: true, shadowStrength: 0.9, shadowSoftness: 1.5,
  },
  Neon: {
    lightsFollowCamera: true,
    lightAzimuth: 0, lightElevation: 20, lightIntensity: 2.2, lightColor: { r: 1, g: 0.18, b: 0.75 },
    fillAzimuth: 180, fillElevation: 20, fillIntensity: 1.8, fillColor: { r: 0.1, g: 0.8, b: 1 },
    backAzimuth: 270, backElevation: 45, backIntensity: 1.2, backColor: { r: 0.6, g: 0.3, b: 1 },
    ambient: 0.08, ambientSky: white, ambientGround: white,
    shadows: true, shadowStrength: 0.8, shadowSoftness: 3,
  },
  'Top light': {
    lightsFollowCamera: true,
    lightAzimuth: 90, lightElevation: 82, lightIntensity: 2.5, lightColor: white,
    fillAzimuth: 160, fillElevation: 10, fillIntensity: 0, fillColor: white,
    backAzimuth: 270, backElevation: 20, backIntensity: 0.8, backColor: white,
    ambient: 0.14, ambientSky: white, ambientGround: { r: 0.4, g: 0.4, b: 0.4 },
    shadows: true, shadowStrength: 0.9, shadowSoftness: 6,
  },
  'Classic (single light)': {
    lightsFollowCamera: false,
    lightAzimuth: 50, lightElevation: 40, lightIntensity: 1.8, lightColor: white,
    fillIntensity: 0, backIntensity: 0,
    ambient: 0.45, ambientSky: white, ambientGround: white,
    shadows: false,
  },
};
