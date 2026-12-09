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
  droplets:
    'Lit mode: draw each particle as a little ball (real depth per pixel, so lighting sees a sphere) instead of a flat disc. Use a bigger point size, PBR with low roughness and Normal smoothing 1 for glossy droplets.',
  liquidSmoothing:
    'Lit mode: blurs the particle depth (only between particles at a similar depth), so droplets that touch melt into one smooth liquid surface. 0 = off. Pair with Clumping / Separation.',
  transmission:
    'PBR: how much of the background shows through the particles, bent by refraction (glass / water). Reflections and highlights stay on top. Tinted by the particle color.',
  ior: 'How strongly transparent particles bend what is behind them: 1 = not at all, 1.33 = water, 1.5 = glass.',
  fireColors:
    'Color particles by heat: born white-hot, cooling through yellow, orange and red into smoke. In Lit mode hot particles glow (Flame brightness). Needs a Lifetime so particles are reborn hot.',
  fireBurnTime: 'Seconds a particle takes to cool from white-hot to smoke (each one varies a little). Also sets how long buoyancy lifts it hard.',
  fireBuoyancy: 'Hot particles rise (negative: sink). Combine with a Lifetime, a low rest spring and some curl for flames.',
  fireFlicker:
    'Burn time varies across the fire and over time, so some areas lick up into tall tongues while others die down, and the pattern keeps shifting. 0 = even burn.',
  fireTaper:
    'Pulls hot particles in toward the vertical axis as they rise, so flames narrow into tongues instead of fanning out. Smoke is left free.',
  flameSize:
    'Lit mode with Fire colors: size (px at 1080p) of the soft glowing sprite each hot particle is drawn as. Bigger = smoother, brighter flames; smaller = sparks.',
  smokeRise: 'How much of the buoyancy cooled particles (smoke) keep, so smoke keeps drifting up. 0 = smoke just hangs.',
  fireBrightness: 'Lit mode: how strongly the hot particles glow; they also light the scene through GI and fog glow.',
  smokeColor: 'Color of cooled particles (smoke).',
  smokeVolume:
    'Lit mode: render the particles as a volume through the voxel grid, so smoke becomes soft billowing clouds lit by the key light and the flames. With Fire colors, smoke particles are then drawn only as volume. 0 = off.',
  smokeSoftness: 'Blur of the smoke volume (voxel grid mip level): higher = softer, rounder billows.',
  interactCohesion:
    'Particles in sparse areas are pulled toward denser ones: the cloud gathers into clumps and blobs (at the target density). 0 = off.',
  interactSeparation:
    'Particles in crowded areas are pushed apart: dense spots spread out until they are back at the target density. 0 = off.',
  interactTarget:
    'Density the clumping and separation aim for. 1 = the particles spread evenly through the contain sphere; higher = tighter, more compact clumps.',
  interactRange:
    'Distance over which particles feel each other (size of a density grid cell). Small = fine grain and sharp clumps (costs memory); large = big soft blobs.',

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
  antialias: 'FXAA: a fast filter on the final image that smooths jagged edges. TAA: shifts the camera by a fraction of a pixel every frame and blends with the previous frames: very clean when the view is still, softer when things move (live view only; renders use Anti-aliasing samples instead). TAA + FXAA: both. Off keeps every particle pixel-sharp. Render scale above 1 also supersamples the live view.',
  taaFeedback: 'TAA only: how much of the previous frames is kept each frame. Higher = smoother and cleaner, but moving particles can smear; lower = sharper motion, more flicker.',
  fxaaSubpixel: 'FXAA only: how strongly isolated bright pixels and thin lines are softened. 0 = only edges are smoothed.',
  sharpen: 'Sharpens the final image (after anti-aliasing), to win back detail that TAA or FXAA softened.',
  contrast: 'Tone curve power after tone mapping: above 1 = punchier, below 1 = flatter.',

  // Lit
  pointSize: 'Particle disc size in pixels (at 1080p; scales with resolution). Bigger discs make a more closed surface.',
  shadingModel: 'Classic: soft lighting with a Phong highlight. PBR: physically based (roughness / metallic), reflects the Environment. Matcap: the whole material comes from a sphere image (clay, pearl, chrome…), ignoring the lights; shadows and AO still apply.',
  roughness: 'PBR: 0 = mirror-like, sharp reflections; 1 = matte, the highlights spread out.',
  metallic: 'PBR: 0 = plastic, ceramic, skin (white highlights); 1 = metal (the particle color tints the reflections, no diffuse).',
  matcap: 'Matcap material. Loaded image: pick one with Load matcap… (any square picture of a shaded sphere).',
  matcapTint: 'How much the particle colors tint the matcap (0 = the matcap as is).',
  wrap: 'Lets light wrap past the terminator for a softer, subsurface-like falloff.',
  specular: 'Strength of the shiny highlight.',
  shininess: 'Highlight tightness: low = broad sheen, high = small sharp glint.',
  rim: 'Bright edge where the surface turns away from the camera (back-light look).',
  normalRadius: 'Blur radius (pixels) used to estimate surface normals from depth. Higher = smoother, softer shading.',
  aoRadius: 'Reach of the ambient occlusion (darkening in creases), in world units.',
  aoStrength: 'How dark the ambient occlusion gets.',
  sss: 'Subsurface scattering of the key light: light passes through thin parts (edges, sheets, ears) and glows in the Scatter color, like wax, skin or jade. Uses the key light shadow map, so Key light shadows must be on.',
  sssColor: 'Color of the light that comes through. Channels with more of this color travel further: warm (red-orange) reads as skin or wax, green as leaves or jade.',
  sssDepth: 'How far light travels inside before it fades, in world units. Small = only thin edges glow; large = the whole swarm becomes milky and translucent.',
  sssForward: 'Extra glow when looking toward the light (back-lit translucency). 0 = the same from every angle.',
  emission: 'Particles give off light in their own color: they stay bright in the shade and bloom. With Voxel GI on they also light their neighbours, and with fog on they glow in the air around them.',
  emissionMask: 'Which particles glow: all of them, those far along the color ramp (Color by: speed makes fast particles glow), or a random share that twinkles.',
  emissionThreshold: 'By color ramp: where along the ramp glowing starts (higher = only the top end). Random sparks: higher = fewer sparks.',
  gi: 'Global illumination from a voxel grid of the swarm: light bounces between particles (a bright side tints the parts facing it), crevices and insides darken more realistically than AO, and glowing particles light their surroundings. Costs a few ms.',
  giIntensity: 'Strength of the light bounced off and emitted by nearby particles.',
  giOcclusion: 'How much the swarm blocks ambient and environment light from reaching the parts inside it (large-scale ambient occlusion). Also adds soft contact shadows on the ground.',
  giReflections: 'PBR only: glossy surfaces reflect the swarm itself (traced through the voxel grid) in front of the environment. Rougher = blurrier.',
  giDensity: 'How opaque particles are inside the grid. Lower for sparse clouds that should let light through; higher for thin sheets that leak light.',
  giRes: 'Voxel grid detail across the scene area. Higher = finer bounce light and reflections, more memory and GPU time.',
  fog: 'Volumetric fog around the subject, lit by the key light through its shadow map, so the swarm casts light shafts (god rays) through it. Turn up Key intensity or density for stronger beams.',
  fogDensity: 'How thick the fog is. Higher = stronger beams, but the subject fades into it.',
  fogColor: 'Tint of the light the fog scatters.',
  fogAnisotropy: 'How much the fog scatters light forward: high = beams are bright when looking toward the key light and faint from behind; 0 = the same from every side; negative = back-scatter.',
  fogSize: 'Radius of the fog ball around the orbit target, as a multiple of Scene area. It fades out softly at the edge.',
  fogGlow: 'Fog lit by the particles themselves (from the voxel grid): glowing particles get a halo in the air.',

  // Lights
  lightsFollowCamera: 'On: light directions are relative to the camera (azimuth 0 = from the right, 90 = from the camera, 270 = from behind), like a studio that turns with the view. Best with Auto-rotate. Off: lights are fixed in the world.',
  lightAzimuth: 'Key light direction around the vertical axis, in degrees. The key is the main light and the only one that casts shadows.',
  lightElevation: 'Key light height above (positive) or below (negative) the horizon, in degrees.',
  lightIntensity: 'Brightness of the key light.',
  lightColor: 'Color of the key light.',
  fillAzimuth: 'Fill light direction around the vertical axis. Usually on the other side from the key, to open up the shadow side.',
  fillElevation: 'Fill light height above or below the horizon, in degrees.',
  fillIntensity: 'Brightness of the fill light (0 = off). Keep it well below the key for a natural look.',
  fillColor: 'Color of the fill light. A slightly cool fill against a warm key reads as natural daylight.',
  backAzimuth: 'Back (rim) light direction around the vertical axis. With Lights follow camera, about 270 is straight behind the subject.',
  backElevation: 'Back light height above or below the horizon, in degrees.',
  backIntensity: 'Brightness of the back light (0 = off). Outlines the silhouette and separates it from the background.',
  backColor: 'Color of the back light.',
  ambient: 'Soft light from every direction that reaches everything, including the shadow side.',
  ambientSky: 'Ambient color on surfaces facing up (light from the sky).',
  ambientGround: 'Ambient color on surfaces facing down (light bounced off the floor).',

  // Environment
  envMode: 'Light from a whole surrounding image (image-based lighting): soft colored light from every direction, plus reflections in PBR mode. Studio and Sky are built in; Loaded HDRI uses a .hdr file (Load HDRI…, or drop one onto the window; free ones at polyhaven.com).',
  envIntensity: 'Brightness of the environment light (and of the background when shown).',
  envRotation: 'Turns the environment around the vertical axis, to move its bright spots.',
  envBackground: 'Show the environment behind the particles instead of the Background color. Works with the shadow catcher.',
  envBlur: 'Blurs the environment background (0 = sharp), like a shallow depth of field.',

  // Shadows & ground
  shadows: 'The key light casts shadows: the swarm shades itself and the ground.',
  shadowStrength: 'How dark the key light shadows are on the particles (1 = no key light in the shadow, only fill, back and ambient).',
  shadowSoftness: 'Apparent size of the key light, in degrees. 0 = hard sun-like shadows; bigger = softer edges that blur with distance, like a soft box.',
  shadowBias: 'Pushes shadow tests off the surface. Raise it if lit areas show dark speckles (shadow acne); lower it if shadows detach from where things touch.',
  shadowArea: 'Radius around the orbit target that the lighting covers, in world units: the shadow map, the voxel grid (GI) and the fog. Smaller = sharper shadows and finer GI; anything outside it gets no shadow or bounce light.',
  shadowRes: 'Shadow map resolution. Higher = sharper and cleaner shadows, more GPU memory and time.',
  groundMode: 'Shadow catcher: an invisible floor that only shows shadows on the background color. Floor: a visible floor that is lit, shadowed and fades into the background.',
  groundHeight: 'Height of the ground plane (world Y).',
  groundColor: 'Color of the visible floor.',
  groundShadow: 'How dark shadows get on the shadow catcher.',
  groundFade: 'Distance from the centre where the ground fades into the background, so there is no hard horizon.',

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
  outAA: 'Renders each frame this many times with the camera shifted by a fraction of a pixel and averages them: true supersampled anti-aliasing (render time grows with it). Multiplies with Motion blur samples. 4–8 is plenty.',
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
