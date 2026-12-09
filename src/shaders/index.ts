// WGSL sources, imported as raw strings. Editing any .wgsl file hot-swaps the
// pipelines without resetting the simulation (see main.ts).
import common from './common.wgsl?raw';
import init from './init.wgsl?raw';
import deform from './deform.wgsl?raw';
import simulate from './simulate.wgsl?raw';
import litDraw from './litDraw.wgsl?raw';
import shade from './shade.wgsl?raw';
import splat from './splat.wgsl?raw';
import resolve from './resolve.wgsl?raw';
import present from './present.wgsl?raw';
import exportCache from './export.wgsl?raw';
import bloom from './bloom.wgsl?raw';
import dof from './dof.wgsl?raw';
import bokeh from './bokeh.wgsl?raw';
import trailRecord from './trailRecord.wgsl?raw';
import trailDraw from './trailDraw.wgsl?raw';
import composite from './composite.wgsl?raw';
import fxaa from './fxaa.wgsl?raw';
import taa from './taa.wgsl?raw';
import voxel from './voxel.wgsl?raw';
import density from './density.wgsl?raw';
import flameDraw from './flameDraw.wgsl?raw';
import liquid from './liquid.wgsl?raw';
import pointRaster from './pointRaster.wgsl?raw';

export interface ShaderSources {
  common: string;
  init: string;
  deform: string;
  simulate: string;
  litDraw: string;
  shade: string;
  splat: string;
  resolve: string;
  present: string;
  exportCache: string;
  bloom: string;
  dof: string;
  bokeh: string;
  trailRecord: string;
  trailDraw: string;
  composite: string;
  fxaa: string;
  taa: string;
  voxel: string;
  density: string;
  flameDraw: string;
  liquid: string;
  pointRaster: string;
}

export const shaderSources: ShaderSources = {
  common,
  init,
  deform,
  simulate,
  litDraw,
  shade,
  splat,
  resolve,
  present,
  exportCache,
  bloom,
  dof,
  bokeh,
  trailRecord,
  trailDraw,
  composite,
  fxaa,
  taa,
  voxel,
  density,
  flameDraw,
  liquid,
  pointRaster,
};
