/**
 * Tooltip text for every parameter, shown on the sliders and on node fields.
 * Keyed by parameter key (see defs.ts); a missing entry logs a dev warning.
 */
export const PARAM_HINTS: Record<string, string> = {
  // Simulation
  count: 'How many particles, in millions. Changing it respawns everything. GPU cost grows roughly linearly.',
  spawnShape: 'Where particles start (and return to with the rest spring): sphere surface, nested shells, a grid on a sphere, a flat grid, a filled ball, or a loaded 3D file (Load mesh…): spread evenly over its surface, or placed on its vertices (point clouds).',
  meshUpAxis: 'Which axis points up in the loaded file. Most FBX, OBJ and glTF files are Y up; STL and many CAD / 3D-print files are Z up.',
  meshAnimate: 'Play the animation of the loaded file (skeleton, shape keys). Off holds the pose at Animation offset. The particles follow the moving surface through the rest spring, so a weak Rest strength makes them trail behind.',
  meshClip: 'Which animation of the file to play (0 = the first). The Clip line above shows its name and length.',
  meshAnimSpeed: 'Playback speed of the animation (1 = as authored). It also follows Time scale and Paused.',
  meshAnimOffset: 'Where in the clip playback starts, in seconds. Renders start here too.',
  meshInPlace: 'Remove the root’s horizontal travel (a walk cycle walks on the spot), so the character stays in frame.',
  shells: 'Number of concentric layers for the shell and grid shapes.',
  spawnRadius: 'Size of the spawn shape (and of the rest shape the particles are pulled back to).',
  timeScale: 'Speed of the simulation clock. 0 freezes motion, 2 runs twice as fast. Does not change the look of a single frame.',
  substeps: 'Simulation steps per displayed frame. More = smoother and more stable with strong forces, but slower.',
  paused: 'Freezes the simulation (the camera still moves).',
  lifetime: 'Seconds a particle lives before it respawns at its origin. 0 = particles live forever.',
  lifeJitter: 'Randomises each lifetime (0 = all die together, 1 = anywhere between 0 and Lifetime). Avoids pulsing.',

  // Forces
  curlStrength: 'Strength of the swirling curl-noise flow. The main source of organic, smoke-like motion.',
  curlFreq: 'Size of the curl swirls: low = big slow eddies, high = small busy turbulence.',
  curlOctaves: 'Layers of finer detail added to the curl flow. Each octave costs more GPU time.',
  curlEvolve: 'How fast the curl flow pattern itself changes over time.',
  sheetStrength: 'Pulls particles onto the zero surfaces of a noise field, folding the cloud into thin sheets and membranes.',
  sheetFreq: 'Spacing of the fold sheets: higher = more, closer sheets.',
  sheetEvolve: 'How fast the fold sheets drift and morph.',
  vortexStrength: 'Spins everything around the vertical (Y) axis. Negative values spin the other way.',
  radialForce: 'Pushes particles away from the centre (positive) or pulls them in (negative).',
  containRadius: 'Radius of the soft boundary sphere. Particles beyond it are pushed back.',
  containStrength: 'How hard the boundary pushes back. 0 lets particles escape.',
  drag: 'Air resistance. High drag = calm, damped motion; low drag = particles keep momentum and overshoot.',
  maxSpeed: 'Speed limit per particle. Keeps strong forces from exploding the simulation.',

  // Structure
  restStrength: 'Spring pulling each particle toward its rest position (its spawn point, warped below). 0 = no structure, pure flow.',
  warpStrength: 'How far the rest shape is bent by large-scale noise. Creates the folding, draped look.',
  warpFreq: 'Size of the rest-shape bends: low = broad folds, high = many small wrinkles.',
  warpTwist: 'Feeds the warp back into itself (domain warp) for twisted, marbled folds.',
  warpDetail: 'Adds a finer second layer of warp on top of the broad folds.',
  warpEvolve: 'How fast the rest-shape folds move over time.',
  restDisplace: 'Pushes the rest shape in and out along its surface normal with noise: bumps and ripples.',
  restDisplaceFreq: 'Size of the displacement bumps.',
  restDisplaceEvolve: 'How fast the displacement bumps move.',

  // Look
  renderMode: 'Lit: particles drawn as a solid, shaded surface (lighting, AO). Glow: additive light, good for embers, nebulae and streaks.',
  renderScale: 'Internal resolution of the live view. Below 1 is faster, above 1 is sharper. Offline renders use the Render resolution instead.',
  autoRotate: 'Camera turntable speed (radians per second). Negative turns the other way; 0 stops.',
  colorBy: 'What drives the colour ramp: displacement from the rest shape, speed, layer, height or age.',
  colorScale: 'Stretches the colour input before it hits the ramp. Bigger = the ramp is crossed faster; negative flips it.',
  colorOffset: 'Shifts where on the ramp particles land (adds to the colour input).',
  colorJitter: 'Random per-particle variation along the ramp, for a grainy, less uniform look.',
  colorA: 'Ramp colour at the low end.',
  colorB: 'Ramp colour in the middle.',
  colorC: 'Ramp colour at the high end.',
  background: 'Background colour behind the particles.',
  exposure: 'Overall brightness before tone mapping.',
  contrast: 'Tone curve power after tone mapping: above 1 = punchier, below 1 = flatter.',

  // Lit
  pointSize: 'Particle disc size in pixels (at 1080p; scales with resolution). Bigger discs make a more closed surface.',
  lightAzimuth: 'Light direction around the vertical axis, in degrees.',
  lightElevation: 'Light height above (positive) or below (negative) the horizon, in degrees.',
  lightIntensity: 'Brightness of the main light.',
  ambient: 'Flat fill light that reaches everything, including the shadow side.',
  wrap: 'Lets light wrap past the terminator for a softer, subsurface-like falloff.',
  specular: 'Strength of the shiny highlight.',
  shininess: 'Highlight tightness: low = broad sheen, high = small sharp glint.',
  rim: 'Bright edge where the surface turns away from the camera (back-light look).',
  normalRadius: 'Blur radius (pixels) used to estimate surface normals from depth. Higher = smoother, softer shading.',
  aoRadius: 'Reach of the ambient occlusion (darkening in creases), in world units.',
  aoStrength: 'How dark the ambient occlusion gets.',

  // Glow
  glowGain: 'Light each particle adds in Glow mode. Dense areas add up, so lower it with many particles.',

  // Bloom
  bloomStrength: 'Amount of soft glow spread around bright areas. 0 disables bloom.',
  bloomThreshold: 'Brightness above which pixels start to bloom.',
  bloomRadius: 'How wide the bloom spreads.',

  // Depth of field
  dof: 'Turns depth of field (lens blur) on.',
  autoFocus: 'Keeps focus on the orbit target (the point the camera turns around). Off = use Focus distance.',
  focusDistance: 'Distance from the camera that is in sharp focus (when not auto-focusing).',
  bokehSize: 'Blur size for things far from the focus plane (like aperture). Bigger = shallower focus.',
  maxCoc: 'Upper limit for the blur size, in pixels at 1080p.',
  bokehShape: 'Shape of out-of-focus highlights: round disc or hexagonal aperture.',
  bokehRim: 'Brightens the edge of bokeh shapes, like real lens bokeh.',
  dofSamples: 'Blur quality in Lit mode. More samples = smoother blur, slower.',

  // Trails
  trailCount: 'How many particles draw light trails. 0 disables trails.',
  trailLength: 'Trail length in frames of history.',
  trailWidth: 'Trail thickness in pixels (at 1080p).',
  trailIntensity: 'Trail brightness.',
  trailFade: 'How quickly trails fade toward the tail: higher = shorter visible tail.',

  // Audio
  audioGain: 'Boost for the analysed signals before they drive anything.',
  audioAttack: 'How fast the signals rise when the sound gets louder (seconds).',
  audioRelease: 'How fast the signals fall back when the sound gets quieter (seconds).',
  beatSensitivity: 'Higher detects more (weaker) beats; lower only reacts to strong kicks.',
  beatDecay: 'How long the beat pulse takes to fade after each hit (seconds).',

  // Render
  outSize: 'Output resolution of the offline render.',
  outFps: 'Frames per second of the offline render.',
  outSeconds: 'Length of the offline render in seconds.',
  outSubsteps: 'Simulation steps per rendered frame. More = smoother, more accurate motion.',
  outPreroll: 'Seconds simulated (not saved) before frame 0, so the render starts in a settled state.',
  outImages: 'Write image files for each frame.',
  outImageFormat: 'PNG: 8-bit, tone mapped, ready to view. EXR: 16-bit linear light for compositing.',
  outMotionBlur: 'Sub-frame samples blended per frame for motion blur. 1 = no blur.',
  outShutter: 'Fraction of the frame the shutter is open: 0.5 is the classic 180° shutter, 1 = maximum blur.',
  outAudioSync: 'Drive audio modulation and Audio nodes from the loaded audio file during the render, frame-exact.',
  outAudioStart: 'Point in the audio file (seconds) that lines up with frame 0.',
  cacheExport: 'Also write a point cache (.ptc per frame) for the Blender add-on.',
  cacheFormat: 'Precision of cached positions: 16-bit is small and usually enough; float32 is exact.',
  cacheStride: 'Only cache every Nth particle, to keep files small.',
  cacheColor: 'Store particle colours in the cache.',
  cacheVelocity: 'Store velocities in the cache (for motion blur in Blender).',
  cacheAgeLayer: 'Store age and layer in the cache.',
};
