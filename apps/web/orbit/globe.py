"""Draws the glass globe of the Orbit and the beads that stand for missions.

    python3 globe.py turn OUT_DIR [FIRST LAST STEP]   the 48 frames of one full turn
    python3 globe.py horizon OUT_DIR                  the first frame, twice as large, for the Missions home
    python3 globe.py beads OUT_DIR                    one bead for each kind of mission state
    python3 globe.py pack IN_DIR ../src/assets/orbit  cleans, resizes and packs both into WebP
    python3 globe.py pack-horizon IN_DIR ../src/assets/orbit
    python3 globe.py drops OUT_DIR                    the ideas: the same globe, clearer at each stage
    python3 globe.py pack-drops IN_DIR ../src/assets/ideas

Needs `bpy` (Blender 5) and Pillow with numpy. See README.md.
"""
import math, os, sys, time

FRAMES = 48
# The camera. src/orbit-scene.ts holds the same numbers, so a mission always sits on its ring.
DISTANCE, ELEVATION, FOV = 9.2, 24, 37
RADIUS = 1.36   # of the globe
MARGIN = 1.03   # the picture is a square this much wider than the globe
WIDTH = 1406    # of the whole scene in pixels; only the globe's square is drawn (640 px)


def reset(res, samples, bounces):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s=bpy.context.scene; s.render.engine='CYCLES'; s.cycles.device='CPU'
    s.cycles.samples=samples; s.cycles.use_denoising=True
    try: s.cycles.denoiser='OPENIMAGEDENOISE'
    except Exception as e: print('den',e)
    s.cycles.use_adaptive_sampling=True; s.cycles.adaptive_threshold=.03
    s.cycles.max_bounces=bounces; s.cycles.transmission_bounces=bounces; s.cycles.transparent_max_bounces=bounces
    s.cycles.caustics_reflective=False; s.cycles.caustics_refractive=False
    s.render.film_transparent=True; s.cycles.film_transparent_glass=True; s.cycles.film_transparent_roughness=.3
    s.render.resolution_x=s.render.resolution_y=res; s.render.resolution_percentage=100
    s.render.image_settings.file_format='PNG'; s.render.image_settings.color_mode='RGBA'
    s.view_settings.view_transform='AgX'; s.view_settings.look='AgX - Medium High Contrast'
    s.render.use_persistent_data=True
    w=bpy.data.worlds.new('w'); s.world=w; w.use_nodes=True
    root=bpy.data.objects.new('root',None); s.collection.objects.link(root)
    return s,root


def world(col,strength):
    bg=bpy.context.scene.world.node_tree.nodes['Background']; bg.inputs[0].default_value=(*col,1); bg.inputs[1].default_value=strength


def camera(D,elev,fov):
    c=bpy.data.cameras.new('c'); c.sensor_fit='HORIZONTAL'; c.angle=math.radians(fov); o=bpy.data.objects.new('cam',c)
    bpy.context.scene.collection.objects.link(o); e=math.radians(elev)
    o.location=(0,-D*math.cos(e),D*math.sin(e)); o.rotation_euler=(math.radians(90)-e,0,0); bpy.context.scene.camera=o; return o


def area(loc,size,power,col=(1,1,1),target=(0,0,0)):
    l=bpy.data.lights.new('a','AREA'); l.size=size; l.energy=power; l.color=col; o=bpy.data.objects.new('a',l)
    o.location=loc; o.rotation_euler=(Vector(target)-Vector(loc)).to_track_quat('-Z','Y').to_euler(); bpy.context.scene.collection.objects.link(o); return o


def hexc(h):
    h=h.lstrip('#'); f=lambda c:(c/12.92 if c<=.04045 else ((c+.055)/1.055)**2.4)
    return tuple(f(int(h[i:i+2],16)/255) for i in (0,2,4))


def mat(name,color='#ffffff',rough=.5,metal=0,trans=0,ior=1.45,emit=None,estr=0,coat=0,sss=0):
    m=bpy.data.materials.new(name); m.use_nodes=True; b=m.node_tree.nodes['Principled BSDF']; I=b.inputs
    I['Base Color'].default_value=(*hexc(color),1); I['Roughness'].default_value=rough; I['Metallic'].default_value=metal
    I['Transmission Weight'].default_value=trans; I['IOR'].default_value=ior; I['Coat Weight'].default_value=coat; I['Coat Roughness'].default_value=.08
    if sss: I['Subsurface Weight'].default_value=sss; I['Subsurface Radius'].default_value=(.3,.2,.15); I['Subsurface Scale'].default_value=.1
    if emit: I['Emission Color'].default_value=(*hexc(emit),1); I['Emission Strength'].default_value=estr
    return m


def obj(name,verts,faces,m,parent=None,smooth=True):
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    if smooth: me.shade_smooth()
    o=bpy.data.objects.new(name,me); me.materials.append(m); bpy.context.scene.collection.objects.link(o)
    if parent: o.parent=parent
    return o


def fin(m,parent=None,smooth=True,bevel=0):
    o=bpy.context.object; o.data.materials.append(m)
    if smooth: o.data.shade_smooth()
    if bevel:
        b=o.modifiers.new('b','BEVEL'); b.width=bevel; b.segments=4; b.limit_method='ANGLE'
        o.data.shade_smooth()
        try: b.harden_normals=True
        except: pass
    if parent: o.parent=parent
    return o


def sphere(r,loc,m,parent=None,seg=64,scale=(1,1,1)):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=r,location=loc,segments=seg,ring_count=seg//2,scale=scale); return fin(m,parent)


def render(path):
    t = time.time(); bpy.context.scene.render.filepath = path; bpy.ops.render.render(write_still=True)
    print('rendered', os.path.basename(path), round(time.time()-t, 1), 's', flush=True)


def silk_globe(s, root, frost=0, glow=1, folds=5, heart=.16):
    """The glass and what is in it. `frost` clouds the glass, `glow` lights the silk and `folds` counts its ribbons."""
    world((.55,.7,.8),.14); s.view_settings.look='AgX - Punchy'
    # the glass shell
    shell=mat('shell','#ffffff',frost,0,1,1.18); b=shell.node_tree.nodes['Principled BSDF']; b.inputs['Coat Weight'].default_value=1; b.inputs['Thin Film Thickness'].default_value=420; b.inputs['Thin Film IOR'].default_value=1.35
    sphere(1.36,(0,0,0),shell,root,128)
    # folded silk of light inside: ribbons following a slow knot
    def ribbon(phase,rad,width,twist,c0,c1,e,tilt):
        N,M=420,22; V=[];F=[]
        for i in range(N):
            t=2*math.pi*i/N
            r=rad*(1+.16*math.sin(3*t+phase)); z=.34*math.sin(2*t+phase*1.7)
            p=Vector((r*math.cos(t),r*math.sin(t),z)); rd=Vector((math.cos(t),math.sin(t),0)); up=Vector((0,0,1)); a=twist*t+phase
            d=rd*math.cos(a)+up*math.sin(a)
            for j in range(M):
                w=(j/(M-1)-.5)*width*(1+.35*math.sin(2*t+phase)); q=p+d*w+up*.05*math.sin(5*t+j*.3); q=Euler(tilt).to_matrix()@q
                if q.length>1.24: q=q*(1.24/q.length)
                V.append(q)
        for i in range(N):
            for j in range(M-1):
                a=i*M+j;b2=((i+1)%N)*M+j; F.append((a,a+1,b2+1,b2))
        m=bpy.data.materials.new('silk'); m.use_nodes=True; nt=m.node_tree; bs=nt.nodes['Principled BSDF']
        g=nt.nodes.new('ShaderNodeNewGeometry'); lw=nt.nodes.new('ShaderNodeLayerWeight'); lw.inputs[0].default_value=.45
        ramp=nt.nodes.new('ShaderNodeValToRGB'); ramp.color_ramp.elements[0].color=(*hexc(c0),1); ramp.color_ramp.elements[1].color=(*hexc(c1),1)
        nt.links.new(lw.outputs['Facing'],ramp.inputs[0]); nt.links.new(ramp.outputs[0],bs.inputs['Base Color']); nt.links.new(ramp.outputs[0],bs.inputs['Emission Color'])
        bs.inputs['Emission Strength'].default_value=e*glow; bs.inputs['Roughness'].default_value=.3; bs.inputs['Metallic'].default_value=0
        al=nt.nodes.new('ShaderNodeValToRGB'); al.color_ramp.elements[0].color=(.10,.10,.10,1); al.color_ramp.elements[1].color=(1,1,1,1); al.color_ramp.elements[1].position=.8; al.color_ramp.interpolation='EASE'
        nt.links.new(lw.outputs['Facing'],al.inputs[0]); nt.links.new(al.outputs[0],bs.inputs['Alpha'])
        return obj('rib',V,F,m,root)
    for fold in [(0.0,.86,.95,1,'#0fb5a6','#a8fff0',1.35,(.5,.2,0)), (1.3,.78,.85,1,'#ff6a3d','#ffd9b0',1.5,(-.7,.4,.3)),
                 (2.6,.70,.9,2,'#2f62ff','#b9dcff',1.35,(.2,-.8,1.1)), (4.1,.92,.7,1,'#ff3f7f','#ffd0dc',1.15,(1.1,.3,2.2)),
                 (5.2,.60,.7,2,'#12d6b0','#f4fff0',1.3,(-.3,1.0,.6))][:folds]:
        ribbon(*fold)
    if heart: sphere(heart,(0,0,0),mat('heart','#fff1dc',.4,emit='#ffe2b8',estr=14),root)
    area((-5,-4,6),4,300,(1,.97,.92)); area((6,-1,1),3,170,(1,.62,.42)); area((0,6,3),5,220,(.5,.85,1)); area((-3,-6,-4),4,90,(.6,.9,1))


def globe(width=WIDTH, samples=32):
    s, root = reset(width, samples, 10); camera(DISTANCE, ELEVATION, FOV); s.render.resolution_y=int(width*.72)
    silk_globe(s, root)
    k = .5/math.tan(math.radians(FOV/2))/DISTANCE; half = RADIUS*k*MARGIN; tall = s.render.resolution_x/s.render.resolution_y
    s.render.use_border = s.render.use_crop_to_border = True
    s.render.border_min_x, s.render.border_max_x = .5-half, .5+half
    s.render.border_min_y, s.render.border_max_y = .5-half*tall, .5+half*tall
    return root


def bead(color, path, core=.62, strength=.75):
    s, root = reset(192, 96, 8); world((.6,.7,.8),.5); camera(6,18,24)
    sphere(1,(0,0,0),mat('g','#ffffff',.02,0,1,1.25,coat=1),root,96)
    if core: sphere(core,(0,0,0),mat('c',color,.35,emit=color,estr=strength),root,64)
    area((-4,-4,5),3,420); area((4,-2,-2),3,120,(.8,.9,1)); render(path)


# An idea clears as it gets ready: how frosted the glass is, how lit the silk, how many folds, and a heart when it can be planned.
DROPS = dict(idea=(.42,.35,3,0), clarify=(.2,.75,4,0), ready=(0,1.1,5,.16))


def drop(stage, turn, path):
    s, root = reset(400, 96, 10); lens = camera(12, 14, 30).data; lens.type='ORTHO'; lens.ortho_scale = 2.2*RADIUS
    silk_globe(s, root, *DROPS[stage]); root.rotation_euler[2] = turn; render(path)


def pack_drops(raw, assets):
    import numpy as np
    from PIL import Image
    os.makedirs(assets, exist_ok=True)
    for stage in DROPS:
        size = 200 if stage == 'idea' else 400
        for look in 'ab':
            im = Image.open(f'{raw}/drop-{stage}-{look}.png').convert('RGBA').resize((size, size), Image.LANCZOS)
            im.save(f'{assets}/{stage}-{look}.webp', quality=80, method=6)
            if stage != 'idea': continue
            # Frosted glass drawn for a dark page reads as soot on a light one. It goes paler and thinner there.
            a = np.asarray(im)/255; rgb, alpha = a[..., :3], a[..., 3:]
            pale = np.concatenate([1-(1-rgb)*.42, alpha*(.45+.5*rgb.mean(2, keepdims=True))], 2)
            Image.fromarray((np.clip(pale, 0, 1)*255).round().astype('uint8'), 'RGBA').save(f'{assets}/{stage}-{look}-light.webp', quality=80, method=6)


BEADS = dict(running=('#1fc97a',), needs=('#ff9d00',), waiting=('#3f86ff',.42), done=('#c4ced4',), failed=('#ff4038',), quiet=('#c4ced4',0))

if __name__ == '__main__':
    mode, out = sys.argv[1], sys.argv[2]
    if mode == 'pack':
        from pack import pack
        pack(out, sys.argv[3])
        raise SystemExit
    if mode == 'pack-horizon':
        from pack import pack_horizon
        pack_horizon(out, sys.argv[3])
        raise SystemExit
    if mode == 'pack-drops':
        pack_drops(out, sys.argv[3])
        raise SystemExit
    import bpy
    from mathutils import Euler, Vector
    os.makedirs(out, exist_ok=True)
    if mode == 'beads':
        for name, args in BEADS.items(): bead(args[0], f'{out}/bead-{name}.png', *args[1:])
    elif mode == 'horizon':
        globe(2*WIDTH, 64); render(f'{out}/horizon.png')
    elif mode == 'drops':
        for stage in DROPS:
            for look, turn in (('a', 0), ('b', 1.9)): drop(stage, turn, f'{out}/drop-{stage}-{look}.png')
    else:
        first, last, step = map(int, sys.argv[3:6]) if len(sys.argv) > 3 else (0, FRAMES, 1)
        root = globe()
        for i in range(first, last, step):
            root.rotation_euler[2] = 2*math.pi*i/FRAMES; render(f'{out}/turn-{i:02d}.png')
