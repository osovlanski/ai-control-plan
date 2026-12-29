"""Glass test tubes for the Lab on the Agents page. Needs only: pip install bpy pillow numpy

    python3 tubes.py draw /tmp/tubes [NAME ...]          # tube-clear tube-fog liquid-ok liquid-low liquid-blue cork
    python3 tubes.py pack /tmp/tubes ../src/assets/lab

The tube has radius .5, a round bottom at z -2 and its mouth at z 2. The camera sees it from 9 degrees above, without
perspective, so a level is a straight line on the picture: `tubeTop` in ../src/shell/provider-lab.ts holds the same numbers.
"""
import math
import os
import sys

CAMERA, SCALE, W, H = 9, 4.6, 320, 960
PIECES = ["tube-clear", "tube-fog", "liquid-ok", "liquid-low", "liquid-blue", "cork"]
SAMPLES = int(os.environ.get("SAMPLES", "64"))
# How each ribbon in the liquid runs: phase, radius, width, twist, tilt.
RIBBONS = [(0.0, .86, .95, 1, (.5, .2, 0)), (1.3, .78, .85, 1, (-.7, .4, .3)), (2.6, .70, .9, 2, (.2, -.8, 1.1)),
           (4.1, .92, .7, 1, (1.1, .3, 2.2)), (5.2, .60, .7, 2, (-.3, 1.0, .6))]
LIQUID = {
    "ok": {"body": ("#0c7f86", "#6fe6d8"), "ribbons": [("#0fb5a6", "#a8fff0", 1.35), ("#ff6a3d", "#ffd9b0", 1.5),
           ("#2f62ff", "#b9dcff", 1.35), ("#ff3f7f", "#ffd0dc", 1.15), ("#12d6b0", "#f4fff0", 1.3)]},
    "low": {"body": ("#b4521a", "#ffc27a"), "ribbons": [("#ff8a1f", "#ffe2a8", 1.5), ("#ff5a3d", "#ffd0b0", 1.4),
            ("#ffb52f", "#fff0c0", 1.3), ("#ff4f6a", "#ffc9c0", 1.1), ("#ffa24a", "#fff4d8", 1.3)]},
    "blue": {"body": ("#2440a8", "#9fb8ff"), "ribbons": [("#2f62ff", "#b9dcff", 1.4), ("#5b3dff", "#d8ccff", 1.3),
             ("#12a6d6", "#c8f4ff", 1.3), ("#7f5bff", "#efe4ff", 1.2), ("#2f8dff", "#dff0ff", 1.3)]},
}
SURFACE = {"ok": ("#d9fff6", "#8adfd4", "#4aa9ac"), "low": ("#fff0d2", "#ffc886", "#e79a52"), "blue": ("#e6ecff", "#a9bcfa", "#6f88e0")}


def draw(name, out):
    import bpy
    from mathutils import Euler, Vector
    import globe
    from globe import area, camera, hexc, mat, obj, render, reset, world
    globe.bpy, globe.Vector = bpy, Vector  # globe.py loads Blender only when it is run itself
    kind, _, look = name.partition("-")

    def lathe(outline, m):
        """The outline, a list of (radius, height), turned once around."""
        n, k = 128, len(outline)
        points = [(r * math.cos(2 * math.pi * i / n), r * math.sin(2 * math.pi * i / n), z) for i in range(n) for r, z in outline]
        faces = [(i * k + j, (i + 1) % n * k + j, (i + 1) % n * k + j + 1, i * k + j + 1) for i in range(n) for j in range(k - 1)]
        return obj("lathe", points, faces, m, root)

    def bowl(radius, bottom, top):
        curve = [(max(1e-4, radius * math.sin(t * math.pi / 48)), bottom + radius - radius * math.cos(t * math.pi / 48)) for t in range(25)]
        return curve + [(radius, bottom + radius + (top - bottom - radius) * i / 20) for i in range(1, 21)]

    def silk(dark, bright, glow, thin, thick=1, edge=.8):
        """Colour and opacity follow the angle to the camera, like thin fabric."""
        m = bpy.data.materials.new("silk")
        m.use_nodes = True
        nodes, links = m.node_tree.nodes, m.node_tree.links
        inputs = nodes["Principled BSDF"].inputs
        facing, color, alpha = nodes.new("ShaderNodeLayerWeight"), nodes.new("ShaderNodeValToRGB"), nodes.new("ShaderNodeValToRGB")
        facing.inputs[0].default_value = .45
        color.color_ramp.elements[0].color, color.color_ramp.elements[1].color = (*hexc(dark), 1), (*hexc(bright), 1)
        alpha.color_ramp.elements[0].color, alpha.color_ramp.elements[1].color = (thin,) * 3 + (1,), (thick,) * 3 + (1,)
        alpha.color_ramp.elements[1].position, alpha.color_ramp.interpolation = edge, "EASE"
        for ramp in (color, alpha):
            links.new(facing.outputs["Facing"], ramp.inputs[0])
        links.new(color.outputs[0], inputs["Base Color"])
        links.new(color.outputs[0], inputs["Emission Color"])
        links.new(alpha.outputs[0], inputs["Alpha"])
        inputs["Emission Strength"].default_value, inputs["Roughness"].default_value = glow, .3
        return m

    def ribbon(phase, radius, width, twist, tilt, m, lift):
        around, across, points = 420, 22, []
        for i in range(around):
            t = 2 * math.pi * i / around
            r, a = radius * (1 + .16 * math.sin(3 * t + phase)), twist * t + phase
            away, up = Vector((math.cos(t), math.sin(t), 0)), Vector((0, 0, 1))
            for j in range(across):
                w = (j / (across - 1) - .5) * width * (1 + .35 * math.sin(2 * t + phase))
                p = away * r + up * .34 * math.sin(2 * t + phase * 1.7) + (away * math.cos(a) + up * math.sin(a)) * w
                p = Euler(tilt).to_matrix() @ (p + up * .05 * math.sin(5 * t + j * .3))
                p.z = max(-1.75, min(1.75, p.z * 1.5 + lift))
                flat = math.hypot(p.x, p.y)
                room = .41 * math.sqrt(1 - max(0, min(.99, (-1.5 - p.z) / .42)) ** 2)  # nothing leaves the tube, nor its round bottom
                if flat > room:
                    p.x, p.y = p.x * room / flat, p.y * room / flat
                points.append(p)
        faces = [(i * across + j, i * across + j + 1, (i + 1) % around * across + j + 1, (i + 1) % around * across + j)
                 for i in range(around) for j in range(across - 1)]
        obj("ribbon", points, faces, m, root)

    scene, root = reset(H, SAMPLES, 12)
    world((.55, .7, .8), .16)
    scene.view_settings.look = "AgX - Punchy"
    eye = camera(12, CAMERA, 30)
    eye.data.type, eye.data.ortho_scale, eye.data.sensor_fit = "ORTHO", SCALE, "VERTICAL"
    scene.render.resolution_x, scene.render.resolution_y = W, H
    for place, size, power, color in [((-5, -4, 6), 4, 270, (1, .97, .92)), ((6, -1, 1), 3, 153, (1, .62, .42)),
                                      ((0, 6, 3), 5, 198, (.5, .85, 1)), ((-3, -6, -4), 4, 81, (.6, .9, 1))]:
        area(place, size, power, color)

    if kind == "tube":
        glass = mat("glass", "#ffffff", .42 if look == "fog" else 0, 0, 1, 1.12, coat=1)
        film = glass.node_tree.nodes["Principled BSDF"].inputs
        film["Thin Film Thickness"].default_value, film["Thin Film IOR"].default_value = 420, 1.35
        lip = [(.53, 1.94), (.57, 1.98), (.57, 2.03), (.52, 2.06), (.45, 2.03), (.45, 1.95)]
        lathe(bowl(.5, -2, 1.9) + lip + bowl(.45, -1.95, 1.9)[::-1], glass)
    elif kind == "liquid":
        colors = LIQUID[look]
        lathe(bowl(.43, -1.93, 1.8) + [(1e-4, 1.8)], silk(*colors["body"], .6, .45, .75))
        for lift in (-1.35, -.45, .45, 1.3):
            for (phase, radius, width, twist, tilt), (dark, bright, glow) in zip(RIBBONS, colors["ribbons"]):
                ribbon(phase + lift * 1.7, radius * .46, width * .6, twist, tilt, silk(dark, bright, glow * .85, .1), lift)
    else:
        cork = mat("cork", "#c79a68", .9)
        nodes, links = cork.node_tree.nodes, cork.node_tree.links
        grain, ramp = nodes.new("ShaderNodeTexNoise"), nodes.new("ShaderNodeValToRGB")
        grain.inputs["Scale"].default_value = 9
        for stop, place, color in zip(ramp.color_ramp.elements, (.35, .6), ("#8a5f38", "#d9b387")):
            stop.position, stop.color = place, (*hexc(color), 1)
        links.new(grain.outputs["Fac"], ramp.inputs[0])
        links.new(ramp.outputs[0], nodes["Principled BSDF"].inputs["Base Color"])
        lathe([(1e-4, 1.5), (.4, 1.5), (.43, 1.55), (.49, 2.2), (.46, 2.24), (1e-4, 2.24)], cork)
    render(os.path.join(out, f"{name}.png"))


def pack(raw, assets):
    import numpy as np
    from PIL import Image
    os.makedirs(assets, exist_ok=True)

    def save(rgb, alpha, name):
        a = (np.clip(np.concatenate([rgb, alpha], 2), 0, 1) * 255).round().astype("uint8")
        Image.fromarray(a, "RGBA").save(os.path.join(assets, f"{name}.webp"), quality=84, method=6)

    for name in PIECES:
        a = np.asarray(Image.open(os.path.join(raw, f"{name}.png")).convert("RGBA")) / 255
        rgb, alpha = a[..., :3], a[..., 3:]
        save(rgb, alpha, name)
        # On a light page the glass, drawn for a dark one, reads as soot, as in vessel.py: closer to white, and thinner.
        if name.startswith("tube"):
            white, keep, shade = (.6, .55, .45) if name.endswith("fog") else (.45, .5, .45)
            save((1 - (1 - rgb) * (1 - white)) * np.array((.94, .98, 1)), alpha * (keep + shade * rgb.mean(2, keepdims=True)), f"{name}-light")
    # The liquid's round top: the tube's inside, .43 wide, seen from the camera's angle.
    w, h = 176, 29
    for look, stops in SURFACE.items():
        y, x = np.mgrid[0:h * 4, 0:w * 4]
        x, y = (x + .5) / (w * 4), (y + .5) / (h * 4)
        t = np.clip(np.hypot((x - .35) / .92, (y - .3) / .99), 0, 1)
        rgb = np.stack([np.interp(t, (0, .45, 1), [int(c[i:i + 2], 16) / 255 for c in stops]) for i in (1, 3, 5)], 2)
        disc = np.concatenate([rgb, (((x * 2 - 1) ** 2 + (y * 2 - 1) ** 2 <= 1) * .92)[..., None]], 2)
        image = Image.fromarray((disc * 255).round().astype("uint8"), "RGBA").resize((w, h), Image.LANCZOS)
        image.save(os.path.join(assets, f"surface-{look}.webp"), quality=86, method=6)


if __name__ == "__main__":
    if sys.argv[1] == "pack":
        pack(sys.argv[2], sys.argv[3])
    else:
        os.makedirs(sys.argv[2], exist_ok=True)
        for piece in sys.argv[3:] or PIECES:
            draw(piece, sys.argv[2])
