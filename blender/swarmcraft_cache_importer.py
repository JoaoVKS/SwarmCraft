"""
SwarmCraft Cache Importer: loads a cache written by the SwarmCraft app
(Render -> "Write Blender cache") as an animated point cloud.

Install: Edit > Preferences > Add-ons > Install from Disk... > this file.
Use:     File > Import > SwarmCraft Cache (cache.json)

What you get:
  * "SwarmCraftCache" mesh object whose vertices are replaced from
    cache/particles_NNNNN.ptc on every frame change (numpy, fast).
  * Geometry Nodes modifier "Points": Mesh to Points (radius exposed on the
    modifier) + material. Cycles and EEVEE render the points as spheres.
  * Point attributes: "Col" (sRGB byte color), "velocity", "age", "layer"
    (whichever were exported). The material reads "Col".
  * Optionally a camera animated to match the app's camera, and the scene's
    fps / resolution / frame range set to match the render.
  * Time controls (Object properties > "SwarmCraft Cache"), all keyframable:
    Speed / Offset (follow the timeline), or Manual mode where you keyframe
    "Cache frame" directly; Hold / Loop / Ping-pong over a frame range; and
    interpolation between cache frames for slow motion.

The app is Y-up; the object is rotated +90 degrees on X so it is Z-up in Blender.
"""

bl_info = {
    "name": "SwarmCraft Cache Importer",
    "author": "SwarmCraft",
    "version": (0, 2, 0),
    "blender": (4, 2, 0),
    "location": "File > Import > SwarmCraft Cache (.json)",
    "description": "Import animated point caches written by the SwarmCraft app",
    "category": "Import-Export",
}

import json
import math
import os
import struct
from collections import OrderedDict

import bpy
import numpy as np
from bpy.app.handlers import persistent
from bpy.props import BoolProperty, EnumProperty, FloatProperty, IntProperty, PointerProperty, StringProperty
from bpy_extras.io_utils import ImportHelper
from mathutils import Vector

MAGIC = b"PTC1"
HEADER_BYTES = 64
FLAG_COLOR, FLAG_VELOCITY, FLAG_AGE_LAYER = 1, 2, 4

PROP_DIR = "ptc_cache_dir"
PROP_FRAMES = "ptc_frames"
PROP_START = "ptc_start_frame"

# object name -> index of the cache frame currently loaded
_loaded = {}


def _align4(n):
    return (n + 3) & ~3


def read_frame(path):
    """Decodes one .ptc file into numpy arrays (positions in the app's Y-up space)."""
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != MAGIC:
        raise ValueError(f"{path}: not a particles cache file")
    version, count, fmt, flags, frame, stride, _ = struct.unpack_from("<7I", data, 4)
    if version != 1:
        raise ValueError(f"{path}: unsupported cache version {version}")
    bmin = np.array(struct.unpack_from("<3f", data, 32), dtype=np.float32)
    bmax = np.array(struct.unpack_from("<3f", data, 44), dtype=np.float32)

    n3 = count * 3
    off = HEADER_BYTES
    out = {"count": count}

    if fmt == 0:  # float32
        pos = np.frombuffer(data, "<f4", n3, off).astype(np.float32)
        off += n3 * 4
    elif fmt == 1:  # uint16 quantized to the bounding box
        q = np.frombuffer(data, "<u2", n3, off).astype(np.float32).reshape(-1, 3)
        pos = (q * ((bmax - bmin) / 65535.0) + bmin).astype(np.float32).ravel()
        off += _align4(n3 * 2)
    elif fmt == 2:  # float16
        pos = np.frombuffer(data, "<f2", n3, off).astype(np.float32)
        off += _align4(n3 * 2)
    else:
        raise ValueError(f"{path}: unknown position format {fmt}")
    out["pos"] = pos

    if flags & FLAG_COLOR:
        rgb = np.frombuffer(data, np.uint8, n3, off).astype(np.float32) / 255.0
        off += _align4(n3)
        rgba = np.ones((count, 4), dtype=np.float32)
        rgba[:, :3] = rgb.reshape(-1, 3)
        out["color"] = rgba.ravel()
    if flags & FLAG_VELOCITY:
        out["velocity"] = np.frombuffer(data, "<f2", n3, off).astype(np.float32)
        off += _align4(n3 * 2)
    if flags & FLAG_AGE_LAYER:
        al = np.frombuffer(data, "<f2", count * 2, off).astype(np.float32)
        out["age"] = np.ascontiguousarray(al[0::2])
        out["layer"] = np.ascontiguousarray(al[1::2])
    return out


_ATTRS = (
    # (attribute name, type, frame-data key, foreach field)
    ("Col", "BYTE_COLOR", "color", "color_srgb"),
    ("velocity", "FLOAT_VECTOR", "velocity", "vector"),
    ("age", "FLOAT", "age", "value"),
    ("layer", "FLOAT", "layer", "value"),
)


def apply_frame(obj, frame):
    me = obj.data
    n = frame["count"]
    if len(me.vertices) != n:
        me.clear_geometry()
        me.vertices.add(n)
    me.vertices.foreach_set("co", frame["pos"])
    for name, kind, key, field in _ATTRS:
        if key not in frame:
            continue
        attr = me.attributes.get(name)
        if attr is None or attr.data_type != kind or attr.domain != "POINT":
            if attr is not None:
                me.attributes.remove(attr)
            attr = me.attributes.new(name, kind, "POINT")
        attr.data.foreach_set(field, frame[key])
    me.update()


def frame_path(cache_dir, index):
    return os.path.join(bpy.path.abspath(cache_dir), f"particles_{index:05d}.ptc")


# Small decoded-frame cache so scrubbing back and forth / blending neighbours
# does not hit the disk twice for the same file.
_frame_cache = OrderedDict()
_FRAME_CACHE_SIZE = 3


def load_frame(cache_dir, index):
    path = frame_path(cache_dir, index)
    hit = _frame_cache.get(path)
    if hit is not None:
        _frame_cache.move_to_end(path)
        return hit
    if not os.path.exists(path):
        return None
    data = read_frame(path)
    _frame_cache[path] = data
    while len(_frame_cache) > _FRAME_CACHE_SIZE:
        _frame_cache.popitem(last=False)
    return data


def blend_frames(a, b, t):
    """Linear blend of two cache frames. Particles that respawned between them
    (age went down, or they jumped far) snap to the nearest frame instead of
    streaking across the volume."""
    if a["count"] != b["count"]:
        return a if t < 0.5 else b
    near = a if t < 0.5 else b
    out = dict(near)
    pa = a["pos"].reshape(-1, 3)
    pb = b["pos"].reshape(-1, 3)
    p = pa + (pb - pa) * t
    if "age" in a and "age" in b:
        reborn = b["age"] < a["age"]
    else:
        d2 = np.einsum("ij,ij->i", pb - pa, pb - pa)
        reborn = d2 > max(float(np.median(d2)) * 400.0, 1e-6)
    if reborn.any():
        p[reborn] = near["pos"].reshape(-1, 3)[reborn]
    out["pos"] = p.ravel()
    for key in ("velocity", "age"):
        if key in a and key in b:
            out[key] = a[key] + (b[key] - a[key]) * t
    return out


# ── Time controls ─────────────────────────────────────────────────────────────
def _fcurve(obj, data_path):
    """The F-curve animating `data_path` on obj's active action, if any.
    Handles both legacy actions and Blender 4.4+ slotted actions."""
    ad = obj.animation_data
    if ad is None or ad.action is None:
        return None
    action = ad.action
    fcurves = None
    try:
        from bpy_extras.anim_utils import action_get_channelbag_for_slot

        bag = action_get_channelbag_for_slot(action, ad.action_slot)
        fcurves = bag.fcurves if bag is not None else ()
    except (ImportError, AttributeError):
        fcurves = getattr(action, "fcurves", ())
    for fc in fcurves:
        if fc.data_path == data_path:
            return fc
    return None


def _animated(obj, name, frame):
    """Value of ptc.<name> at `frame`. Frame-change handlers run before Blender
    evaluates animation, so keyframed values are read from the F-curve."""
    fc = _fcurve(obj, f"ptc.{name}")
    if fc is not None and not fc.mute:
        return fc.evaluate(frame)
    return getattr(obj.ptc, name)


def cache_time(obj, frame):
    """Maps a scene frame (float, subframes allowed) to a cache frame (float)."""
    frames = int(obj.get(PROP_FRAMES, 0))
    s = obj.ptc
    first = min(max(s.range_start, 0), frames - 1)
    last = frames - 1 if s.range_end < 0 else min(max(s.range_end, first), frames - 1)
    length = last - first

    if s.time_mode == "MANUAL":
        t = _animated(obj, "cache_frame", frame) - first
    else:
        speed = _animated(obj, "speed", frame)
        offset = _animated(obj, "offset", frame)
        t = (frame - int(obj.get(PROP_START, 1))) * speed + offset

    if length <= 0:
        return float(first)
    if s.loop_mode == "LOOP":
        t = math.fmod(t, length + 1)
        if t < 0:
            t += length + 1
        t = min(t, float(length))
    elif s.loop_mode == "PING_PONG":
        t = math.fmod(t, 2 * length)
        if t < 0:
            t += 2 * length
        if t > length:
            t = 2 * length - t
    else:  # CLAMP
        t = min(max(t, 0.0), float(length))
    return first + t


def update_object(obj, scene_frame):
    frames = int(obj.get(PROP_FRAMES, 0))
    if frames <= 0:
        return
    t = cache_time(obj, scene_frame)
    i0 = int(math.floor(t))
    frac = t - i0
    if not obj.ptc.interpolate or frac < 1e-4 or i0 + 1 >= frames:
        frac = 0.0
        i0 = int(round(t))
    key = (i0, round(frac, 4))
    if _loaded.get(obj.name) == key:
        return
    a = load_frame(obj[PROP_DIR], i0)
    if a is None:
        return
    if frac > 0.0:
        b = load_frame(obj[PROP_DIR], i0 + 1)
        if b is not None:
            a = blend_frames(a, b, frac)
    apply_frame(obj, a)
    _loaded[obj.name] = key


def _scene_time(scene):
    return scene.frame_current + scene.frame_subframe


@persistent
def _on_frame_change(scene, depsgraph=None):
    for obj in scene.objects:
        if obj.get(PROP_DIR) and obj.type == "MESH":
            try:
                update_object(obj, _scene_time(scene))
            except Exception as e:  # keep playback alive if one frame is bad
                print(f"[swarmcraft cache] {obj.name}: {e}")


@persistent
def _on_load(_dummy):
    _loaded.clear()
    _frame_cache.clear()


def _on_setting_changed(self, context):
    """Editing a control in the UI (not via keyframes) refreshes right away."""
    obj = self.id_data
    if obj is None or not obj.get(PROP_DIR):
        return
    _loaded.pop(obj.name, None)
    try:
        update_object(obj, _scene_time(context.scene))
    except Exception as e:
        print(f"[swarmcraft cache] {obj.name}: {e}")


class SwarmCraftCacheSettings(bpy.types.PropertyGroup):
    time_mode: EnumProperty(
        name="Time",
        description="How the scene frame picks which cache frame is shown",
        items=(
            ("FOLLOW", "Follow timeline", "Cache plays with the timeline, scaled by Speed and shifted by Offset"),
            ("MANUAL", "Manual (keyframe)", "Keyframe 'Cache frame' to drive time yourself"),
        ),
        default="FOLLOW",
        update=_on_setting_changed,
    )
    cache_frame: FloatProperty(
        name="Cache frame",
        description="Cache frame shown in Manual mode. Keyframe it to play forward, "
        "backward, hold or ramp the simulation",
        default=0.0,
        update=_on_setting_changed,
    )
    speed: FloatProperty(
        name="Speed",
        description="Cache frames per scene frame (Follow mode). 0.5 = half speed, -1 = reverse",
        default=1.0,
        soft_min=-4.0,
        soft_max=4.0,
        update=_on_setting_changed,
    )
    offset: FloatProperty(
        name="Offset",
        description="Cache frames added to the mapped time (Follow mode)",
        default=0.0,
        update=_on_setting_changed,
    )
    loop_mode: EnumProperty(
        name="Loop",
        description="What happens past the ends of the range",
        items=(
            ("CLAMP", "Hold", "Hold the first / last frame"),
            ("LOOP", "Loop", "Jump back to the start"),
            ("PING_PONG", "Ping-pong", "Play forward, then backward (expand, then contract)"),
        ),
        default="CLAMP",
        update=_on_setting_changed,
    )
    range_start: IntProperty(
        name="Range start",
        description="First cache frame used (0-based, like the file names)",
        default=0,
        min=0,
        update=_on_setting_changed,
    )
    range_end: IntProperty(
        name="Range end",
        description="Last cache frame used (-1 = last frame of the cache)",
        default=-1,
        min=-1,
        update=_on_setting_changed,
    )
    interpolate: BoolProperty(
        name="Interpolate",
        description="Blend neighbouring cache frames at fractional times, for smooth slow motion "
        "and motion-blur subframes",
        default=True,
        update=_on_setting_changed,
    )


class OBJECT_PT_swarmcraft_cache(bpy.types.Panel):
    bl_label = "SwarmCraft Cache"
    bl_space_type = "PROPERTIES"
    bl_region_type = "WINDOW"
    bl_context = "object"

    @classmethod
    def poll(cls, context):
        obj = context.object
        return obj is not None and obj.type == "MESH" and bool(obj.get(PROP_DIR))

    def draw(self, context):
        layout = self.layout
        layout.use_property_split = True
        layout.use_property_decorate = True  # keyframe dots next to each control
        obj = context.object
        s = obj.ptc
        frames = int(obj.get(PROP_FRAMES, 0))

        col = layout.column()
        col.prop(s, "time_mode")
        if s.time_mode == "MANUAL":
            col.prop(s, "cache_frame")
        else:
            col.prop(s, "speed")
            col.prop(s, "offset")
        col.prop(s, "loop_mode")
        sub = col.column(align=True)
        sub.prop(s, "range_start", text="Range start")
        sub.prop(s, "range_end", text="End")
        col.prop(s, "interpolate")

        t = cache_time(obj, _scene_time(context.scene)) if frames else 0.0
        info = layout.row()
        info.alignment = "RIGHT"
        info.label(text=f"Showing cache frame {t:.2f} of 0–{max(frames - 1, 0)}")

        mod = obj.modifiers.get("Points")
        if mod is not None and mod.node_group is not None:
            for item in mod.node_group.interface.items_tree:
                if getattr(item, "in_out", None) == "INPUT" and item.name == "Radius":
                    try:
                        layout.prop(mod, f'["{item.identifier}"]', text="Point radius")
                    except TypeError:
                        pass
                    break


_CLASSES = (SwarmCraftCacheSettings, OBJECT_PT_swarmcraft_cache)


# ── Scene setup ───────────────────────────────────────────────────────────────
def _make_material(name):
    mat = bpy.data.materials.new(name)
    if hasattr(mat, "use_nodes") and not mat.use_nodes:
        mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        out = next(n for n in nodes if n.type == "OUTPUT_MATERIAL")
        links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    attr = nodes.new("ShaderNodeAttribute")
    attr.attribute_name = "Col"
    attr.location = (bsdf.location.x - 300, bsdf.location.y)
    links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.45
    return mat


def _make_points_group(name, material, radius):
    ng = bpy.data.node_groups.new(name, "GeometryNodeTree")
    ng.interface.new_socket("Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    r = ng.interface.new_socket("Radius", in_out="INPUT", socket_type="NodeSocketFloat")
    r.default_value = radius
    r.min_value = 0.0
    ng.interface.new_socket("Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")

    gin = ng.nodes.new("NodeGroupInput")
    gout = ng.nodes.new("NodeGroupOutput")
    to_points = ng.nodes.new("GeometryNodeMeshToPoints")
    set_mat = ng.nodes.new("GeometryNodeSetMaterial")
    set_mat.inputs["Material"].default_value = material
    gin.location, to_points.location, set_mat.location, gout.location = (-450, 0), (-200, 0), (50, 0), (300, 0)

    ng.links.new(gin.outputs["Geometry"], to_points.inputs["Mesh"])
    ng.links.new(gin.outputs["Radius"], to_points.inputs["Radius"])
    ng.links.new(to_points.outputs["Points"], set_mat.inputs["Geometry"])
    ng.links.new(set_mat.outputs["Geometry"], gout.inputs["Geometry"])
    return ng, r.identifier


def _yup_to_zup(v):
    return Vector((v[0], -v[2], v[1]))


def _make_camera(context, meta, start):
    cam_meta = meta.get("camera") or {}
    track = cam_meta.get("frames") or []
    if not track:
        return None
    data = bpy.data.cameras.new("SwarmCraftCamera")
    data.sensor_fit = "VERTICAL"
    data.angle_y = math.radians(cam_meta.get("fovYDegrees", 40.0))
    data.clip_start = 0.02
    cam = bpy.data.objects.new("SwarmCraftCamera", data)
    context.collection.objects.link(cam)
    cam.rotation_mode = "QUATERNION"
    prev = None
    for i, f in enumerate(track):
        eye = _yup_to_zup(f["eye"])
        target = _yup_to_zup(f["target"])
        # Camera looks down its local -Z with local +Y up (world Z stays up).
        q = (target - eye).to_track_quat("-Z", "Y")
        if prev is not None:
            q.make_compatible(prev)
        prev = q
        cam.location = eye
        cam.rotation_quaternion = q
        cam.keyframe_insert("location", frame=start + i)
        cam.keyframe_insert("rotation_quaternion", frame=start + i)
    return cam


class IMPORT_OT_swarmcraft_cache(bpy.types.Operator, ImportHelper):
    """Import an animated particle cache written by the SwarmCraft app"""

    bl_idname = "import_scene.swarmcraft_cache"
    bl_label = "Import SwarmCraft Cache"
    bl_options = {"REGISTER", "UNDO"}

    filename_ext = ".json"
    filter_glob: StringProperty(default="*.json", options={"HIDDEN"})

    point_radius: FloatProperty(
        name="Point radius",
        description="Sphere radius per particle (adjustable later on the 'Points' modifier)",
        default=0.004,
        min=0.0,
        soft_max=0.05,
        precision=4,
    )
    import_camera: BoolProperty(name="Import camera", default=True)
    match_scene: BoolProperty(
        name="Match scene settings",
        description="Set fps, resolution and frame range from the cache",
        default=True,
    )

    def execute(self, context):
        with open(self.filepath, "r", encoding="utf-8") as f:
            meta = json.load(f)
        if meta.get("format") != "particles-ptc":
            self.report({"ERROR"}, "Not a SwarmCraft cache.json")
            return {"CANCELLED"}

        scene = context.scene
        start = scene.frame_start
        frames = int(meta["frames"])
        cache_dir = os.path.dirname(self.filepath)
        try:
            cache_dir = bpy.path.relpath(cache_dir) if bpy.data.filepath else cache_dir
        except ValueError:
            pass  # different drive than the .blend: keep absolute

        mesh = bpy.data.meshes.new("SwarmCraftCache")
        obj = bpy.data.objects.new("SwarmCraftCache", mesh)
        context.collection.objects.link(obj)
        obj.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # Y-up -> Z-up
        obj[PROP_DIR] = cache_dir
        obj[PROP_FRAMES] = frames
        obj[PROP_START] = start

        material = _make_material("SwarmCraftCache")
        group, radius_id = _make_points_group("SwarmCraftPoints", material, self.point_radius)
        mod = obj.modifiers.new("Points", "NODES")
        mod.node_group = group
        try:
            mod[radius_id] = self.point_radius  # Blender 4.x; the group default covers 5.x
        except TypeError:
            pass

        if self.match_scene:
            scene.render.fps = int(meta.get("fps", 30))
            scene.render.fps_base = 1.0
            scene.render.resolution_x = int(meta.get("width", 1920))
            scene.render.resolution_y = int(meta.get("height", 1080))
            scene.frame_end = start + frames - 1
        # The handler swaps mesh data per frame; locking the UI keeps renders safe.
        scene.render.use_lock_interface = True

        if self.import_camera:
            cam = _make_camera(context, meta, start)
            if cam is not None:
                scene.camera = cam

        _loaded.pop(obj.name, None)
        update_object(obj, scene.frame_current)
        self.report({"INFO"}, f"Imported {frames} frames × {meta.get('count', '?')} particles")
        return {"FINISHED"}


def _menu_import(self, _context):
    self.layout.operator(IMPORT_OT_swarmcraft_cache.bl_idname, text="SwarmCraft Cache (.json)")


def register():
    for cls in _CLASSES:
        bpy.utils.register_class(cls)
    bpy.types.Object.ptc = PointerProperty(type=SwarmCraftCacheSettings)
    bpy.utils.register_class(IMPORT_OT_swarmcraft_cache)
    bpy.types.TOPBAR_MT_file_import.append(_menu_import)
    if _on_frame_change not in bpy.app.handlers.frame_change_pre:
        bpy.app.handlers.frame_change_pre.append(_on_frame_change)
    if _on_load not in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.append(_on_load)


def unregister():
    for handlers, fn in ((bpy.app.handlers.frame_change_pre, _on_frame_change), (bpy.app.handlers.load_post, _on_load)):
        if fn in handlers:
            handlers.remove(fn)
    bpy.types.TOPBAR_MT_file_import.remove(_menu_import)
    bpy.utils.unregister_class(IMPORT_OT_swarmcraft_cache)
    del bpy.types.Object.ptc
    for cls in reversed(_CLASSES):
        bpy.utils.unregister_class(cls)


if __name__ == "__main__":
    register()
