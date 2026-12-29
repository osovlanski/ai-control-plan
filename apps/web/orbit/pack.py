"""Cleans the rendered frames and packs them into the WebP files the web app loads."""
import os
import numpy as np
from PIL import Image

FRAMES = 48


def smooth(a, guide_radius=3, eps=4e-4):
    """A guided filter: takes the render noise out of the see-through part and keeps its edges."""
    def box(x):
        for axis in (0, 1):
            pad = [(guide_radius+1, guide_radius) if i == axis else (0, 0) for i in range(2)]
            c = np.cumsum(np.pad(x, pad, mode='edge'), axis=axis)
            n = 2*guide_radius+1
            x = (np.take(c, range(n, c.shape[axis]), axis)-np.take(c, range(0, c.shape[axis]-n), axis))/n
        return x
    mean = box(a); var = box(a*a)-mean*mean; k = var/(var+eps)
    return np.clip(box(k)*a+box(mean*(1-k)), 0, 1)


def clean(path):
    """Blender leaves noise in the transparency, and that spreads to the colour. Take it out of both."""
    p = np.asarray(Image.open(path).convert('RGBA')).astype(np.float64)/255
    rgb, a = p[..., :3], p[..., 3]
    light = np.dstack([smooth(rgb[..., i]*a, 2, 1.5e-4) for i in range(3)])
    b = np.maximum(smooth(a), light.max(-1))
    out = np.dstack([light/np.maximum(b, 1e-4)[..., None], b])
    out[b < 2/255] = 0
    return Image.fromarray((np.clip(out, 0, 1)*255+.5).astype(np.uint8), 'RGBA')


def resize(im, size):
    """Resize with the colour weighted by its transparency, so no dark edge appears."""
    p = np.asarray(im).astype(np.float32)/255
    p[..., :3] *= p[..., 3:]
    q = np.dstack([np.asarray(Image.fromarray(p[..., i], 'F').resize((size, size), Image.LANCZOS)) for i in range(4)])
    q[..., :3] /= np.maximum(q[..., 3:], 1e-4)
    return Image.fromarray((np.clip(q, 0, 1)*255+.5).astype(np.uint8), 'RGBA')


def pack_horizon(src, out):
    """The large first frame: only the top of it shows on a page, up to 1160 px wide."""
    im = clean(f'{src}/horizon.png')
    side = min(im.size)
    resize(im.crop((0, 0, side, side)), 1280).save(f'{out}/horizon.webp', quality=55, alpha_quality=60, method=6)


def pack(src, out):
    os.makedirs(out, exist_ok=True)
    square = lambda im: im.crop((0, 0, min(im.size), min(im.size)))
    frames = [square(clean(f'{src}/turn-{i:02d}.png')) for i in range(FRAMES)]
    frames[0].save(f'{out}/still.webp', quality=78, method=6)
    for name, size, columns, rows in (('large', 512, 6, 4), ('small', 288, 8, 6)):
        per = columns*rows
        for n in range(0, FRAMES, per):
            sheet = Image.new('RGBA', (columns*size, rows*size))
            for i, f in enumerate(frames[n:n+per]):
                sheet.paste(resize(f, size), (i % columns*size, i//columns*size))
            sheet.save(f'{out}/turn-{name}-{n//per}.webp', quality=62, alpha_quality=70, method=6)
    for f in sorted(os.listdir(src)):
        if f.startswith('bead-'):
            resize(Image.open(f'{src}/{f}').convert('RGBA'), 96).save(f'{out}/{f[:-4]}.webp', quality=84, method=6)
    for f in sorted(os.listdir(out)):
        print(f, os.path.getsize(f'{out}/{f}')//1024, 'KB')
