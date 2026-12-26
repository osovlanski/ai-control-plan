"""The glass ring of the day for the Scheduled page. Needs only: pip install bpy pillow

    python3 ring.py draw /tmp/ring                    # a few minutes on four cores
    python3 ring.py pack /tmp/ring ../src/assets/schedule

Noon is at the top and midnight at the bottom, clockwise, and each hour has the colour of its light.
The camera looks straight down without perspective, so an hour is an angle and nothing else: `hourAngle`
and `RING` in ../src/shell/day-clock.ts use the same numbers. Change SCALE or RADIUS and they have to follow.
"""
import math
import os
import sys

SCALE, RADIUS, TUBE, SIZE = 2.72, 1.12, .21, 1120
SAMPLES = int(os.environ.get("SAMPLES", "96"))
# Hour, then the ribbons' colour face on and edge on.
LIGHT = [(0, "#152a78", "#5f86ff"), (4, "#1b2f86", "#6f8fff"), (6, "#c4486a", "#ffc0b0"), (8, "#ff9a5a", "#ffe6c0"),
         (12, "#5fe0d0", "#f2fffb"), (16, "#4fd0c8", "#e6fff8"), (18, "#ff8a5a", "#ffd8b0"), (20, "#7a3f9a", "#e0a8e0"),
         (24, "#152a78", "#5f86ff")]


def draw(out):
    import bpy
    from mathutils import Vector

    def linear(color):
        part = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        return [c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in part]

    def light_at(hour, side):
        for low, high in zip(LIGHT, LIGHT[1:]):
            if low[0] <= hour <= high[0]:
                f = (hour - low[0]) / (high[0] - low[0])
                return (*[a + (b - a) * f for a, b in zip(linear(low[side]), linear(high[side]))], 1)

    def link(o):
        bpy.context.scene.collection.objects.link(o)
        return o

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine, scene.cycles.device, scene.cycles.samples = "CYCLES", "CPU", SAMPLES
    scene.cycles.use_denoising, scene.cycles.adaptive_threshold = True, .03
    scene.cycles.max_bounces = scene.cycles.transmission_bounces = scene.cycles.transparent_max_bounces = 10
    scene.cycles.caustics_reflective = scene.cycles.caustics_refractive = False
    scene.render.film_transparent = scene.cycles.film_transparent_glass = True
    scene.cycles.film_transparent_roughness = .3
    scene.render.resolution_x = scene.render.resolution_y = SIZE
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform, scene.view_settings.look = "AgX", "AgX - Punchy"
    scene.world = bpy.data.worlds.new("world")
    scene.world.use_nodes = True
    sky = scene.world.node_tree.nodes["Background"].inputs
    sky[0].default_value, sky[1].default_value = (.55, .7, .8, 1), .14
    lens = bpy.data.cameras.new("camera")
    lens.type, lens.ortho_scale = "ORTHO", SCALE
    scene.camera = link(bpy.data.objects.new("camera", lens))
    scene.camera.location = (0, 0, 12)
    for place, size, power, color in [((-4, 4, 7), 4, 320, (1, .97, .92)), ((5, -3, 4), 3, 120, (1, .8, .7)), ((0, 0, 9), 2, 60, (1, 1, 1))]:
        lamp = bpy.data.lights.new("light", "AREA")
        lamp.size, lamp.energy, lamp.color = size, power, color
        o = link(bpy.data.objects.new("light", lamp))
        o.location, o.rotation_euler = place, (-Vector(place)).to_track_quat("-Z", "Y").to_euler()

    # The glass.
    bpy.ops.mesh.primitive_torus_add(major_radius=RADIUS, minor_radius=TUBE, major_segments=360, minor_segments=64)
    glass = bpy.data.materials.new("glass")
    glass.use_nodes = True
    inputs = glass.node_tree.nodes["Principled BSDF"].inputs
    for key, value in {"Base Color": (1, 1, 1, 1), "Roughness": 0, "Transmission Weight": 1, "IOR": 1.14,
                       "Coat Weight": 1, "Coat Roughness": .08, "Thin Film Thickness": 420, "Thin Film IOR": 1.35}.items():
        inputs[key].default_value = value
    bpy.context.object.data.materials.append(glass)
    bpy.context.object.data.shade_smooth()

    # Three ribbons twist through it. Their colour is the hour's, and turns to the bright one towards the edge.
    silk = bpy.data.materials.new("silk")
    silk.use_nodes = True
    nodes, links = silk.node_tree.nodes, silk.node_tree.links
    inputs = nodes["Principled BSDF"].inputs
    facing, mix, alpha = nodes.new("ShaderNodeLayerWeight"), nodes.new("ShaderNodeMixRGB"), nodes.new("ShaderNodeValToRGB")
    facing.inputs[0].default_value = .45
    for slot, name in ((1, "dark"), (2, "bright")):
        color = nodes.new("ShaderNodeVertexColor")
        color.layer_name = name
        links.new(color.outputs["Color"], mix.inputs[slot])
    alpha.color_ramp.elements[0].color, alpha.color_ramp.elements[1].color = (.2, .2, .2, 1), (1, 1, 1, 1)
    alpha.color_ramp.elements[1].position, alpha.color_ramp.interpolation = .8, "EASE"
    links.new(facing.outputs["Facing"], mix.inputs[0])
    links.new(facing.outputs["Facing"], alpha.inputs[0])
    links.new(mix.outputs[0], inputs["Base Color"])
    links.new(mix.outputs[0], inputs["Emission Color"])
    links.new(alpha.outputs[0], inputs["Alpha"])
    inputs["Emission Strength"].default_value, inputs["Roughness"].default_value = 1.3, .3
    around, across, inside = 1080, 12, TUBE * .93
    for k in range(3):
        points, dark, bright = [], [], []
        for i in range(around + 1):
            hour = 24 * i / around
            a = -math.pi / 2 - 2 * math.pi * hour / 24
            for j in range(across):
                w = (j / (across - 1) - .5) * .35 * (1 + .25 * math.sin(5 * a + k))
                twist = 3 * a + k * 2.1
                side, up = w * math.cos(twist) + .03 * math.sin(7 * a + k), w * math.sin(twist) * .9
                fit = min(1, inside / max(math.hypot(side, up), 1e-6))  # nothing leaves the glass
                r = RADIUS + side * fit
                points.append((r * math.cos(a), r * math.sin(a), up * fit))
                dark.append(light_at(hour, 1))
                bright.append(light_at(hour, 2))
        faces = [(i * across + j, i * across + j + 1, (i + 1) * across + j + 1, (i + 1) * across + j)
                 for i in range(around) for j in range(across - 1)]
        mesh = bpy.data.meshes.new("ribbon")
        mesh.from_pydata(points, [], faces)
        for name, colors in (("dark", dark), ("bright", bright)):
            layer = mesh.color_attributes.new(name, "FLOAT_COLOR", "POINT")
            for n, color in enumerate(colors):
                layer.data[n].color = color
        mesh.shade_smooth()
        mesh.materials.append(silk)
        link(bpy.data.objects.new("ribbon", mesh))
    scene.render.filepath = os.path.join(out, "day-ring.png")
    bpy.ops.render.render(write_still=True)


def pack(raw, assets):
    from PIL import Image
    os.makedirs(assets, exist_ok=True)
    ring = Image.open(os.path.join(raw, "day-ring.png")).convert("RGBA")
    for name, size in (("day-ring", SIZE), ("day-ring-small", 680)):
        ring.resize((size, size), Image.LANCZOS).save(os.path.join(assets, f"{name}.webp"), quality=72, method=6)


if __name__ == "__main__":
    if sys.argv[1] == "pack":
        pack(sys.argv[2], sys.argv[3])
    else:
        os.makedirs(sys.argv[2], exist_ok=True)
        draw(sys.argv[2])
