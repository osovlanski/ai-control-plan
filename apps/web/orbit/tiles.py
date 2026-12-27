"""Glass tiles for the Apps page and the four glass layers of About; the small one stands for it in Settings. Needs only: pip install bpy pillow

    python3 tiles.py draw /tmp/tiles [NAME ...]         # five tiles and four layers, a few minutes on four cores
    python3 tiles.py pack /tmp/tiles ../src/assets     # into apps/ and about/

A tile is a block of glass with silk ribbons inside, and its colour says nothing about the app.
"""
import math
import os
import sys

SAMPLES = int(os.environ.get("SAMPLES", "96"))
# How each ribbon runs: phase, radius, width, twist, tilt.
RIBBONS = [(0.0, .86, .95, 1, (.5, .2, 0)), (1.3, .78, .85, 1, (-.7, .4, .3)), (2.6, .70, .9, 2, (.2, -.8, 1.1)),
           (4.1, .92, .7, 1, (1.1, .3, 2.2))]
# The ribbons face on, then the one colour they all turn to on edge.
TILES = {
    "coral": (("#ff6a3d", "#ff3f7f", "#ffb02f"), "#ffe0c4"),
    "blue": (("#2f62ff", "#12b6d6", "#8a5cff"), "#cfe2ff"),
    "teal": (("#0fb5a6", "#12d6b0", "#2f8fff"), "#c8fff2"),
    "sand": (("#ffb84a", "#ff7f50", "#e8dcc0"), "#fff3d6"),
    "rose": (("#ff3f9f", "#a04cff", "#ff7a5a"), "#ffd6ec"),
}
# The layers, top to bottom: the ribbons' two colours, and how far along their knot they start.
LAYERS = {
    "layer-shell": ("#0fb5a6", "#c8fff2", 5),
    "layer-kernel": ("#ff6a3d", "#ffe0c4", 6),
    "layer-drivers": ("#2f62ff", "#cfe2ff", 7),
    "layer-services": ("#ff3f9f", "#ffd6ec", 8),
}


def draw(name, out):
    import bpy
    from mathutils import Euler, Vector
    tile = name in TILES
    # Degrees above the horizon, the picture's width in units, its size, light, and how rough and dense the glass is.
    above, scale, width, height, power, rough, ior = (14, 2.9, 440, 440, 1, 0, 1.16) if tile else (32, 4.5, 900, 560, 1.2, .02, 1.14)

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

    def block(size, bevel, turn):
        bpy.ops.mesh.primitive_cube_add(size=1)
        o = bpy.context.object
        o.scale = size
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        o.rotation_euler[2] = turn
        m, inputs = material("glass")
        for key, value in {"Base Color": (1, 1, 1, 1), "Roughness": rough, "Transmission Weight": 1, "IOR": ior, "Coat Weight": 1,
                           "Coat Roughness": .08, "Thin Film Thickness": 420, "Thin Film IOR": 1.35}.items():
            inputs[key].default_value = value
        o.data.materials.append(m)
        edge = o.modifiers.new("bevel", "BEVEL")
        edge.width, edge.segments, edge.limit_method, edge.harden_normals = bevel, 4, "ANGLE", True
        o.data.shade_smooth()

    def silk(dark, bright, glow, thin):
        """Colour and opacity follow the angle to the camera, like thin fabric."""
        m, inputs = material("silk")
        nodes, links = m.node_tree.nodes, m.node_tree.links
        facing = nodes.new("ShaderNodeLayerWeight")
        facing.inputs[0].default_value = .45
        color, alpha = nodes.new("ShaderNodeValToRGB"), nodes.new("ShaderNodeValToRGB")
        color.color_ramp.elements[0].color, color.color_ramp.elements[1].color = linear(dark), linear(bright)
        alpha.color_ramp.elements[0].color, alpha.color_ramp.elements[1].color = (thin,) * 3 + (1,), (1, 1, 1, 1)
        alpha.color_ramp.elements[1].position, alpha.color_ramp.interpolation = .8, "EASE"
        for ramp in (color, alpha):
            links.new(facing.outputs["Facing"], ramp.inputs[0])
        links.new(color.outputs[0], inputs["Base Color"])
        links.new(color.outputs[0], inputs["Emission Color"])
        links.new(alpha.outputs[0], inputs["Alpha"])
        inputs["Emission Strength"].default_value, inputs["Roughness"].default_value = glow, .3
        return m

    def ribbon(phase, radius, broad, twist, tilt, m, stretch, inside, turn):
        around, across, points = 420, 22, []
        for i in range(around):
            t = 2 * math.pi * i / around
            r, a = radius * (1 + .16 * math.sin(3 * t + phase)), twist * t + phase
            out_, up = Vector((math.cos(t), math.sin(t), 0)), Vector((0, 0, 1))
            middle = out_ * r + up * .34 * math.sin(2 * t + phase * 1.7)
            for j in range(across):
                w = (j / (across - 1) - .5) * broad * (1 + .35 * math.sin(2 * t + phase))
                p = middle + (out_ * math.cos(a) + up * math.sin(a)) * w + up * .05 * math.sin(5 * t + j * .3)
                p = Euler(tilt).to_matrix() @ p
                points.append([max(-edge, min(edge, v * s)) for v, s, edge in zip(p, stretch, inside)])  # nothing leaves the glass
        faces = [(i * across + j, i * across + j + 1, (i + 1) % around * across + j + 1, (i + 1) % around * across + j)
                 for i in range(around) for j in range(across - 1)]
        mesh = bpy.data.meshes.new("ribbon")
        mesh.from_pydata(points, [], faces)
        mesh.shade_smooth()
        mesh.materials.append(m)
        link(bpy.data.objects.new("ribbon", mesh)).rotation_euler[2] = turn

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine, scene.cycles.device, scene.cycles.samples = "CYCLES", "CPU", SAMPLES
    scene.cycles.use_denoising, scene.cycles.adaptive_threshold = True, .03
    scene.cycles.max_bounces = scene.cycles.transmission_bounces = scene.cycles.transparent_max_bounces = 10
    scene.cycles.caustics_reflective = scene.cycles.caustics_refractive = False
    scene.render.film_transparent = scene.cycles.film_transparent_glass = True
    scene.cycles.film_transparent_roughness = .3
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform, scene.view_settings.look = "AgX", "AgX - Punchy"
    scene.world = bpy.data.worlds.new("world")
    scene.world.use_nodes = True
    sky = scene.world.node_tree.nodes["Background"].inputs
    sky[0].default_value, sky[1].default_value = (.55, .7, .8, 1), .14
    lens = bpy.data.cameras.new("camera")
    lens.type, lens.ortho_scale, lens.sensor_fit = "ORTHO", scale, "HORIZONTAL"
    e = math.radians(above)
    scene.camera = link(bpy.data.objects.new("camera", lens))
    scene.camera.location, scene.camera.rotation_euler = (0, -12 * math.cos(e), 12 * math.sin(e)), (math.pi / 2 - e, 0, 0)
    for place, size, energy, color in [((-5, -4, 6), 4, 300, (1, .97, .92)), ((6, -1, 1), 3, 170, (1, .62, .42)),
                                       ((0, 6, 3), 5, 220, (.5, .85, 1)), ((-3, -6, -4), 4, 90, (.6, .9, 1))]:
        lamp = bpy.data.lights.new("light", "AREA")
        lamp.size, lamp.energy, lamp.color = size, energy * power, color
        o = link(bpy.data.objects.new("light", lamp))
        o.location, o.rotation_euler = place, (-Vector(place)).to_track_quat("-Z", "Y").to_euler()

    if tile:
        colors, bright = TILES[name]
        block((2, .9, 2), .42, 0)
        for (phase, radius, broad, twist, tilt), dark in zip(RIBBONS, (*colors, colors[0])):
            ribbon(phase, radius, broad, twist, (tilt[0] + 1.2, tilt[1], tilt[2]), silk(dark, bright, 1, .1), (1, .5, 1), (.84, .36, .84), 0)
    else:
        block((3, 3, .3), .12, math.pi / 4)
        dark, bright, shift = LAYERS[name]
        for phase, radius, broad, twist, tilt in RIBBONS[:3]:
            ribbon(phase + shift, radius, broad * 1.3, twist, (0, 0, tilt[2]), silk(dark, bright, .95, .12), (1.5, 1.5, .4), (1.36, 1.36, .1), math.pi / 4)
    scene.render.filepath = os.path.join(out, f"{name}.png")
    bpy.ops.render.render(write_still=True)


def pack(raw, assets):
    from PIL import Image

    def save(name, size, folder, to):
        os.makedirs(os.path.join(assets, folder), exist_ok=True)
        image = Image.open(os.path.join(raw, f"{name}.png")).convert("RGBA")
        image.resize(size, Image.LANCZOS).save(os.path.join(assets, folder, f"{to}.webp"), quality=78, method=6)

    for name in TILES:
        save(name, (400, 400), "apps", name)
    save("layer-kernel", (330, 205), "apps", "layer")
    for name in LAYERS:
        save(name, (840, 523), "about", name.removeprefix("layer-"))


if __name__ == "__main__":
    if sys.argv[1] == "pack":
        pack(sys.argv[2], sys.argv[3])
    else:
        os.makedirs(sys.argv[2], exist_ok=True)
        for piece in sys.argv[3:] or [*TILES, *LAYERS]:
            draw(piece, sys.argv[2])
