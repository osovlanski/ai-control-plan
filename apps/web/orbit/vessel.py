"""Glass vessels and their liquid for the Agents page. Needs only: pip install bpy pillow numpy

    python3 vessel.py draw /tmp/vessels [NAME ...]        # vessel-clear vessel-fog liquid-ok liquid-low
    python3 vessel.py pack /tmp/vessels ../src/assets/agents

The vessel has radius 1 and walls from z -1.4 to 1.4. The camera sees it from 12 degrees above, without
perspective, so a level is a straight line on the picture: `levelTop` in ../src/shell/Vessel.tsx uses the
same numbers. Change CAMERA, SCALE or the vessel's size here and that line has to follow.
"""
import math
import os
import sys

CAMERA, SCALE, W, H = 12, 3.4, 480, 640
SAMPLES = int(os.environ.get("SAMPLES", "128"))
# How each ribbon in the liquid runs: phase, radius, width, twist, tilt.
RIBBONS = [(0.0, .86, .95, 1, (.5, .2, 0)), (1.3, .78, .85, 1, (-.7, .4, .3)), (2.6, .70, .9, 2, (.2, -.8, 1.1)),
           (4.1, .92, .7, 1, (1.1, .3, 2.2)), (5.2, .60, .7, 2, (-.3, 1.0, .6))]
LIQUID = {
    "ok": {"body": ("#0c7f86", "#6fe6d8"), "ribbons": [("#0fb5a6", "#a8fff0", 1.35), ("#ff6a3d", "#ffd9b0", 1.5),
           ("#2f62ff", "#b9dcff", 1.35), ("#ff3f7f", "#ffd0dc", 1.15), ("#12d6b0", "#f4fff0", 1.3)]},
    "low": {"body": ("#b4521a", "#ffc27a"), "ribbons": [("#ff8a1f", "#ffe2a8", 1.5), ("#ff5a3d", "#ffd0b0", 1.4),
            ("#ffb52f", "#fff0c0", 1.3), ("#ff4f6a", "#ffc9c0", 1.1), ("#ffa24a", "#fff4d8", 1.3)]},
}
SURFACE = {"ok": ("#d9fff6", "#7fd9d0", "#3c9aa0"), "low": ("#fff0d2", "#ffc07a", "#e0893f")}


def draw(name, out):
    import bpy
    from mathutils import Euler, Vector
    kind, look = name.split("-")

    def linear(color):
        part = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        return (*[c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in part], 1)

    def link(mesh_object):
        bpy.context.scene.collection.objects.link(mesh_object)
        return mesh_object

    def light(place, size, power, color):
        lamp = bpy.data.lights.new("light", "AREA")
        lamp.size, lamp.energy, lamp.color = size, power, color
        o = link(bpy.data.objects.new("light", lamp))
        o.location, o.rotation_euler = place, (-Vector(place)).to_track_quat("-Z", "Y").to_euler()

    def material(name):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        return m, m.node_tree.nodes["Principled BSDF"].inputs

    def silk(dark, bright, glow, thin, thick=1, edge=.8):
        """Colour and opacity follow the angle to the camera, like thin fabric."""
        m, inputs = material("silk")
        nodes, links = m.node_tree.nodes, m.node_tree.links
        facing = nodes.new("ShaderNodeLayerWeight")
        facing.inputs[0].default_value = .45
        color, alpha = nodes.new("ShaderNodeValToRGB"), nodes.new("ShaderNodeValToRGB")
        color.color_ramp.elements[0].color, color.color_ramp.elements[1].color = linear(dark), linear(bright)
        alpha.color_ramp.elements[0].color, alpha.color_ramp.elements[1].color = (thin,) * 3 + (1,), (thick,) * 3 + (1,)
        alpha.color_ramp.elements[1].position, alpha.color_ramp.interpolation = edge, "EASE"
        for ramp in (color, alpha):
            links.new(facing.outputs["Facing"], ramp.inputs[0])
        links.new(color.outputs[0], inputs["Base Color"])
        links.new(color.outputs[0], inputs["Emission Color"])
        links.new(alpha.outputs[0], inputs["Alpha"])
        inputs["Emission Strength"].default_value, inputs["Roughness"].default_value = glow, .3
        return m

    def cylinder(radius, height, z, m, bevel=0):
        bpy.ops.mesh.primitive_cylinder_add(radius=radius, depth=height, location=(0, 0, z), vertices=128)
        o = bpy.context.object
        o.data.materials.append(m)
        o.data.shade_smooth()
        if bevel:
            b = o.modifiers.new("bevel", "BEVEL")
            b.width, b.segments, b.limit_method = bevel, 4, "ANGLE"
        return o

    def ribbon(phase, radius, width, twist, tilt, m, lift):
        around, across, points = 420, 22, []
        for i in range(around):
            t = 2 * math.pi * i / around
            r, a = radius * (1 + .16 * math.sin(3 * t + phase)), twist * t + phase
            out_, up = Vector((math.cos(t), math.sin(t), 0)), Vector((0, 0, 1))
            middle = out_ * r + up * .34 * math.sin(2 * t + phase * 1.7)
            for j in range(across):
                w = (j / (across - 1) - .5) * width * (1 + .35 * math.sin(2 * t + phase))
                p = middle + (out_ * math.cos(a) + up * math.sin(a)) * w + up * .05 * math.sin(5 * t + j * .3)
                p = Euler(tilt).to_matrix() @ p
                p.z = p.z * .95 + lift
                flat = math.hypot(p.x, p.y)
                if flat > .86:  # nothing leaves the vessel
                    p.x, p.y = p.x * .86 / flat, p.y * .86 / flat
                p.z = max(-1.28, min(1.28, p.z))
                points.append(p)
        faces = [(i * across + j, i * across + j + 1, (i + 1) % around * across + j + 1, (i + 1) % around * across + j)
                 for i in range(around) for j in range(across - 1)]
        mesh = bpy.data.meshes.new("ribbon")
        mesh.from_pydata(points, [], faces)
        mesh.shade_smooth()
        mesh.materials.append(m)
        link(bpy.data.objects.new("ribbon", mesh))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine, scene.cycles.device, scene.cycles.samples = "CYCLES", "CPU", SAMPLES
    scene.cycles.use_denoising, scene.cycles.adaptive_threshold = True, .03
    scene.cycles.max_bounces = scene.cycles.transmission_bounces = scene.cycles.transparent_max_bounces = 10
    scene.cycles.caustics_reflective = scene.cycles.caustics_refractive = False
    scene.render.film_transparent = scene.cycles.film_transparent_glass = True
    scene.cycles.film_transparent_roughness = .3
    scene.render.resolution_x, scene.render.resolution_y = W, H
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform, scene.view_settings.look = "AgX", "AgX - Punchy"
    scene.world = bpy.data.worlds.new("world")
    scene.world.use_nodes = True
    sky = scene.world.node_tree.nodes["Background"].inputs
    sky[0].default_value, sky[1].default_value = (.55, .7, .8, 1), .14
    lens = bpy.data.cameras.new("camera")
    lens.type, lens.ortho_scale, lens.sensor_fit = "ORTHO", SCALE, "VERTICAL"
    e = math.radians(CAMERA)
    scene.camera = link(bpy.data.objects.new("camera", lens))
    scene.camera.location, scene.camera.rotation_euler = (0, -12 * math.cos(e), 12 * math.sin(e)), (math.pi / 2 - e, 0, 0)
    k = 1 if kind == "vessel" else .6
    for place, size, power, color in [((-5, -4, 6), 4, 300, (1, .97, .92)), ((6, -1, 1), 3, 170, (1, .62, .42)),
                                      ((0, 6, 3), 5, 220, (.5, .85, 1)), ((-3, -6, -4), 4, 90, (.6, .9, 1))]:
        light(place, size, power * k, color)

    if kind == "vessel":
        m, inputs = material("glass")
        for key, value in {"Base Color": (1, 1, 1, 1), "Roughness": .45 if look == "fog" else 0, "Transmission Weight": 1, "IOR": 1.12,
                           "Coat Weight": 1, "Coat Roughness": .08, "Thin Film Thickness": 420, "Thin Film IOR": 1.35}.items():
            inputs[key].default_value = value
        o = cylinder(1, 2.8, 0, m)
        import bmesh
        shape = bmesh.new()
        shape.from_mesh(o.data)
        bmesh.ops.delete(shape, geom=[f for f in shape.faces if f.normal.z > .9], context="FACES_ONLY")  # open at the top
        shape.to_mesh(o.data)
        wall = o.modifiers.new("wall", "SOLIDIFY")
        wall.thickness, wall.offset = .07, -1
        rim = o.modifiers.new("rim", "BEVEL")
        rim.width, rim.segments = .03, 4
    else:
        colors = LIQUID[look]
        cylinder(.9, 2.66, -.03, silk(*colors["body"], .55, .42, .72), .05)
        for lift in (-.75, .62):
            for (phase, radius, width, twist, tilt), (dark, bright, glow) in zip(RIBBONS, colors["ribbons"]):
                ribbon(phase + lift, radius * .86, width, twist, tilt, silk(dark, bright, glow * .8, .1), lift)
    scene.render.filepath = os.path.join(out, f"{name}.png")
    bpy.ops.render.render(write_still=True)


def pack(raw, assets):
    import numpy as np
    from PIL import Image

    def save(image, name):
        image.save(os.path.join(assets, f"{name}.webp"), quality=86, method=6)

    def pixels(name):
        a = np.asarray(Image.open(os.path.join(raw, f"{name}.png")).convert("RGBA")) / 255
        return a[..., :3], a[..., 3:]

    def join(rgb, alpha):
        return Image.fromarray((np.clip(np.concatenate([rgb, alpha], 2), 0, 1) * 255).round().astype("uint8"), "RGBA")

    for name in ("vessel-clear", "vessel-fog", "liquid-ok", "liquid-low"):
        save(join(*pixels(name)), name)
    # On a light page the glass, drawn for a dark one, reads as soot. Its colour goes most of the way to white, and it is thinner.
    for name, tint, white, keep, shade in (("vessel-clear", (.93, .985, 1), .5, .42, .5), ("vessel-fog", (.95, .97, 1), .72, .42, .5)):
        rgb, alpha = pixels(name)
        save(join((1 - (1 - rgb) * (1 - white)) * np.array(tint), alpha * (keep + shade * rgb.mean(2, keepdims=True))), f"{name}-light")
    # The liquid's top: the vessel's inside, .9 wide, seen from the camera's angle.
    w, h = 340, 71
    for look, stops in SURFACE.items():
        y, x = np.mgrid[0:h * 4, 0:w * 4]
        x, y = (x + .5) / (w * 4), (y + .5) / (h * 4)
        t = np.clip(np.hypot((x - .35) / (.65 * math.sqrt(2)), (y - .3) / (.7 * math.sqrt(2))), 0, 1)
        rgb = np.stack([np.interp(t, (0, .45, 1), [int(s[i:i + 2], 16) / 255 for s in stops]) for i in (1, 3, 5)], 2)
        inside = (x * 2 - 1) ** 2 + (y * 2 - 1) ** 2 <= 1
        save(join(rgb, (inside * .85)[..., None]).resize((w, h), Image.LANCZOS), f"surface-{look}")


if __name__ == "__main__":
    if sys.argv[1] == "pack":
        pack(sys.argv[2], sys.argv[3])
    else:
        os.makedirs(sys.argv[2], exist_ok=True)
        for piece in sys.argv[3:] or ["vessel-clear", "vessel-fog", "liquid-ok", "liquid-low"]:
            draw(piece, sys.argv[2])
