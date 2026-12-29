# The app's glass pictures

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

`horizon.webp` is the first frame again, at 1280 px, because the Missions home shows it more than a thousand pixels wide:

```bash
python3 globe.py horizon /tmp/horizon     # about ten minutes on four cores
python3 globe.py pack-horizon /tmp/horizon ../src/assets/orbit
```

**The camera is shared.** `DISTANCE`, `ELEVATION`, `FOV` and `RADIUS` at the top of `globe.py` are the
same numbers as in `../src/orbit-scene.ts`, which places the rings and the missions. Change both or
the missions leave their rings.

The background is transparent and the light is neutral, so the same files serve every colour theme.

## The Mission ideas page's drops

The same `globe.py` draws the ideas: the Orbit's globe, frosted and dim at first. `DROPS` holds how frosted the
glass is, how lit the silk, how many folds, and whether it has a heart. `../src/assets/ideas/` holds the results.

```bash
python3 globe.py drops /tmp/drops         # six pictures, a few minutes on four cores
python3 globe.py pack-drops /tmp/drops ../src/assets/ideas
```

| File | What it is |
|---|---|
| `idea-a`, `idea-b` | An idea nobody has thought through yet, 200 px, and paler as `*-light` for the light themes |
| `clarify-*` | One that needs clarification, 400 px |
| `ready-*` | One that is ready to plan, 400 px |

`a` and `b` are the same globe from two sides. The page mirrors them too, so there are four looks.

## The Agents page's vessels

`vessel.py` draws the glass vessels and the liquid in them. `../src/assets/agents/` holds the results.

```bash
python3 vessel.py draw /tmp/vessels       # four pictures, a few minutes on four cores
python3 vessel.py pack /tmp/vessels ../src/assets/agents
```

| File | What it is |
|---|---|
| `vessel-clear.webp`, `vessel-fog.webp` | The empty glass, and the frosted one for an agent with no reading, 480 by 640 |
| `vessel-*-light.webp` | The same two for the light themes, thinner and paler |
| `liquid-ok.webp`, `liquid-low.webp` | A full vessel's liquid. The page cuts it at the level, and `low` is for 20% left or less |
| `surface-*.webp` | The liquid's round top, laid where the cut is |

**The level is shared too.** `CAMERA`, `SCALE` and the vessel's size decide where a level sits in the picture, and
`levelTop` in `../src/shell/Vessel.tsx` holds the same line. Change both.

## The Scheduled page's day

`ring.py` draws the glass ring of 24 hours. `../src/assets/schedule/` holds the results.

```bash
python3 ring.py draw /tmp/ring            # about two minutes on four cores
python3 ring.py pack /tmp/ring ../src/assets/schedule
```

| File | What it is |
|---|---|
| `day-ring.webp` | The ring at 1120 px, noon on top and midnight below, clockwise |
| `day-ring-small.webp` | The same at 680 px, for phones |

**The place of an hour is shared.** `RADIUS / SCALE` in `ring.py` is `RING` in `../src/shell/day-clock.ts`. Change both.

## The Apps page's tiles and About's layers

`tiles.py` draws a glass tile in five colours, and the four glass layers of About. `../src/assets/apps/` and
`../src/assets/about/` hold the results.

```bash
python3 tiles.py draw /tmp/tiles          # a few minutes on four cores
python3 tiles.py pack /tmp/tiles ../src/assets
```

| File | What it is |
|---|---|
| `coral`, `blue`, `teal`, `sand`, `rose` | One tile each, 400 px, about 54 KB. The page gives them out in the list's order |
| `apps/layer.webp` | The kernel layer again, 330 by 205, beside About in Settings |
| `about/shell`, `kernel`, `drivers`, `services` | One flat layer each, 840 by 523. `about.css` places them by a fifth of their width |

## The chapters of a mission

`signs.py` draws one glass sign for each chapter in a mission's chat. `../src/assets/chapters/` holds the results.

```bash
python3 signs.py draw /tmp/signs          # a minute or two on four cores
python3 signs.py pack /tmp/signs ../src/assets/chapters
```

| File | What it is |
|---|---|
| `look`, `change`, `run`, `check`, `ask` | What the agent read, changed, ran, checked and asked, 240 px, about 10 KB each |
| `fail` | A check that failed, or an error |
| `think` | What the agent thought or wrote between its steps, on the details page's tube |

## The Lab's test tubes

`tubes.py` draws a glass test tube, clear and frosted, the liquid in three colours and a cork. `../src/assets/lab/` holds
the results.

```bash
python3 tubes.py draw /tmp/tubes          # a few minutes on four cores
python3 tubes.py pack /tmp/tubes ../src/assets/lab
```

| File | What it is |
|---|---|
| `tube-clear.webp`, `tube-fog.webp` | The empty tube, and the frosted one for a study whose results are elsewhere, 320 by 960 |
| `tube-*-light.webp` | The same two for the light themes |
| `liquid-*.webp`, `surface-*.webp` | A full tube's liquid, cut by the page at the level, and its round top |
| `cork.webp` | In place on the tube, for a study that is over |

**The level is shared.** `CAMERA`, `SCALE` and the tube's size decide where a level sits, and `tubeTop` in
`../src/shell/provider-lab.ts` holds the same line. Change both.
