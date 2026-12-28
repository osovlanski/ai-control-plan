"""Glass signs for the chapters of a mission. Needs only: pip install bpy pillow

    python3 signs.py draw /tmp/signs [NAME ...]        # look change run check ask fail think, a minute or two on four cores
    python3 signs.py pack /tmp/signs ../src/assets/chapters

A sign is one clear glass shape with the same shape, thinner and coloured, inside it.
"""
import math
import os
import sys

SAMPLES = int(os.environ.get("SAMPLES", "96"))
# Dark, bright and middle colour of what flows inside.
SIGNS = {
    "look": ("#2f62ff", "#b9dcff", "#5fa0ff"),
    "change": ("#0fb5a6", "#a8fff0", "#12d6b0"),
    "run": ("#ff8a1f", "#ffe2a8", "#ffb52f"),
    "check": ("#1fae5e", "#c9ffd9", "#4fe08a"),
    "ask": ("#ff5a3d", "#ffd0b0", "#ff8a6a"),
    "fail": ("#e0304f", "#ffc9d0", "#ff6a7f"),
    "think": ("#6a4cff", "#dcd2ff", "#9a86ff"),
}


def draw(name, out):
    import bpy
    from mathutils import Vector

    def linear(color):
        part = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        return (*[c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in part], 1)

    def link(o):
        bpy.context.scene.collection.objects.link(o)
        return o

    def material(kind):
        m = bpy.data.materials.new(kind)
        m.use_nodes = True
        return m, m.node_tree.nodes["Principled BSDF"].inputs

    def ball(radius, at):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=radius, location=at, segments=64, ring_count=32)
        return [bpy.context.object]

    def bar(a, b, radius):
        a, b = Vector(a), Vector(b)
        bpy.ops.mesh.primitive_cylinder_add(radius=radius, depth=(b - a).length, location=(a + b) / 2, vertices=48,
                                            rotation=(b - a).to_track_quat("Z", "Y").to_euler())
        return [bpy.context.object, *ball(radius, a), *ball(radius, b)]

    def parts(thick):
        """The sign, built of bars and balls. `thick` changes how thick it is and not where it runs."""
        if name == "look":
            bpy.ops.mesh.primitive_torus_add(major_radius=.5, minor_radius=.15 * thick, major_segments=96, minor_segments=24,
                                             rotation=(math.pi / 2, 0, 0), location=(-.16, 0, .18))
            return [bpy.context.object, *bar((.27, 0, -.25), (.66, 0, -.64), .17 * thick)]
        if name == "change":
            tip = [ball(max(.035, .23 * thick * (1 - i / 8.5)), (-.3 - .05 * i, 0, -.3 - .05 * i))[0] for i in range(9)]
            return bar((-.3, 0, -.3), (.52, 0, .52), .23 * thick) + tip
        if name == "run":
            r = .17 * thick
            return bar((-.62, 0, .46), (-.1, 0, 0), r) + bar((-.1, 0, 0), (-.62, 0, -.46), r) + bar((.18, 0, -.48), (.66, 0, -.48), r)
        if name == "check":
            return bar((-.62, 0, -.05), (-.2, 0, -.46), .19 * thick) + bar((-.2, 0, -.46), (.64, 0, .48), .19 * thick)
        if name == "fail":
            return bar((0, 0, .6), (0, 0, -.12), .2 * thick) + ball(.21 * thick, (0, 0, -.6))
        if name == "think":
            return (ball(.3 * thick, (-.42, 0, -.12)) + ball(.42 * thick, (.02, 0, .14)) + ball(.3 * thick, (.45, 0, -.1))
                    + ball(.13 * thick, (-.34, 0, -.62)))
        turn = [math.radians(d) for d in range(-90, 136, 15)]
        line = [(.34 * math.sin(t), 0, .3 + .34 * math.cos(t)) for t in turn] + [(0, 0, -.14)]
        return [o for a, b in zip(line, line[1:]) for o in bar(a, b, .165 * thick)] + ball(.19 * thick, (0, 0, -.62))

    def solid(objects, m, root):
        """The parts melted into one smooth shape."""
        bpy.ops.object.select_all(action="DESELECT")
        for o in objects:
            o.select_set(True)
        bpy.context.view_layer.objects.active = objects[0]
        bpy.ops.object.join()
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        o = bpy.context.object
        melt = o.modifiers.new("melt", "REMESH")
        melt.mode, melt.voxel_size, melt.use_smooth_shade = "VOXEL", .02, True
        smooth = o.modifiers.new("smooth", "SMOOTH")
        smooth.iterations, smooth.factor = 14, .5
        o.data.materials.clear()
        o.data.materials.append(m)
        o.parent = root

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine, scene.cycles.device, scene.cycles.samples = "CYCLES", "CPU", SAMPLES
    scene.cycles.use_denoising, scene.cycles.adaptive_threshold = True, .03
    scene.cycles.max_bounces = scene.cycles.transmission_bounces = scene.cycles.transparent_max_bounces = 12
    scene.cycles.caustics_reflective = scene.cycles.caustics_refractive = False
    scene.render.film_transparent = scene.cycles.film_transparent_glass = True
    scene.cycles.film_transparent_roughness = .3
    scene.render.resolution_x = scene.render.resolution_y = 360
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform, scene.view_settings.look = "AgX", "AgX - Punchy"
    scene.world = bpy.data.worlds.new("world")
    scene.world.use_nodes = True
    sky = scene.world.node_tree.nodes["Background"].inputs
    sky[0].default_value, sky[1].default_value = (.55, .7, .8, 1), .2
    lens = bpy.data.cameras.new("camera")
    lens.type, lens.ortho_scale = "ORTHO", 2.05
    e = math.radians(8)
    scene.camera = link(bpy.data.objects.new("camera", lens))
    scene.camera.location, scene.camera.rotation_euler = (0, -12 * math.cos(e), 12 * math.sin(e)), (math.pi / 2 - e, 0, 0)
    for place, size, energy, color in [((-5, -4, 6), 4, 300, (1, .97, .92)), ((6, -1, 1), 3, 170, (1, .62, .42)),
                                       ((0, 6, 3), 5, 220, (.5, .85, 1)), ((-3, -6, -4), 4, 90, (.6, .9, 1))]:
        lamp = bpy.data.lights.new("light", "AREA")
        lamp.size, lamp.energy, lamp.color = size, energy * 1.15, color
        o = link(bpy.data.objects.new("light", lamp))
        o.location, o.rotation_euler = place, (-Vector(place)).to_track_quat("-Z", "Y").to_euler()

    glass, inputs = material("glass")
    for key, value in {"Base Color": (1, 1, 1, 1), "Roughness": 0, "Transmission Weight": 1, "IOR": 1.32, "Coat Weight": 1,
                       "Coat Roughness": .08, "Thin Film Thickness": 420, "Thin Film IOR": 1.35}.items():
        inputs[key].default_value = value
    flow, inputs = material("flow")
    nodes, links = flow.node_tree.nodes, flow.node_tree.links
    place, wave, ramp = nodes.new("ShaderNodeTexCoord"), nodes.new("ShaderNodeTexWave"), nodes.new("ShaderNodeValToRGB")
    wave.wave_type, wave.bands_direction = "BANDS", "DIAGONAL"
    for key, value in {"Scale": .55, "Distortion": 5, "Detail": 1.5, "Detail Scale": .8}.items():
        wave.inputs[key].default_value = value
    dark, bright, middle = SIGNS[name]
    ramp.color_ramp.elements[0].color, ramp.color_ramp.elements[1].color = linear(dark), linear(bright)
    ramp.color_ramp.elements.new(.55).color = linear(middle)
    ramp.color_ramp.interpolation = "EASE"
    links.new(place.outputs["Object"], wave.inputs[0])
    links.new(wave.outputs[0], ramp.inputs[0])
    links.new(ramp.outputs[0], inputs["Base Color"])
    links.new(ramp.outputs[0], inputs["Emission Color"])
    inputs["Emission Strength"].default_value, inputs["Roughness"].default_value, inputs["Coat Weight"].default_value = 1.45, .25, 1

    root = link(bpy.data.objects.new("sign", None))
    solid(parts(1.12), glass, root)
    solid(parts(.6), flow, root)
    root.rotation_euler = (math.radians(14), 0, math.radians(30))
    scene.render.filepath = os.path.join(out, f"{name}.png")
    bpy.ops.render.render(write_still=True)


def pack(raw, assets):
    from PIL import Image
    os.makedirs(assets, exist_ok=True)
    for name in SIGNS:
        image = Image.open(os.path.join(raw, f"{name}.png")).convert("RGBA")
        image.resize((240, 240), Image.LANCZOS).save(os.path.join(assets, f"{name}.webp"), quality=80, method=6)


if __name__ == "__main__":
    if sys.argv[1] == "pack":
        pack(sys.argv[2], sys.argv[3])
    else:
        os.makedirs(sys.argv[2], exist_ok=True)
        for piece in sys.argv[3:] or SIGNS:
            draw(piece, sys.argv[2])
