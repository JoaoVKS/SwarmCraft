# SwarmCraft

Real-time GPU particle simulation instrument, built on WebGPU + TypeScript.
Everything (simulation and rendering) runs in WGSL compute/render shaders;
the CPU only records a handful of commands per frame.

**Live:** https://joaovks.github.io/SwarmCraft/ (needs a WebGPU browser: recent Chrome or Edge).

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

- Drag: orbit · right / middle / Shift+drag: pan · wheel: zoom (Shift = fine)
  · double-click: reset camera. Panning moves the orbit target, so it also
  frames offline renders and the Blender camera track.
- Every slider is live. Values autosave to localStorage.
- Hover any slider, button, node, socket or node field for a tooltip that
  explains what it does (texts in `src/params/hints.ts` and `src/nodes/hints.ts`).
- **Export / Import preset JSON** to keep looks.
- **Run benchmark** steps through 0.5M → 30M particles in the current render
  mode and reports GPU frame time. GPU time is the real metric (FPS is capped by vsync).
- Edit any file in `src/shaders/` while it runs: pipelines hot-swap without
  resetting the simulation. Compile errors show at the bottom-left and the
  last working shaders keep running.

## Spawning from a 3D file

Simulation → **Load mesh…** (or drop the file onto the window) accepts
**FBX, OBJ, glTF / GLB, STL, PLY, DAE (Collada) and 3MF**. The file is
centred, scaled to radius 1 (then **Spawn radius**) and the spawn shape
switches to:

- **Mesh surface**: particles spread evenly over the surface (area-weighted
  random triangles), so dense and coarse parts of the mesh get the same
  density. The rest spring then holds the swarm in the mesh's shape, and all
  forces, warps and displacement act on it as on the built-in shapes.
  **Displace** pushes along the mesh's real surface normal (smooth normals:
  coincident vertices are welded and face normals averaged), so bumps stay
  continuous and follow ears, fingers and cavities instead of pointing away
  from the centre.
- **Mesh vertices**: particles sit on the vertices (cycled when there are
  more particles than vertices). Point clouds (PLY without faces) use this.

The **Mesh** preset is a good start: a strong rest spring keeps the shape
intact, while a slow broad warp, small displacement and a little curl make
it breathe. Raise Warp amount / Displace amount / Curl strength for more
distortion, or Rest spring for less. (Loading a preset keeps the loaded file
and its up axis.)

**Mesh up axis** turns Z-up files (STL, CAD and 3D-print exports) upright.
"Color by: Layer" gives a bottom-to-top gradient on meshes. Every object in
the file is used, in its rest pose (no animation, materials or textures).
glTF files must be self-contained (`.glb`, or `.gltf` with embedded data);
Draco-compressed glTF is not supported. Limits: 4M triangles, 8M vertices.
The last file is kept in the browser (IndexedDB) and restored on reload;
presets store the spawn settings but not the file itself.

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

## Node editor

Session → **Node editor** opens an optional node graph over the same
parameters, in the spirit of Blender's material nodes: the sliders keep
working exactly as before, and the graph is extra creative freedom on top.

- **Output nodes** (Forces, Look, Lit, Glow, Bloom, Depth of field, Trails,
  Structure, Simulation, or **Set parameter** for a single one) list
  parameters as inputs. An unconnected input *is* the slider: dragging it
  changes the same value the panel shows, and the other way round.
- **Connect** something into a parameter input to drive it. The slider keeps
  the base value and its label gets a ◆, like a driven property in Blender;
  the graph's result wins while the graph is enabled. Unticking **Enabled**,
  deleting the link or clearing the graph falls back to the slider value.
- Nodes: **Time**, **Audio** (level/bass/mid/treble/beat), **Parameter**
  (reads a slider's base value), **Value**; **LFO** (sine, triangle, saw,
  square, random steps, smooth random), **Noise**, **Envelope** (retriggers on
  a rising edge, e.g. from beat); **Math**, **Map Range**, **Mix**,
  **Clamp**, **Smooth**; **Combine HSV / RGB**, **Mix Color**.
- **Shift+A** (anywhere, it opens the editor if needed) or right-click opens
  the add-node search, like Blender's: browse by category or type to search
  nodes *and parameters* (typing "curl" offers Set parameter / Parameter
  nodes already pointed at Curl strength, frequency…). Arrows move, Enter
  adds at the pointer, Esc closes; the line at the bottom explains the
  highlighted entry.
  Drag from a socket to link; drag a linked input away to unlink. Drag a node
  to move it, empty space or middle mouse to pan, wheel to zoom. X / Delete
  removes the selected node, Ctrl+D duplicates it, Home frames everything,
  **Tidy** re-stacks overlapping columns.
  Number fields scrub sideways (Shift = fine) or take typed values on click.
- **Example** builds a small graph: bass → curl strength, slow LFO → hue of
  the high ramp color. **All params** adds one output node per parameter
  folder, plus **Audio** and **Render Output**.

### Nodes-only mode

**Nodes only** (in the editor's toolbar) hides the slider panel: the viewport
sits on top, the editor is docked below it (drag the top edge to resize), and
the toolbar gets the session controls (preset, respawn, reset, export /
import, benchmark). **Show panel** brings the sliders back; the graph stays.
An empty graph starts with **All params**, so nothing is out of reach:

- Every parameter appears on an output node. Parameters that cannot be driven
  (spawn shape, particle count, render mode, toggles, buffer sizes) are plain
  fields with no socket; changing a respawn parameter respawns, as in the panel.
- **Audio** has the source buttons (microphone, system / tab, file, stop), the
  input status and the analysis settings next to its outputs.
- **Render Output** has every render setting, **Choose folder & render**,
  **Cancel**, **Audio start = playback** and the render progress.

The modulation slots stay panel-only (nodes do the same job). The mode and
the editor height are remembered.

Only per-frame safe parameters can be driven (no respawn, no buffer sizes,
no render/audio settings). Audio slots apply first; the graph applies after
and wins on the same parameter. The graph is saved with the session and in
exported presets (`nodes`); presets without it keep the current graph.

In offline renders the graph runs on the render clock (Time = 0 on the first
frame, negative during pre-roll), stateful nodes restart, and the Audio node
follows the file when **Sync to audio file** is on (silent otherwise), so
renders are reproducible.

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
  mesh/loader.ts       3D file → normalised triangles + area table (three.js loaders)
  nodes/types.ts       node types (sockets, settings, evaluation)
  nodes/graph.ts       graph model, evaluation → registry overrides, save/load
  nodes/editor.ts      DOM/SVG node editor
  render/              offline loop, PNG + EXR encoders, output sinks
```

Adding a parameter = one line in `defs.ts`, then use `P.yourKey` in any shader.

## Roadmap

1. ~~Spike: sim + lit/glow render + live params + benchmark~~
2. ~~Bloom, depth of field (sprite bokeh), trails/ribbons~~
3. ~~Audio analysis (bands, envelope, onsets) → modulation slots on any param~~
   and audio-synced offline renders from a file (next: LFOs, MIDI)
4. ~~Render mode: fixed timestep, 4K PNG / EXR sequence, motion blur, Blender point-cache export~~
5. ~~Node graph UI over the same parameter registry~~ (next: per-particle
   nodes compiled to WGSL, e.g. custom force fields)
6. Neighbor grid (true clumping / separation), then fire/smoke and glossy droplets
