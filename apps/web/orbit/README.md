# The Orbit's pictures

The glass globe on the Overview and the beads that stand for missions are rendered here with
[Blender](https://www.blender.org). The app only loads the results in `../src/assets/orbit/`;
nothing in this folder is part of the build, and nothing here is in `package.json`.

You need this only to change how the globe looks. It takes about an hour on four cores.

```bash
pip install bpy pillow numpy            # Blender 5 as a Python module; made with 5.3 on Python 3.13
python3 globe.py beads /tmp/orbit       # one bead for each kind of state
python3 globe.py turn /tmp/orbit        # 48 frames of one full turn
python3 globe.py pack /tmp/orbit ../src/assets/orbit
```

`turn` skips nothing by itself, but takes `FIRST LAST STEP`, so a stopped run can go on and two
machines can share one.

| File | What it is | Loaded |
|---|---|---|
| `still.webp` | The first frame, 640 px | At once |
| `turn-large-0.webp`, `turn-large-1.webp` | 24 frames each at 512 px, 6 by 4 | After the page settles, on large screens |
| `turn-small-0.webp` | All 48 frames at 288 px, 8 by 6 | After the page settles, on small ones |
| `bead-*.webp` | One mission bead per kind of state, 96 px | At once |

**The camera is shared.** `DISTANCE`, `ELEVATION`, `FOV` and `RADIUS` at the top of `globe.py` are the
same numbers as in `../src/orbit-scene.ts`, which places the rings and the missions. Change both or
the missions leave their rings.

The background is transparent and the light is neutral, so the same files serve every colour theme.
