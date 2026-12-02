# SwarmCraft

Real-time GPU particle simulation instrument, built on WebGPU + TypeScript.
Everything (simulation and rendering) runs in WGSL compute/render shaders;
the CPU only records a handful of commands per frame.

## Run

```
npm install
npm run dev
```

Open http://localhost:5173 in a recent Chrome or Edge.

**Laptops with two GPUs (Windows):** Chrome ignores the "high-performance" hint
on Windows, so check the `adapter` line in the stats overlay. If it shows the
integrated GPU, set Chrome to "High performance" in Windows Settings → System →
Display → Graphics.

## Controls

- Drag: orbit · wheel: zoom · double-click: reset camera
- Every slider is live. Values autosave to localStorage.
- **Export / Import preset JSON** to keep looks.
- **Run benchmark** steps through 0.5M → 30M particles in the current render
  mode and reports GPU frame time. GPU time is the real metric (FPS is capped by vsync).
- Edit any file in `src/shaders/` while it runs: pipelines hot-swap without
  resetting the simulation. Compile errors show at the bottom-left and the
  last working shaders keep running.

## Effects

- **Bloom** (both modes): dual-filter downsample/upsample chain. Strength,
  threshold (luminance above which light blooms) and radius.
- **Depth of field:** focus on the orbit target or at a fixed distance.
  *Blur at infinity* sets how strong it is.
  - Lit mode: post-process gather blur driven by the depth buffer.
  - Glow mode: every particle is drawn as an additive disc/hexagon sized by
    its circle of confusion. Sparse out-of-focus particles become real bokeh
    shapes (with an adjustable bright rim).
- **Trails:** ribbons following a subset of particles (spread evenly over all of
  them). Length is in frames at ~60 fps; offline renders rescale it to the
  output fps so trails keep the same length in seconds.

## Offline render

Panel → **Render** → set resolution, FPS, duration, substeps and pre-roll →
**Choose folder & render**. Writes `frame_00000.png …` plus `render-settings.json`
(all parameters + camera) into the chosen folder. Every render starts from a
fresh respawn at t = 0 with a fixed timestep, so the same settings reproduce the
same frames. The live camera pose is the starting pose; Auto-rotate continues
during the render. Needs Chrome/Edge (File System Access API).

- **Image format:** PNG (8-bit, tonemapped like the preview), EXR (16-bit half
  float, linear light, ZIP-compressed, exposure applied but no tonemap or
  contrast, for grading in Resolve / Nuke / Blender), or both.
- **Motion blur samples / Shutter:** each frame's shutter interval (Shutter =
  fraction of the frame, 0.5 = 180°) is split into N sub-frame samples that
  are simulated, rendered and averaged in linear light. 1 = off. Cost grows
  roughly linearly with the sample count.

Turn the sequence into a video with, for example:

```
ffmpeg -framerate 30 -i frame_%05d.png -c:v libx264 -crf 16 -pix_fmt yuv420p out.mp4
```

## Audio

Panel → **Audio**: pick **Microphone**, **System / tab audio** (a share picker
opens; tick "Share system audio" or "Share tab audio") or **Audio file…**
(plays in a loop and you hear it). The analysis gives five signals in 0..1,
shown as live meters:

- **level** (overall loudness), **bass** (30–150 Hz), **mid** (150 Hz–2 kHz),
  **treble** (2–12 kHz): each normalised against its own recent peak, so quiet
  and loud music both use the full range, then smoothed by **Attack/Release**.
- **beat**: jumps to 1 on a detected kick/onset and decays over **Beat decay**;
  **Beat sensitivity** trades missed beats for false ones.

**Modulation** has six slots: target parameter, source signal, amount. At full
signal a slot moves its parameter by amount × the slider's range (negative
amounts push the other way); slots on the same parameter add up. Sliders show
the base value; presets and exported JSON store the base values plus the slots.

### Audio-synced renders

Load a file with **Audio file…**, then in the Render folder turn on **Sync to
audio file** and set **Audio start (s)**: the point in the file where the
render begins (frame 0). While sync is on, live playback loops exactly that
section (Audio start → + Duration), so the preview shows what will render. To
find a spot, turn sync off, let the file play, and press **Audio start =
playback position** at the moment you want.

During the render the file is analysed at every simulation step's exact time
(same signals, envelopes and modulation slots as live), so the result is
reproducible and in sync. Pre-roll follows the audio just before the start
point. The section is written as `audio.wav` next to the frames:

```
ffmpeg -framerate 30 -i frame_%05d.png -i audio.wav -c:v libx264 -crf 16 -pix_fmt yuv420p -c:a aac -shortest out.mp4
```

Without sync, offline renders ignore live audio (they use the base values).

## Blender export

Enable **Write Blender cache** in the Render folder (image frames can be turned
off for cache-only exports). Options:

- **Position format:** `16-bit quantized` (default; 6 bytes/particle, ~0.00003
  steps across the bounding box), `float32` (exact, 12 bytes), `float16` (6 bytes,
  coarser: ~0.001 steps near ±1).
- **Every Nth particle:** export a subset (e.g. 3 → one third).
- **Attributes:** color (sRGB, 3 bytes), velocity (f16, 6 bytes), age + layer (f16, 4 bytes).

Output: `cache/particles_NNNNN.ptc` per frame + `cache/cache.json` (fps, size,
per-frame camera).

In Blender (4.2+, tested on 5.3): Edit → Preferences → Add-ons → Install from
Disk → `blender/swarmcraft_cache_importer.py`, then File → Import → SwarmCraft
Cache → pick `cache.json`. You get an animated point cloud (Geometry Nodes
"Points" modifier with a radius input, material reading the `Col` attribute),
a camera matching the app's, and fps/resolution/frame range set to match.

Time controls live in Object properties → **SwarmCraft Cache** (every control
can be keyframed):

- **Time: Follow timeline** plays the cache with the timeline, scaled by
  **Speed** (0.5 = half speed, negative = reverse) and shifted by **Offset**.
- **Time: Manual** shows whatever **Cache frame** says; keyframe it to play
  forward, backward, hold or ease the simulation however you like.
- **Loop:** Hold, Loop, or Ping-pong (forward then backward, e.g. a burst that
  expands and contracts) over **Range start/end**.
- **Interpolate** blends neighbouring cache frames at fractional times (smooth
  slow motion, motion-blur subframes); respawned particles snap instead of
  streaking.

Re-install the add-on file after updating it (old imports keep working and pick
up the new panel).

When running `npm run dev` in a browser without a folder picker, renders go to
`./exports/<name>/` through the dev server.

## Layout

```
src/
  params/defs.ts       every parameter, declared once → UI + WGSL struct + presets
  params/registry.ts   layout/packing of the Params uniform, preset apply/snapshot
  params/presets.ts    built-in looks
  gpu/engine.ts        buffers, pipelines, per-frame pass recording, GPU timing
  shaders/
    common.wgsl        Frame struct, hashing, color ramp, simplex noise w/ gradient
    init.wgsl          spawn shapes (sphere, nested shells, sphere grid, plane grid, ball)
    simulate.wgsl      forces: curl noise, fold/sheet pull, vortex, radial,
                       containment, rest spring toward a warped rest shape
                       (the folding-sheets look), drag, lifetime
    litDraw.wgsl       Lit mode: particle discs → albedo + depth G-buffer
    shade.wgsl         Lit mode: depth-derived sheet normals, lighting, SSAO
    splat.wgsl         Glow mode: additive fixed-point splatting (atomics)
    resolve.wgsl       Glow mode: accumulation → HDR
    present.wgsl       exposure, ACES tonemap, contrast, sRGB, dither
    composite.wgsl     offline: linear accumulation (motion blur), EXR half packing
  audio/analyzer.ts    audio input + band / envelope / onset analysis
  audio/modulation.ts  modulation slots → registry overrides
  render/              offline loop, PNG + EXR encoders, output sinks
```

Adding a parameter = one line in `defs.ts`, then use `P.yourKey` in any shader.

## Roadmap

1. ~~Spike: sim + lit/glow render + live params + benchmark~~
2. ~~Bloom, depth of field (sprite bokeh), trails/ribbons~~
3. ~~Audio analysis (bands, envelope, onsets) → modulation slots on any param~~
   and audio-synced offline renders from a file (next: LFOs, MIDI)
4. ~~Render mode: fixed timestep, 4K PNG / EXR sequence, motion blur, Blender point-cache export~~
5. Node graph UI over the same parameter registry
6. Neighbor grid (true clumping / separation), then fire/smoke and glossy droplets
